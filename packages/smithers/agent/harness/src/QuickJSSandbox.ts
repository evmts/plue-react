/**
 * The QuickJS-WASM sandbox binding.
 *
 * This is the optional QuickJS `Sandbox`: the cell runs inside a QuickJS interpreter
 * compiled to WebAssembly, which is a genuinely separate JavaScript realm with
 * no reference to the host's globals, prototypes, or module loader. The same
 * single-file variant runs unmodified on Node and in a browser, so a browser
 * host provides this layer and calls the identical harness.
 *
 * What the cell can reach is exactly `ctx`: `ctx.call` bridges to the host's
 * durable flow boundary, `ctx.flows` is a frozen catalog projection. The
 * prelude removes `Date` and `Math.random` from the realm, because a replayed
 * cell must reach the same calls in the same order, and `Proxy`, because a
 * value that answers reflection from a handler cannot be weighed against the
 * run's memory ceiling. There is no filesystem, no network, no process, and no
 * module loader to reach in the first place.
 *
 * Teardown is scope finalization and cancellation is fiber interruption: an
 * interrupted frame disposes the runtime, which is the only thing holding the
 * cell alive.
 *
 * Which QuickJS build is compiled is a seam. The default compiles the
 * single-file build from bytes, which is what Node and a browser want. A host
 * whose runtime forbids compiling WebAssembly from bytes at runtime, such as
 * Cloudflare's workerd, provides {@link Variant} instead and names a build
 * whose module came from its toolchain.
 *
 * @since 0.1.0
 */

import singlefile from "@jitl/quickjs-singlefile-browser-release-sync"
import { Context, Duration, Effect, Exit, Layer, Schema, Scope } from "effect"
import type { QuickJSContext, QuickJSHandle, QuickJSRuntime, QuickJSWASMModule } from "quickjs-emscripten-core"
import * as Cell from "./Cell.ts"
import type { HarnessError } from "./HarnessError.ts"
import * as bytes from "./internal/bytes.ts"
import * as printChannel from "./internal/printChannel.ts"
import {
  callAtUnits,
  callFlowUnits,
  callInputUnits,
  catalogOf,
  checkpointFlow,
  decodedAt,
  decodeProbe,
  intentPayloadUnits,
  overBudget,
  panelProbe,
  parkPayload,
  printed,
  probeUnits,
  raisedTextUnits,
  type Recorded,
  replOutcome,
  replPrelude,
  timeLimitExceeded,
  tooLargeToWeigh,
  type Weighed
} from "./internal/realmProtocol.ts"
import { refusal } from "./internal/refusal.ts"
import * as QuickJSLifecycle from "./QuickJSLifecycle.ts"
import * as QuickJSVariant from "./QuickJSVariant.ts"
import * as Sandbox from "./Sandbox.ts"
import * as VariablesPanel from "./VariablesPanel.ts"

/**
 * Whether a handle is a primitive string of at most `limit` UTF-16 code units.
 *
 * The length is read inside QuickJS, before anything is copied: `getString`
 * would first copy the whole string into host memory. Only a primitive string
 * is measured, because its `length` is the string's own, where an object's
 * `length` would be a getter of the cell's choosing.
 */
const stringWithin = (context: QuickJSContext, handle: QuickJSHandle, limit: number): boolean =>
  context.typeof(handle) === "string" &&
  context.getProp(handle, "length").consume((length) => context.getNumber(length) <= limit)

/**
 * A handle's text, only when the realm says it is a primitive string of at
 * most `limit` UTF-16 code units. `getString` on anything else runs the cell's
 * own `toString` in the host's call, and on a longer string copies it whole
 * before any limit is checked, so no other value is ever read as text.
 */
const stringOf = (context: QuickJSContext, handle: QuickJSHandle, limit: number): string | undefined =>
  stringWithin(context, handle, limit) ? context.getString(handle) : undefined

/**
 * The value a host-authored evaluation answered, or a host error naming why
 * there is none. The realm's error is read as its two bounded strings and
 * released; it is never dumped, which would serialize a realm object in the
 * host's call.
 */
const evaluated = (
  context: QuickJSContext,
  result: ReturnType<QuickJSContext["evalCode"]>,
  what: string
): QuickJSHandle => {
  /* v8 ignore next 4 -- these sources are the host's own, evaluated in a realm no cell has run in, so they fail only when the heap or the opening budget runs out inside them; a realm that small is refused earlier, at the prelude's own budget */
  if (result.error !== undefined) {
    const cause = result.error.consume((error) => causeOf(context, error))
    throw new Error(`${what}: ${cause.message ?? "the realm gave no message"}`)
  }
  return result.value
}

/**
 * One string property of a value the realm holds, read by handle. A getter or
 * proxy trap behind the property runs in the realm under its interrupt
 * budget; what it answers crosses only as a primitive string, and anything
 * else, a boxed `String` included, reads as absent.
 */
const stringProperty = (context: QuickJSContext, handle: QuickJSHandle, key: string): string | undefined =>
  context.getProp(handle, key).consume((property) => stringOf(context, property, raisedTextUnits))

/** The name and message of an error the realm raised, as the two strings they are. */
const causeOf = (
  context: QuickJSContext,
  error: QuickJSHandle
): { readonly name: string | undefined; readonly message: string | undefined } => ({
  name: stringProperty(context, error, "name"),
  message: stringProperty(context, error, "message")
})

/**
 * Encodes a thrown value as bounded JSON text inside the realm, where its
 * accessors and `toJSON` run under the frame's interrupt budget. Evaluated
 * before the prelude, so `JSON.stringify` is the realm's own.
 */
const describeThrown = `(function (stringify) {
  return function (value) {
    var text = stringify(value)
    return typeof text === "string" && text.length <= ${raisedTextUnits} ? text : undefined
  }
})(JSON.stringify)`

/**
 * Projects what a cell threw into a raised outcome from what crossed the
 * boundary as primitive strings: the thrown string itself, the value's `name`
 * and `message`, and its bounded JSON description.
 */
const raisedFrom = (
  thrown: string | undefined,
  cause: ReturnType<typeof causeOf>,
  described: string | undefined
): Cell.Raised =>
  new Cell.Raised({
    name: cause.name ?? "Error",
    // Never `String(object)`: a cell that threw a structured value is told
    // what it threw. See `Sandbox` `describe`.
    message: thrown ?? cause.message ??
      (described === undefined
        ? "The cell threw a value that has no bounded JSON form"
        : Sandbox.raisedOutcome(JSON.parse(described)).message)
  })

/** The part of quickjs-emscripten-core's runtime `executePendingJobs` reads its out-pointer through. */
interface JobMemory {
  newMutablePointerArray: (length: number) => { readonly value: { readonly ptr: number } }
  readonly module: { readonly HEAPU8: Uint8Array }
}

/**
 * Makes `runtime.executePendingJobs` safe to call when a job grows the
 * WebAssembly memory, and answers whether it could.
 *
 * quickjs-emscripten-core 0.32 learns which context a job ran in from an
 * out-pointer, and reads it through a typed-array view made before the job
 * ran. Growing the memory detaches that view, the read answers `undefined`,
 * and the runtime builds a second context nobody owns: disposal then aborts
 * the whole module on `list_empty(&rt->gc_obj_list)`. A cell reaches it with
 * one large string after an `await`, and so does the realm's own parse of a
 * large flow result. The view is therefore rebuilt over the current buffer on
 * every read.
 */
const growthSafeJobs = (runtime: QuickJSRuntime): boolean => {
  const memory = (runtime as unknown as { readonly memory?: Partial<JobMemory> }).memory
  /* v8 ignore next 3 -- the pinned quickjs-emscripten-core has both members; a release that renames either fails every realm open here instead of running unguarded */
  if (typeof memory?.newMutablePointerArray !== "function" || !(memory.module?.HEAPU8 instanceof Uint8Array)) {
    return false
  }
  const module = memory.module
  const allocate = memory.newMutablePointerArray.bind(memory)
  memory.newMutablePointerArray = (length) => {
    const lifetime = allocate(length)
    const ptr = lifetime.value.ptr
    Object.defineProperty(lifetime.value, "typedArray", {
      get: () => new Int32Array(module.HEAPU8.buffer, ptr, length)
    })
    return lifetime
  }
  return true
}

/**
 * Makes one pending promise in the realm and hands its resolver to `keep`.
 * Evaluated before the prelude, so `Promise` is the realm's own. The host
 * settles the promise by calling that resolver with a primitive string; see
 * `queue`.
 */
const deferredFactory = `(function (Deferred) {
  return function (keep) {
    return new Deferred(function (resolve) { keep(resolve) })
  }
})(Promise)`

/** The deepest JSON nesting a flow result may have and still be handed to the realm's parser. */
const replyDepth = 128

export {
  /**
   * @category constructors
   * @since 0.1.0
   */
  cacheSuccessful,
  /**
   * @category layers
   * @since 0.1.0
   */
  layerVariant,
  /**
   * @category constructors
   * @since 0.1.0
   */
  loadModule,
  /**
   * @category services
   * @since 0.1.0
   */
  Variant,
  /**
   * @category models
   * @since 0.1.0
   */
  type VariantService
} from "./QuickJSVariant.ts"

/**
 * Provides the single-file build, which Node and a browser both compile.
 *
 * @category layers
 * @since 0.1.0
 */
export const layerVariantLive: Layer.Layer<QuickJSVariant.Variant> = Layer.succeed(QuickJSVariant.Variant)({
  variant: singlefile
})

/**
 * Synchronous monotonic-enough clock required by QuickJS's interrupt callback.
 *
 * @category models
 * @since 0.1.0
 */
export interface ComputeClockService {
  readonly now: () => number
}

/**
 * Synchronous monotonic-enough clock required by QuickJS's interrupt callback.
 *
 * @category services
 * @since 0.1.0
 */
export class ComputeClock extends Context.Service<ComputeClock, ComputeClockService>()(
  "@smthrs/harness/QuickJSSandbox/ComputeClock"
) {}

/**
 * Provides the browser-safe host clock behind the QuickJS clock seam.
 *
 * @category layers
 * @since 0.1.0
 */
export const layerClockLive: Layer.Layer<ComputeClock> = Layer.succeed(ComputeClock)({ now: () => Date.now() })

const capabilities: Sandbox.Capabilities = {
  calls: true,
  memoryBytes: true,
  steps: true,
  timeMs: true
}

/** A realm whose runtime the host's own stack overflowed inside. */
interface RealmRuntime extends Sandbox.Realm {
  readonly broken: () => boolean
}

const hostStackOverflow = new Cell.Rejected({
  code: "limit_exceeded",
  reason: "stack",
  message: "The cell overflowed the host's stack. Its QuickJS module was quarantined; use a fresh variant to resume."
})

/**
 * Opens one QuickJS realm that lives for a whole run.
 *
 * The acquire/release is the pair the per-cell binding uses, moved up to the
 * caller's scope: teardown is still scope finalization and cancellation is still
 * fiber interruption, so nothing threads an abort signal. What changes is
 * lifetime — every cell is evaluated against the same context, so a top-level
 * declaration made in frame 3 is still bound in frame 9.
 *
 * Each cell is evaluated as `evalCode(text, "cell-<frame>.js", 128)`:
 * `JS_EVAL_TYPE_GLOBAL | JS_EVAL_FLAG_ASYNC`. That combination, measured on the
 * shipped variant, does three things at once — top-level `await` compiles, the
 * result is a promise the existing drive loop already knows how to poll, and
 * top-level declarations land in the realm rather than in an async wrapper that
 * dies with the frame. The raw numeric flag is passed because
 * `quickjs-emscripten-core`'s options object does not spell the async flag but
 * hands a numeric `options` straight through.
 *
 * The per-frame budgets survive the move unchanged, because they are counters
 * the interrupt handler reads rather than properties of the runtime: `timeMs`
 * and `steps` reset at each frame's start and the compute clock keeps refunding
 * host-call duration.
 *
 * `memoryBytes` becomes a **run** budget, and it is enforced in two places
 * because one of them cannot see half the heap. `runtime.setMemoryLimit` covers
 * the object graph and refuses any single allocation larger than the whole
 * ceiling; it does not count string data at all on the shipped variant, so
 * accumulation across frames escapes it entirely. The panel probe supplies that
 * half: it weighs what the realm's own names hold and a frame that opens over
 * the ceiling is refused before it runs, with the heaviest names stated. Failed
 * probes also close admission: the last reading predates the cell's mutations.
 * Refusal persists until the caller closes the realm, because an arbitrary
 * recovery cell could allocate instead of freeing memory.
 */
const openRuntime = (
  module: QuickJSWASMModule,
  options: Sandbox.RealmOptions,
  clock: ComputeClockService
): Effect.Effect<RealmRuntime, Sandbox.SandboxError, Scope.Scope> =>
  Effect.gen(function*() {
    if (QuickJSLifecycle.isQuarantined(module)) {
      return yield* new Sandbox.SandboxError({
        code: "runtime_failed",
        message: "The QuickJS module was quarantined after a host stack overflow"
      })
    }
    const realmLimits = Sandbox.withDefaults(capabilities, options.limits)
    /* v8 ignore next -- `withDefaults` fills `timeMs` from `defaultLimits` whenever the `timeMs` capability is declared, and this binding declares it, so the coalesce never reaches its fallback; it only discharges the optional type on `Sandbox.Limits` */
    let timeMs = realmLimits.timeMs ?? Sandbox.defaultLimits.timeMs
    /* v8 ignore next -- `withDefaults` fills `memoryBytes` whenever the `memoryBytes` capability is declared, and this binding declares it, so the coalesce only discharges the optional type */
    const memoryBytes = realmLimits.memoryBytes ?? Sandbox.defaultLimits.memoryBytes
    let stepBudget = realmLimits.steps

    const interrupt = QuickJSLifecycle.interruptBudget(() => clock.now())
    interrupt.arm(timeMs, stepBudget)
    let exhausted: Cell.Rejected | undefined
    let pending: Array<Sandbox.PendingCall> = []
    let closing = true
    let ordinal = 0
    let boundary: typeof Sandbox.FrameBoundary.Type = { terminal: "timeout", dispatched: -1, settled: -1 }
    let lines: Array<printChannel.Statement> = []
    let retained = 0
    let unread = 0
    let recorded: Recorded | undefined
    let justification: string | undefined
    // Set when the host's own stack overflowed inside the interpreter. The
    // runtime is then unusable and aborts the process when it is disposed, so
    // nothing touches it again: every finalizer below skips it.
    let broken = false

    /**
     * Calls into the interpreter. The interpreter reports its own failures as
     * results, so anything thrown out of it is the host's stack overflowing
     * inside it, and the realm is broken.
     */
    const enter = <A>(call: () => A): A => {
      try {
        return call()
      } catch (error) {
        broken = true
        QuickJSLifecycle.abandon(module)
        throw error
      }
    }

    const runtime: QuickJSRuntime = yield* Effect.acquireRelease(
      Effect.sync(() => module.newRuntime()),
      (runtime) =>
        Effect.sync(() => {
          if (!broken) runtime.dispose()
        })
    )
    /* v8 ignore next 6 -- see `growthSafeJobs`: the pinned binding always has the members the guard needs */
    if (!growthSafeJobs(runtime)) {
      return yield* new Sandbox.SandboxError({
        code: "runtime_failed",
        message: "This QuickJS binding cannot run promise jobs safely across memory growth"
      })
    }
    yield* Effect.sync(() => {
      /* v8 ignore else -- `withDefaults` fills `memoryBytes` whenever the `memoryBytes` capability is declared, and this binding declares it, so the heap ceiling is always set */
      if (realmLimits.memoryBytes !== undefined) {
        runtime.setMemoryLimit(realmLimits.memoryBytes)
      }
      runtime.setMaxStackSize(QuickJSLifecycle.stackBytes)
      runtime.setInterruptHandler(() => {
        const hit = interrupt.poll()
        if (hit === "time") {
          exhausted = exhausted ?? timeLimitExceeded(timeMs)
          return true
        }
        if (hit === "steps") {
          exhausted = exhausted ?? new Cell.Rejected({
            code: "limit_exceeded",
            message: `This cell exceeded its limit of ${stepBudget} interpreter steps`
          })
          return true
        }
        return false
      })
    })
    const context: QuickJSContext = yield* Effect.acquireRelease(
      Effect.sync(() => runtime.newContext()),
      (context) =>
        Effect.sync(() => {
          if (!broken) context.dispose()
        })
    )

    // Each a scoped resource of its own rather than part of the context
    // acquire: a helper the realm cannot evaluate fails the open, the scope
    // closes, and the context and runtime are disposed. Finalizers run in
    // reverse, so these handles are still released before them.
    const newDeferred = yield* Effect.acquireRelease(
      Effect.sync(() =>
        evaluated(context, context.evalCode(deferredFactory), "The realm could not install its deferred factory")
      ),
      (handle) =>
        Effect.sync(() => {
          if (!broken) handle.dispose()
        })
    )
    // The resolver of the promise `newDeferred` is making, owned by the host
    // from the moment the realm hands it over.
    let resolver: QuickJSHandle | undefined
    const keep = yield* Effect.acquireRelease(
      Effect.sync(() =>
        context.newFunction("keep", (resolve) => {
          resolver = resolve.dup()
          return context.undefined
        })
      ),
      (handle) =>
        Effect.sync(() => {
          if (!broken) handle.dispose()
        })
    )

    // Captured beside it, before the prelude or any cell runs.
    const describe = yield* Effect.acquireRelease(
      Effect.sync(() =>
        evaluated(context, context.evalCode(describeThrown), "The realm could not install its describer")
      ),
      (handle) =>
        Effect.sync(() => {
          if (!broken) handle.dispose()
        })
    )

    /**
     * A bridge argument's text. The prelude passes only strings it encoded
     * itself, so anything else is refused back into the realm unread.
     */
    const bridged = (handle: QuickJSHandle, limit: number): string => {
      const text = stringOf(context, handle, limit)
      /* v8 ignore next 3 -- the prelude holds the only references to the bridge functions and calls them with strings it built and measured, so no cell can pass anything else or anything longer; the refusal exists so a future prelude cannot hand `getString` an object or an unbounded string */
      if (text === undefined) {
        throw new TypeError(`The host bridge accepts primitive strings of at most ${limit} UTF-16 code units only`)
      }
      return text
    }

    const install = (name: string, implementation: Parameters<QuickJSContext["newFunction"]>[1]): void => {
      const handle = context.newFunction(name, implementation)
      context.setProp(context.global, name, handle)
      handle.dispose()
    }

    const heapUsed = (): number => {
      // The usage record is QuickJS's own object: its one counter is read by
      // handle, as the number it is, and nothing else of it crosses.
      return runtime.computeMemoryUsage().consume((snapshot) =>
        context.getProp(snapshot, "memory_used_size").consume((used) => {
          /* v8 ignore next -- QuickJS writes the counter as a number on every usage record; reading no heap as available is the closed answer if it ever does not */
          if (context.typeof(used) !== "number") return Number.POSITIVE_INFINITY
          return context.getNumber(used)
        })
      )
    }

    const abort = (message: string): void => {
      closing = true
      for (const call of pending.splice(0)) call.abort(message)
    }

    const queue = (
      kind: "call" | "checkpoint",
      flow: string,
      input: Schema.Json,
      at: Schema.Json | undefined,
      declared = false
    ): QuickJSHandle => {
      if (closing) throw new Error("The cell is closing; no further host calls are accepted")
      resolver = undefined
      const made = context.callFunction(newDeferred, context.undefined, keep)
      const resolve = resolver as QuickJSHandle | undefined
      resolver = undefined
      /* v8 ignore next 6 -- the factory is the realm's own Promise constructor, captured before any cell ran, and it calls `keep` synchronously, so it fails only when the heap or the frame's budget runs out inside this one allocation */
      if (made.error !== undefined || resolve === undefined) {
        resolve?.dispose()
        if (made.error === undefined) made.value.dispose()
        else made.error.dispose()
        throw new Error("The realm could not allocate a host call")
      }
      const heapRefusal = (message: string): Cell.Rejected =>
        new Cell.Rejected({ code: "limit_exceeded", reason: "heap", message })
      // The promise is settled with a primitive handle only: `undefined` when
      // the reply is refused, the reply's JSON text otherwise. Resolving with
      // an object would have promise resolution read its `then`, which a cell
      // can define on `Object.prototype`, in the host's call. The failure is
      // released unread; nothing of it is dumped into the host.
      const settle = (value: QuickJSHandle): void => {
        const settled = context.callFunction(resolve, context.undefined, value)
        if (settled.error === undefined) settled.value.dispose()
        /* v8 ignore next 4 -- resolving with a primitive runs no cell code, so it fails only when queueing the reaction job itself runs out of heap */
        else {
          settled.error.dispose()
          exhausted = exhausted ?? heapRefusal("Materializing the flow result exceeded the realm's limits.")
        }
        resolve.dispose()
      }
      const reply = (payload: Schema.Json): void => {
        const remaining = Math.max(0, memoryBytes - heapUsed())
        // The realm's parser builds the reply, so its cost is priced before the
        // text is handed over: a parse that ran out of heap part-way would
        // surface inside the cell as an error it could catch. JSON byte length
        // misses the storage for values, properties and array slots, so each
        // allocation is priced conservatively on top of scratch space for the
        // bridge. Nesting is bounded too, on the host's stack and the realm's.
        let payloadBytes = 64 * 1024
        let tooDeep = false
        const values: Array<readonly [Schema.Json, number]> = [[payload, 0]]
        while (values.length > 0 && payloadBytes < remaining && !tooDeep) {
          const [value, depth] = values.pop()!
          payloadBytes += 64
          if (typeof value === "string") payloadBytes += bytes.size(value) * 2
          else if (value !== null && typeof value === "object") {
            if (depth >= replyDepth) tooDeep = true
            else {
              for (const [key, child] of Object.entries(value)) {
                payloadBytes += 128 + bytes.size(key) * 2
                values.push([child, depth + 1])
              }
            }
          }
        }
        if (tooDeep) {
          exhausted = heapRefusal("Materializing the flow result exceeded the realm's limits.")
          settle(context.undefined)
          return
        }
        // The text itself is held beside the tree the parser builds from it.
        const text = payloadBytes < remaining ? JSON.stringify(payload) : ""
        payloadBytes += text.length * 2
        if (payloadBytes >= remaining) {
          exhausted = exhausted ?? heapRefusal(
            `The flow result is estimated to need ${payloadBytes} bytes of QuickJS heap, but only ${remaining} bytes remain ` +
              `under this run's ceiling of ${memoryBytes}. The result was not materialized.`
          )
          settle(context.undefined)
          return
        }
        context.newString(text).consume(settle)
      }
      pending.push({
        ordinal: ordinal++,
        flow,
        input,
        kind,
        ...(at === undefined ? {} : { at }),
        ...(declared ? { declared } : {}),
        settle: (result) =>
          reply(
            result.outcome === "success"
              ? { ok: true, value: result.value ?? null }
              : { ok: false, aborted: false, failure: Cell.callFailure(result) }
          ),
        abort: (message) =>
          reply({
            ok: false,
            aborted: true,
            failure: Cell.callFailure(refusal(undefined, message))
          })
      })
      return made.value
    }
    install("__call", (flowHandle, inputHandle, atHandle, declaredHandle) =>
      queue(
        "call",
        bridged(flowHandle, callFlowUnits),
        Schema.decodeUnknownSync(Schema.Json)(JSON.parse(bridged(inputHandle, callInputUnits))),
        decodedAt(bridged(atHandle, callAtUnits)),
        declaredHandle !== undefined && bridged(declaredHandle, callFlowUnits) === "declared"
      ))
    install("__checkpoint", () => queue("checkpoint", checkpointFlow, null, undefined))
    // Each payload is measured inside QuickJS before it is copied; see
    // `stringWithin`. Encoded UTF-16 units are bounded separately from the
    // print channel's rendered UTF-8 byte budgets.
    const payloadFits = (handle: QuickJSHandle, limit: number): boolean => stringWithin(context, handle, limit)

    install("__print", (partsHandle) => {
      // Check this payload before copying, parsing or rendering it, even
      // while earlier statements have left the retention budget unspent.
      if (
        retained >= Sandbox.printRetainedBytes || partsHandle === undefined ||
        !payloadFits(partsHandle, Sandbox.printRetainedBytes)
      ) {
        unread = unread + 1
        return context.undefined
      }
      const line = printed(bridged(partsHandle, Sandbox.printRetainedBytes))
      retained = retained + bytes.size(line.text) + 1
      lines.push(line)
      return context.undefined
    })
    install("__intent", (kindHandle, payloadHandle) => {
      if (!payloadFits(payloadHandle, intentPayloadUnits)) return context.false
      const kind = bridged(kindHandle, callFlowUnits)
      const payload = Schema.decodeUnknownSync(Schema.Json)(JSON.parse(bridged(payloadHandle, intentPayloadUnits)))
      if (kind === "done") recorded = { kind: "done", output: Cell.renderText(payload), value: payload }
      else if (kind === "park") {
        const park = parkPayload(payload)
        recorded = { kind: "park", reason: park.reason, message: Cell.renderText(park.message) }
      } else justification = Cell.renderText(payload)
      return context.undefined
    })

    const installed = context.evalCode(replPrelude(catalogOf(options.flows), options.task ?? ""))
    if (installed.error !== undefined) {
      const failure = installed.error.consume((error) => causeOf(context, error))
      return yield* new Sandbox.SandboxError({
        code: "runtime_failed",
        message: "The sandbox prelude failed to install",
        cause: failure
      })
    }
    // What the prelude evaluated to: the function that clears the completion
    // seal. The host holds it as a handle rather than as a global, so no cell
    // can reach it and no cell can shadow it.
    const openFrame = installed.value
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (!broken) openFrame.dispose()
      })
    )

    // The names a fresh realm already holds, snapshotted after the prelude so
    // `ctx` and `console` are part of the baseline rather than part of the
    // panel. Doubly encoded so no name — `__proto__` included — can reach the
    // probe's source as anything but data.
    const snapshot = evaluated(
      context,
      context.evalCode("JSON.stringify(Object.getOwnPropertyNames(globalThis))"),
      "The realm could not list its own names"
    )
    const baseline = snapshot.consume((names) => bridged(names, probeUnits))

    // Built once, called every frame. The handle lives on this scope beside the
    // context that made it, which is what keeps the probe's intrinsics the ones
    // a fresh realm had rather than the ones a cell left behind.
    const probe = evaluated(
      context,
      context.evalCode(panelProbe(JSON.stringify(baseline))),
      "The realm could not install its panel probe"
    )
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (!broken) probe.dispose()
      })
    )

    let bindings: ReadonlyArray<VariablesPanel.Binding> = []
    let weighed: ReadonlyArray<typeof Weighed.Type> = []
    let held = 0
    let unweighed: { readonly root: string; readonly bytes: number } | undefined
    let needsProbe = false

    const readProbe = (): void => {
      needsProbe = true
      const read = enter(() => context.callFunction(probe, context.undefined))
      if (read.error !== undefined) {
        read.error.dispose()
        return
      }
      // A reading too large to copy out is no reading: admission stays closed,
      // exactly as it does for a probe the realm could not finish.
      const reading = read.value.consume((text) => stringOf(context, text, probeUnits))
      if (reading === undefined) return
      const measured = decodeProbe(JSON.parse(reading))
      weighed = measured.names
      held = measured.bytes
      unweighed = measured.partial ? { root: measured.partialRoot, bytes: measured.partialBytes } : undefined
      bindings = measured.names.map((entry) =>
        new VariablesPanel.Binding({ name: entry.name, type: entry.type, size: entry.size })
      )
      needsProbe = false
    }

    const evaluateFrame = (
      evaluation: Sandbox.RealmEvaluation,
      limits: Sandbox.EvaluationLimits
    ): Effect.Effect<Sandbox.RealmFrame, Sandbox.SandboxError | HarnessError> => {
      /* v8 ignore next -- the validated frame inherits the opening totalMs default */
      const totalMs = limits.totalMs ?? Sandbox.defaultLimits.totalMs
      const frameStarted = clock.now()
      let pausedAtForFrame: number | undefined
      let pausedMs = 0
      return Effect.gen(function*() {
        /* v8 ignore next -- the validated frame inherits the opening timeMs default */
        timeMs = limits.timeMs ?? Sandbox.defaultLimits.timeMs
        stepBudget = limits.steps
        // Per-frame budgets and per-frame buffers, reset before anything can
        // settle the frame. They are counters, not properties of the runtime, so
        // a realm that outlives one cell still charges each cell its own — and
        // resetting them first is what keeps a frame that ends before its cell
        // runs from being handed the previous frame's print buffer.
        interrupt.arm(timeMs, stepBudget)
        exhausted = undefined
        pending = []
        closing = false
        ordinal = 0
        boundary = { terminal: "timeout", dispatched: -1, settled: -1 }
        lines = []
        retained = 0
        unread = 0
        recorded = undefined
        justification = undefined
        // The realm's own per-frame state: the seal a completion set. A frame
        // whose transition the harness refused is asked again inside the same
        // frame, so the retry has to open on an unsealed realm.
        const catalog = evaluation.flows === undefined ? undefined : context.newString(catalogOf(evaluation.flows))
        const opened = enter(() =>
          catalog === undefined
            ? context.callFunction(openFrame, context.undefined)
            : context.callFunction(openFrame, context.undefined, catalog)
        )
        catalog?.dispose()
        if (opened.error !== undefined) {
          const failure = opened.error.consume((error) => causeOf(context, error))
          return yield* new Sandbox.SandboxError({
            code: "runtime_failed",
            message: "The realm could not open the frame",
            cause: failure
          })
        }
        opened.value.dispose()

        // Whatever the frame produced, the prints are delivered with it and the
        // panel is read after it, so the answer is assembled in one place. A
        // frame that printed past the retention ceiling says so as its last
        // line, because a buffer that simply stopped would read as a cell that
        // simply stopped printing.
        const frameOf = (outcome: Cell.Outcome): Sandbox.RealmFrame => ({
          outcome,
          ...(outcome._tag === "rejected" && outcome.code === "limit_exceeded"
            ? { boundary: { ...boundary, terminal: "settled" as const } }
            : {}),
          prints: printChannel.buffer(lines, unread),
          bindings
        })

        // The run's memory budget, judged against what the realm's own names
        // weigh rather than against a heap counter that cannot see them. A
        // frame that opens over the ceiling runs nothing. Keep the reading:
        // admitting a recovery cell also admits arbitrary further allocations.
        // A missed probe can be retried under this frame's fresh budget, but
        // never admits user code on the strength of its stale reading.
        if (needsProbe) readProbe()
        if (needsProbe) return frameOf(tooLargeToWeigh(0, memoryBytes, "unknown", 0))
        if (unweighed !== undefined) {
          const refusal = tooLargeToWeigh(held, memoryBytes, unweighed.root, unweighed.bytes, "memory")
          return frameOf(refusal)
        }
        if (held > memoryBytes) {
          const refusal = overBudget(held, memoryBytes, weighed)
          return frameOf(refusal)
        }

        // The boundary's own parse when it has one; see `RealmEvaluation.program`.
        const compiled = evaluation.program ?? Sandbox.compile(evaluation.cell)
        if (compiled instanceof Cell.Rejected) return frameOf(compiled)

        // From here a cell may mutate the realm. Only a completed probe can
        // establish its weight again, including after interruption or timeout.
        needsProbe = true
        const started = enter(() => context.evalCode(compiled, `cell-${evaluation.frame}.js`, 128))
        if (started.error !== undefined) {
          const failure = started.error.consume((error) => causeOf(context, error))
          return frameOf(
            new Cell.Rejected({
              code: "compile_failed",
              /* v8 ignore next -- QuickJS reports a compile failure as an Error object whose `message` is a string, so the fallback only discharges the absent case the boundary read is typed with */
              message: `The cell did not compile: ${failure.message ?? "the realm gave no message"}`
            })
          )
        }
        const cellHandle = started.value

        let settled: Cell.Outcome | undefined
        const poll = (): void => {
          // Teardown alone runs jobs once admission closes, under its own budget.
          if (closing) return
          enter(() => runtime.executePendingJobs())
          if (exhausted !== undefined) {
            settled = exhausted
            return
          }
          const state = context.getPromiseState(cellHandle)
          if (state.type === "pending") return
          if (state.type === "fulfilled") {
            // A script's completion value is not a transition and is never read:
            // a REPL cell says what it wants by calling `ctx.done` or `ctx.park`,
            // and saying nothing asks for another frame.
            state.value.dispose()
            settled = replOutcome(recorded, justification)
            return
          }
          // What the cell threw never leaves the realm as an object. A thrown
          // string is read as it is; of anything else its `name` and `message`
          // are read by handle, and its shape as bounded JSON the realm wrote.
          // Each can run the cell's accessors, in the realm and under this
          // frame's budget, and a frame they exhaust settles on that limit.
          const raised = state.error.consume((error) => {
            if (context.typeof(error) === "string" && !stringWithin(context, error, raisedTextUnits)) {
              return new Cell.Raised({
                name: "Error",
                message: `The cell threw a string longer than ${raisedTextUnits} UTF-16 code units`
              })
            }
            const thrown = stringOf(context, error, raisedTextUnits)
            const cause = causeOf(context, error)
            const encoded = thrown === undefined && cause.message === undefined
              ? enter(() => context.callFunction(describe, context.undefined, error))
              : undefined
            const described = encoded === undefined
              ? undefined
              : encoded.error === undefined
              ? encoded.value.consume((text) => stringOf(context, text, raisedTextUnits))
              : encoded.error.consume(() => undefined)
            return raisedFrom(thrown, cause, described)
          })
          settled = exhausted ?? raised
        }

        const outcome = yield* Sandbox.driveCell({
          pending,
          replay: evaluation.replay,
          progress: (dispatched, settled) => {
            boundary = { terminal: "timeout", dispatched, settled }
          },
          ...(evaluation.mint === undefined
            ? {}
            : {
              mint: (mint: Sandbox.Mint) =>
                Effect.suspend(() => {
                  const pausedAt = clock.now()
                  return evaluation.mint!(mint).pipe(
                    Effect.onExit(() =>
                      Effect.sync(() => {
                        interrupt.pause(clock.now() - pausedAt)
                      })
                    )
                  )
                })
            }),
          ...(evaluation.bounded === undefined ? {} : { bounded: evaluation.bounded }),
          // Calls run one at a time, so no paused call is in flight when the
          // next is issued. A paused flow does not spend the backstop at all.
          remainingMs: (flow) =>
            limits.pauseTotalMsFor?.includes(flow) === true
              ? undefined
              : totalMs - (clock.now() - frameStarted - pausedMs),
          flush: () => poll(),
          finished: () => {
            poll()
            if (settled !== undefined) return settled
            if (pending.length > 0) return undefined
            return new Cell.Rejected({
              code: "stalled",
              message:
                "The cell awaited something that never settles. Inside a cell the only thing worth awaiting is ctx.call."
            })
          },
          abort,
          handler: (call) =>
            Effect.suspend(() => {
              const pausedAt = clock.now()
              const pausesFrame = limits.pauseTotalMsFor?.includes(call.flow) === true
              if (pausesFrame) pausedAtForFrame = pausedAt
              return evaluation.call(call).pipe(
                Effect.onExit(() =>
                  Effect.sync(() => {
                    interrupt.pause(clock.now() - pausedAt)
                    if (pausesFrame) {
                      pausedMs += clock.now() - pausedAt
                      pausedAtForFrame = undefined
                    }
                  })
                )
              )
            }),
          limits
        }).pipe(
          // Closing is irreversible within this frame. Rejecting a bridge
          // resumes user catch/finally blocks, so admission must close before
          // any of those jobs can allocate another host-owned promise handle.
          Effect.ensuring(
            Effect.sync(() => {
              closing = true
              if (broken) return
              try {
                // A cleanup may keep scheduling promise jobs even without host
                // calls. Bound that work independently of the compute clock.
                for (let jobs = 0;; jobs++) {
                  abort("The cell was interrupted")
                  if (jobs >= 1024 || !runtime.hasPendingJob()) break
                  runtime.executePendingJobs(1).dispose()
                }
              } finally {
                cellHandle.dispose()
              }
            })
          )
        )

        if (evaluation.replay !== undefined) {
          // A timed-out attempt never reached the probe below. A later frame
          // must measure its retained memory before admitting more user code.
          return { outcome: evaluation.replay.outcome, prints: "", bindings, boundary: evaluation.replay.boundary }
        }

        // The panel, read from the realm the cell just ran in. It shares the
        // frame's remaining budget. A failed probe leaves admission closed
        // rather than trusting the reading from before the cell. What a cell
        // cannot do is take the reading away: the probe holds its own
        // intrinsics from before any cell ran, so a realm whose `Object` a cell
        // has rebound is still weighed and still named.
        readProbe()
        return frameOf(outcome)
      }).pipe(
        limits.pauseTotalMsFor?.length && evaluation.replay === undefined
          ? Effect.raceFirst(Effect.gen(function*() {
            for (;;) {
              const now = clock.now()
              const elapsed = now - frameStarted - pausedMs -
                (pausedAtForFrame === undefined ? 0 : now - pausedAtForFrame)
              const remaining = totalMs - elapsed
              if (remaining <= 0) {
                return {
                  outcome: timeLimitExceeded(totalMs),
                  boundary,
                  prints: "",
                  bindings
                } satisfies Sandbox.RealmFrame
              }
              yield* Effect.sleep(Duration.millis(Math.max(1, remaining)))
            }
          }))
          : Effect.timeoutOrElse({
            // Replay is stopped by its recorded boundary, not a second clock.
            duration: evaluation.replay === undefined ? totalMs : Infinity,
            orElse: () =>
              Effect.succeed<Sandbox.RealmFrame>({
                outcome: timeLimitExceeded(totalMs),
                boundary,
                prints: "",
                bindings
              })
          })
      )
    }

    const evaluate = (evaluation: Sandbox.RealmEvaluation) =>
      Sandbox.evaluationLimits(realmLimits, evaluation.limits).pipe(
        Effect.flatMap((limits) => evaluateFrame(evaluation, limits)),
        // The overflow is the cell's to answer, as a typed rejection; any other
        // defect is still a defect.
        Effect.catchDefect((defect) =>
          broken
            ? Effect.succeed<Sandbox.RealmFrame>({
              outcome: hostStackOverflow,
              boundary: { ...boundary, terminal: "settled" },
              prints: printChannel.buffer(lines, unread),
              bindings: []
            })
            : Effect.die(defect)
        )
      )

    return { evaluate, broken: () => broken }
  })

/**
 * Opens one QuickJS realm that lives for a whole run, over a runtime it
 * quarantines when the host's own stack overflowed inside the interpreter.
 *
 * That runtime is unusable and aborts the process when it is disposed, so it
 * is abandoned undisposed, its memory with it. The overflowing frame reports
 * the stack refusal; later frames and new realms refuse the quarantined module.
 */
const openRealm = (
  module: QuickJSWASMModule,
  options: Sandbox.RealmOptions,
  clock: ComputeClockService
): Effect.Effect<Sandbox.Realm, Sandbox.SandboxError, Scope.Scope> =>
  Effect.gen(function*() {
    const owned = yield* Scope.fork(yield* Effect.scope)
    const runtime = yield* openRuntime(module, options, clock).pipe(Scope.provide(owned))
    return {
      evaluate: (evaluation) =>
        Effect.gen(function*() {
          if (QuickJSLifecycle.isQuarantined(module)) {
            return yield* new Sandbox.SandboxError({
              code: "runtime_failed",
              message: "The QuickJS module was quarantined after a host stack overflow"
            })
          }
          const frame = yield* runtime.evaluate(evaluation)
          if (runtime.broken()) yield* Scope.close(owned, Exit.void)
          return frame
        })
    }
  })

/**
 * Constructs the QuickJS sandbox over the build the host names, compiling the
 * WebAssembly module once.
 *
 * @category constructors
 * @since 0.1.0
 */
export const makeWithVariant: Effect.Effect<
  Sandbox.Sandbox,
  Sandbox.SandboxError,
  ComputeClock | QuickJSVariant.Variant
> = Effect
  .gen(function*() {
    const clock = yield* ComputeClock
    const module = yield* QuickJSVariant.compiledModule
    return Sandbox.make({
      capabilities,
      openRealm: (options) => openRealm(module, options, clock)
    })
  })

/**
 * Constructs the QuickJS sandbox over the single-file build.
 *
 * The build is fixed here rather than left in the requirements, so the clock
 * stays the only seam this constructor asks its caller to fill. A host that
 * names its own build uses {@link makeWithVariant}.
 *
 * @category constructors
 * @since 0.1.0
 * @slop
 */
export const makeWithClock: Effect.Effect<Sandbox.Sandbox, Sandbox.SandboxError, ComputeClock> = makeWithVariant.pipe(
  Effect.provide(layerVariantLive)
)

/**
 * Constructs the QuickJS sandbox with the live clock layer.
 *
 * @category constructors
 * @since 0.1.0
 */
export const make: Effect.Effect<Sandbox.Sandbox, Sandbox.SandboxError> = makeWithClock.pipe(
  Effect.provide(layerClockLive)
)

/**
 * Provides the QuickJS sandbox over the build the host names.
 *
 * @category layers
 * @since 0.1.0
 */
export const layerWithVariant: Layer.Layer<Sandbox.Sandbox, Sandbox.SandboxError, QuickJSVariant.Variant> = Layer
  .effect(
    Sandbox.Sandbox
  )(makeWithVariant.pipe(Effect.provide(layerClockLive)))

/**
 * Provides the QuickJS sandbox over the single-file build.
 *
 * @category layers
 * @since 0.1.0
 * @slop
 */
export const layer: Layer.Layer<Sandbox.Sandbox, Sandbox.SandboxError> = Layer.effect(Sandbox.Sandbox)(make)
