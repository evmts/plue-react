/**
 * Persistent zembed sessions for agent Code Mode. The host owns the journal
 * and settles effects in issue order through Sandbox.driveCell.
 * @since 1.0.0-rc.24
 */

import { Effect, Layer } from "effect"
import { Errors, Runtime } from "zembed"
import * as Cell from "./Cell.ts"
import * as bytes from "./internal/bytes.ts"
import * as printChannel from "./internal/printChannel.ts"
import * as protocol from "./internal/realmProtocol.ts"
import * as bridge from "./internal/zembedBridge.ts"
import * as Sandbox from "./Sandbox.ts"
import * as VariablesPanel from "./VariablesPanel.ts"

const capabilities = { calls: true, memoryBytes: true, steps: true, timeMs: true }
const failure = (cause: unknown) =>
  new Sandbox.SandboxError({
    code: "runtime_failed",
    message: "The zembed session failed",
    cause
  })
const limit = (message: string) => new Cell.Rejected({ code: "limit_exceeded", message })

// Capture the two channels before removing the guest's raw host bindings.
// Only the host can reset the completion seal or refresh the catalog. Pass
// the key as data, outside the source of any function visible to user code.
const bootstrap = (options: Sandbox.RealmOptions, key: string) => `
(function (key, call, pin, emit, encode) {
  globalThis.__call = (flow,input,at,declared) => call(encode([flow,input,at,declared]))
  globalThis.__checkpoint = () => pin(null)
  globalThis.__print = parts => emit("print:" + (parts && parts.length <= ${Sandbox.printRetainedBytes} ? parts : ""))
  globalThis.__intent = (kind, payload) => {
    if (payload.length > ${protocol.intentPayloadUnits}) return false
    emit(kind + ":" + payload)
  }
  for (const name of ["tools","ALL_TOOLS","text","image","load","store","performance",
    "setTimeout","clearTimeout","yield_control","exit","WeakRef","FinalizationRegistry"]) delete globalThis[name]
  // zembed's own report writer consults these globals between turns.
  // Preserve the writer even if agent code tries to replace an intrinsic.
  for (const name of ["JSON","String","Promise","Error"]) {
    const original = globalThis[name]
    Object.defineProperty(globalThis,name,{get:()=>original,set:()=>{},configurable:false})
  }
  Object.freeze(JSON)
  for (const prototype of [Array.prototype,Map.prototype,Set.prototype,Object.prototype]) Object.freeze(prototype)
  const reset = ${protocol.replPrelude(protocol.catalogOf(options.flows), options.task ?? "")}
  Object.defineProperty(globalThis, "__smithersFrame", {value: function(token, action, catalog) {
    if (token !== key) return
    if (action === "probe") emit(probe())
    else reset(catalog)
  }})
  const probe = ${protocol.panelProbe("JSON.stringify(Object.getOwnPropertyNames(globalThis))")}
})(${key}, tools.flow, tools.checkpoint, text, JSON.stringify)`

const envelope = (result: Cell.CallResult) =>
  JSON.stringify(
    result.outcome === "success"
      ? { ok: true, value: result.value ?? null }
      : { ok: false, aborted: false, failure: Cell.callFailure(result) }
  )

const guestFailure = (message: string): Cell.Outcome => {
  if (message === "The cell waits without a pending call.") return new Cell.Rejected({ code: "stalled", message })
  if (message.startsWith("SyntaxError:")) {
    return new Cell.Rejected({ code: "compile_failed", message: "The cell did not compile: " + message })
  }
  if (/^the cell ran past its step budget$|^(InternalError: )?out of memory$|report limit/i.test(message)) {
    return limit(message)
  }
  const match = /^(\w*Error): (.*)$/s.exec(message)
  return new Cell.Raised({
    name: match?.[1] ?? "Error",
    message: (match?.[2] ?? message).slice(0, protocol.raisedTextUnits)
  })
}

// WASM memory belongs to the instance. At the TUI's 256 MiB heap size
// the bundled image fits seven simultaneous sessions, while five workers
// plus a three-member panel need eight. Only a new, unopened realm may
// use the second instance. Never replay bootstrap, user code or calls.
const allocator = (shared: Runtime.Runtime, overflow: Effect.Effect<Runtime.Runtime, Sandbox.SandboxError>) => {
  let active = 0
  return (config: { limits: { memoryBytes: number } }) =>
    Effect.acquireRelease(
      Effect.gen(function*() {
        let runtime = shared
        let session: Runtime.Session
        try {
          session = shared.sessions.open(config)
        } catch (cause) {
          if (active === 0 || !(cause instanceof Errors.HostError) || cause.code !== "out-of-memory") {
            return yield* Effect.fail(failure(cause))
          }
          runtime = yield* overflow
          session = yield* Effect.try({ try: () => runtime.sessions.open(config), catch: failure })
        }
        if (runtime === shared) active++
        return { runtime, session }
      }),
      (owner) =>
        Effect.sync(() => {
          if (owner.runtime === shared) active--
          owner.session.close()
        })
    )
}

const open = (allocate: ReturnType<typeof allocator>, options: Sandbox.RealmOptions) =>
  Effect.gen(function*() {
    // Sandbox.make validates and fills every supported limit before opening.
    const defaults = options.limits!
    const memoryBytes = defaults.memoryBytes!
    const config = { limits: { memoryBytes } }
    const owner = yield* allocate(config)
    const key = JSON.stringify(crypto.randomUUID())
    const control = (source: string) => {
      const state = owner.session.spawn({ source }).state
      if (state.status !== "done") throw new Error("Session control did not finish", { cause: state.error })
      return state.events[0]
    }
    yield* Effect.try({
      try: () => control(bootstrap(options, key)),
      catch: (cause) =>
        new Sandbox.SandboxError({ code: "runtime_failed", message: "The sandbox prelude failed to install", cause })
    })
    let bindings: ReadonlyArray<VariablesPanel.Binding> = []
    let refused: Cell.Rejected | undefined

    const evaluate: Sandbox.Realm["evaluate"] = (evaluation) =>
      Effect.gen(function*() {
        const limits = yield* Sandbox.evaluationLimits(defaults, evaluation.limits)
        const source = evaluation.program ?? Sandbox.compile(evaluation.cell)
        if (refused) return { bindings, prints: "", outcome: refused }
        if (source instanceof Cell.Rejected) return { bindings, prints: "", outcome: source }
        const total = limits.totalMs!
        const compute = limits.timeMs!
        const start = performance.now()
        let boundary: typeof Sandbox.FrameBoundary.Type = { terminal: "timeout", dispatched: -1, settled: -1 }
        let excluded = 0
        let paused: number | undefined
        const remaining = () => total - ((paused ?? performance.now()) - start - excluded)
        const pauses = (flow: string) => limits.pauseTotalMsFor?.includes(flow) === true
        const snapshot = yield* Effect.try({ try: () => owner.session.snapshot(), catch: failure })
        // A hard stop invalidates a zembed session. Roll back VM state only.
        // Settled effects remain journaled and replay uses the recorded frontier.
        let commit = false
        const rollback = Effect.sync(() => {
          if (commit) return
          owner.session.close()
          owner.session = owner.runtime.sessions.restore({ ...config, snapshot })
        })
        const run = Effect.gen(function*() {
          const catalog = evaluation.flows === undefined
            ? "undefined"
            : JSON.stringify(protocol.catalogOf(evaluation.flows))
          yield* Effect.try({
            try: () => control(`__smithersFrame(${key},"reset",${catalog})`),
            catch: (cause) =>
              new Sandbox.SandboxError({ code: "runtime_failed", message: "The realm could not open the frame", cause })
          })
          let recorded: protocol.Recorded | undefined
          let justification: string | undefined
          let unread = 0, retained = 0, ordinal = 0, elapsed = 0
          const lines: Array<printChannel.Statement> = []
          const pending: Array<Sandbox.PendingCall> = []
          // A resolution can pause the VM with sibling calls still outstanding.
          // Only deliver their results once the cell returns to a wait.
          let deferred: Array<Sandbox.PendingCall> = []
          let stopped: Cell.Outcome | undefined
          let turn: Runtime.Cell
          const advance = (step: () => Runtime.State) => {
            const before = performance.now()
            const state = step()
            elapsed += performance.now() - before
            if (elapsed >= compute || (!evaluation.replay && remaining() <= 0)) {
              stopped = protocol.timeLimitExceeded(elapsed >= compute ? compute : total)
              pending.length = 0
              return
            }
            if (state.status === "paused") {
              if (pending.length) deferred = pending.splice(0)
              return
            }
            pending.push(...deferred)
            deferred = []
            for (const event of state.events) {
              const report = bridge.decode(event, recorded !== undefined)
              const { kind } = report
              if (kind === "request") {
                pending.push({
                  ...report.call,
                  ordinal: ordinal++,
                  abort: (message) => {
                    stopped = limit(message)
                  },
                  settle: (result) => advance(() => turn.resolve({ id: report.id, value: envelope(result) }))
                })
              } else if (kind === "print") {
                const { encoded } = report
                if (!encoded || retained >= Sandbox.printRetainedBytes || encoded.length > Sandbox.printRetainedBytes) {
                  unread++
                  continue
                }
                const line = protocol.printed(encoded)
                retained += bytes.size(line.text) + 1
                lines.push(line)
              } else if (kind === "done") {
                recorded = { kind, output: Cell.renderText(report.value), value: report.value }
              } else if (kind === "park") {
                const park = protocol.parkPayload(report.value)
                recorded = { kind, reason: park.reason, message: Cell.renderText(park.message) }
              } else justification = Cell.renderText(report.value)
            }
            if (state.status === "failed") {
              stopped = guestFailure(state.error.message)
              pending.length = 0
            }
            if (state.status === "done") stopped = protocol.replOutcome(recorded, justification)
          }
          advance(() => {
            // One Smithers step is an interpreter poll, not one instruction.
            const maxChecks = limits.steps!
            turn = owner.session.spawn({ source, limits: { maxChecks, slice: 50000 } })
            return turn.state
          })
          const outcome = yield* Sandbox.driveCell({
            pending,
            limits,
            replay: evaluation.replay,
            bounded: evaluation.bounded,
            mint: evaluation.mint,
            progress: (dispatched, settled) => {
              boundary = { terminal: "timeout", dispatched, settled }
            },
            remainingMs: (flow) => pauses(flow) ? undefined : remaining(),
            handler: (call) =>
              Effect.suspend(() => {
                if (!pauses(call.flow)) return evaluation.call(call)
                paused = performance.now()
                return evaluation.call(call).pipe(Effect.ensuring(Effect.sync(() => {
                  excluded += performance.now() - paused!
                  paused = undefined
                })))
              }),
            abort: () => {
              pending.length = 0
            },
            flush: () => {},
            finished: () => {
              if (!stopped && turn.state.status === "paused") advance(() => turn.proceed())
              return stopped
            }
          })
          if (evaluation.replay) return { bindings, prints: "", ...evaluation.replay }
          if (outcome._tag === "rejected" && outcome.code === "limit_exceeded") {
            return {
              bindings,
              prints: printChannel.buffer(lines, unread),
              outcome,
              boundary: { ...boundary, terminal: "settled" as const }
            }
          }
          if (outcome._tag === "rejected") return { bindings, prints: printChannel.buffer(lines, unread), outcome }
          const reading = control(`__smithersFrame(${key},"probe")`)
          const measured = bridge.measure(reading)
          bindings = measured.names.map(({ name, type, size }) => new VariablesPanel.Binding({ name, type, size }))
          if (measured.partial) {
            refused = protocol.tooLargeToWeigh(
              measured.bytes,
              memoryBytes,
              measured.partialRoot,
              measured.partialBytes,
              "memory"
            )
          } else if (measured.bytes > memoryBytes) {
            refused = protocol.overBudget(measured.bytes, memoryBytes, measured.names)
          }
          commit = true
          return { bindings, outcome, prints: printChannel.buffer(lines, unread) }
        })
        const timer = Effect.gen(function*() {
          if (limits.pauseTotalMsFor?.length) {
            while (remaining() > 0) yield* Effect.sleep(Math.max(1, remaining()))
          } else yield* Effect.sleep(total)
          return { bindings, prints: "", boundary, outcome: protocol.timeLimitExceeded(total) }
        })
        return yield* (evaluation.replay ? run : Effect.raceFirst(run, timer)).pipe(Effect.ensuring(rollback))
      }).pipe(Effect.catchDefect((cause) => Effect.fail(failure(cause))))
    return { evaluate }
  })

/**
 * Create a sandbox with an optional precompiled image.
 * @category constructors
 * @since 1.0.0-rc.24
 */
export const makeWithModule = (module?: WebAssembly.Module): Effect.Effect<Sandbox.Sandbox, Sandbox.SandboxError> => {
  const fresh = Effect.tryPromise({
    try: () => Runtime.create({ sandbox: {}, ...(module ? { module } : {}) }),
    catch: failure
  })
  return Effect.gen(function*() {
    const runtime = yield* fresh
    // One lazily shared second image per sandbox. Concurrent opens share
    // initialization, and exhausting both images remains an allocation error.
    const overflow = yield* Effect.cached(fresh)
    const allocate = allocator(runtime, overflow)
    return Sandbox.make({ engineId: "zembed@0.6.0", capabilities, openRealm: (options) => open(allocate, options) })
  })
}

/**
 * Load a trusted WASM asset supplied by the browser host.
 * @category constructors
 * @since 1.0.0-rc.24
 */
export const makeFromAsset = (url: URL) => {
  // Vite can only discover a static asset URL. Node loads the npm image
  // through the SDK, and workerd uses its compiled-module layer instead.
  return Effect.tryPromise({
    try: async () => {
      const response = await fetch(url)
      if (!response.ok) throw new Error("Could not load zembed WASM")
      return WebAssembly.compile(await response.arrayBuffer())
    },
    catch: failure
  }).pipe(Effect.flatMap(makeWithModule))
}

/** Load the image only when a host selects the default engine.
 * @category constructors
 * @since 1.0.0-rc.24
 */
export const make = Effect.suspend(() =>
  !("location" in globalThis)
    ? makeWithModule()
    : makeFromAsset(new URL("zembed/zembed-cell.wasm", import.meta.url))
)

/**
 * Provide zembed for every realm in this scope.
 * @category layers
 * @since 1.0.0-rc.24
 */
export const layer = Layer.effect(Sandbox.Sandbox)(make)
