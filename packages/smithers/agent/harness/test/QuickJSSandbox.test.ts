/**
 * The QuickJS-WASM binding's own edges.
 *
 * The contract lives in `Sandbox.test.ts` and runs there against this binding.
 * What is pinned here is what belongs to the WebAssembly realm itself: the
 * ceilings it enforces, the shapes that cross its boundary, and its own failure
 * modes.
 */
import singlefile from "@jitl/quickjs-singlefile-browser-release-sync"
import { Cause, Deferred, Effect, Exit, Fiber, Option, Result, Schema, Scope } from "effect"
import { TestClock } from "effect/testing"
import type { QuickJSSyncVariant } from "quickjs-emscripten-core"
import { describe, expect, it } from "vitest"
import * as Cell from "../src/Cell.ts"
import { HarnessError } from "../src/HarnessError.ts"
import * as QuickJSSandbox from "../src/QuickJSSandbox.ts"
import * as QuickJSVariant from "../src/QuickJSVariant.ts"
import * as Sandbox from "../src/Sandbox.ts"

const flows: Readonly<Record<string, Cell.FlowProjection>> = {
  "fs/list": new Cell.FlowProjection({
    name: "fs/list",
    description: "List a directory.",
    capabilities: ["fs:read:**"],
    tier: "sealed",
    placement: Option.none(),
    input: Option.none()
  })
}

const succeeds: Sandbox.Handler = () => Effect.succeed(Cell.CallResult.new({ outcome: "success", value: null }))

/** A catalog wide enough for its own installation to cost something. */
const wideCatalog = (
  count: number,
  description = "List a directory."
): Readonly<Record<string, Cell.FlowProjection>> =>
  Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `fs/list${index}`,
      new Cell.FlowProjection({
        name: `fs/list${index}`,
        description,
        capabilities: ["fs:read:**"],
        tier: "sealed",
        placement: Option.none(),
        input: Option.none()
      })
    ])
  )

interface Options {
  readonly call?: Sandbox.Handler | undefined
  readonly mint?: Sandbox.Minter | undefined
  readonly limits?: Sandbox.Limits | undefined
  readonly evaluationLimits?: Sandbox.EvaluationLimits | undefined
}

/**
 * Opens a realm of this binding's own and evaluates one cell in it.
 *
 * `QuickJSSandbox.make` rather than the layer, because these cases drive the
 * binding directly: what they pin is what the realm does with a limit, not what
 * the port does with one before it arrives.
 */
const inRealm = (
  text: string,
  options: Options
): Effect.Effect<Cell.Outcome, Sandbox.SandboxError | Error> =>
  Effect.gen(function*() {
    const sandbox = yield* QuickJSSandbox.make
    const realm = yield* sandbox.openRealm!({
      flows,
      ...(options.limits === undefined ? {} : { limits: options.limits })
    })
    const frame = yield* realm.evaluate({
      cell: Cell.source(text),
      frame: 0,
      call: options.call ?? succeeds,
      ...(options.mint === undefined ? {} : { mint: options.mint }),
      limits: options.evaluationLimits
    })
    return frame.outcome
  }).pipe(Effect.scoped) as Effect.Effect<Cell.Outcome, Sandbox.SandboxError | Error>

/** Runs one cell and reports the whole `Exit`, so a defect is observable too. */
const evaluate = (
  text: string,
  options: Options = {}
): Promise<Exit.Exit<Cell.Outcome, Sandbox.SandboxError | Error>> =>
  Effect.runPromise(Effect.exit(inRealm(text, options)))

/** Runs one cell that is expected to settle with an outcome rather than fail. */
const outcomeOf = async (
  text: string,
  options: Options = {}
): Promise<Cell.Outcome> => {
  const exit = await evaluate(text, options)
  if (Exit.isFailure(exit)) throw new Error(`expected an outcome, got: ${Cause.pretty(exit.cause)}`)
  return exit.value
}

/** Runs one cell and reports the binding's own typed failure as data. */
const resultOf = (text: string, options: Options = {}) => Effect.runPromise(Effect.result(inRealm(text, options)))

describe("QuickJSSandbox limits", () => {
  it("validates evaluation overrides before any cell code runs", async () => {
    let calls = 0
    await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.make
      const realm = yield* sandbox.openRealm!({ flows })
      for (
        const limits of [
          { calls: -1 },
          { calls: 0.5 },
          { callMs: Number.NaN },
          { totalMs: Infinity },
          { timeMs: 0 },
          { steps: 0 }
        ]
      ) {
        const result = yield* Effect.result(realm.evaluate({
          cell: Cell.source(`await ctx.call("fs/list", {}); ctx.done("called")`),
          frame: 0,
          call: () =>
            Effect.sync(() => {
              calls++
              return Cell.CallResult.new({ outcome: "success", value: null })
            }),
          limits
        }))
        expect(result).toMatchObject({ _tag: "Failure", failure: { code: "unsupported" } })
      }
    }).pipe(Effect.scoped, Effect.runPromise)
    expect(calls).toBe(0)
  })

  it("applies evaluation compute and step budgets and restores realm defaults", async () => {
    let now = 0
    const outcomes = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.makeWithClock
      const realm = yield* sandbox.openRealm!({ flows, limits: { timeMs: 10_000, steps: 10_000 } })
      const evaluation = {
        cell: Cell.source(`let sum = 0; for (let i = 0; i < 1000000; i++) sum += i; ctx.done(String(sum))`),
        frame: 0,
        call: succeeds
      }
      const timed = yield* realm.evaluate({ ...evaluation, limits: { timeMs: 2 } })
      const stepped = yield* realm.evaluate({ ...evaluation, frame: 1, limits: { steps: 100 } })
      const inherited = yield* realm.evaluate({ ...evaluation, frame: 2 })
      return [timed.outcome, stepped.outcome, inherited.outcome]
    }).pipe(
      Effect.provideService(QuickJSSandbox.ComputeClock, { now: () => now++ }),
      Effect.scoped,
      Effect.runPromise
    )
    expect(outcomes).toMatchObject([
      {
        _tag: "rejected",
        code: "limit_exceeded",
        message: "This cell exceeded its wall-clock limit of 2 milliseconds"
      },
      { _tag: "rejected", code: "limit_exceeded", message: "This cell exceeded its limit of 100 interpreter steps" },
      { _tag: "settled", transition: { _tag: "complete", output: "499999500000" } }
    ])
  })

  it("uses evaluation call and total deadlines independently", async () => {
    const outcomes = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.make
      const realm = yield* sandbox.openRealm!({ flows, limits: { callMs: 10, totalMs: 10_000 } })
      const evaluation = {
        cell: Cell.source(`const reply = await ctx.call("fs/list", {}); ctx.done(reply.error.message)`),
        frame: 0,
        call: () => Effect.never
      }
      const call = yield* realm.evaluate({ ...evaluation, limits: { callMs: 0 } })
      const total = yield* realm.evaluate({ ...evaluation, frame: 1, limits: { callMs: 10_000, totalMs: 20 } })
      const inherited = yield* realm.evaluate({ ...evaluation, frame: 2, limits: { callMs: undefined } })
      return [call.outcome, total.outcome, inherited.outcome]
    }).pipe(Effect.scoped, Effect.runPromise)
    expect(outcomes).toMatchObject([
      { _tag: "settled", transition: { _tag: "complete", output: "Flow fs/list timed out after 0 seconds." } },
      {
        _tag: "rejected",
        code: "limit_exceeded",
        message: "This cell exceeded its wall-clock limit of 20 milliseconds"
      },
      { _tag: "settled", transition: { _tag: "complete", output: "Flow fs/list timed out after 0.01 seconds." } }
    ])
  })

  it("pauses only the frame backstop during a named long wait", async () => {
    const wait = (pauseTotalMsFor?: ReadonlyArray<string>) => {
      let now = 0
      return Effect.gen(function*() {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const sandbox = yield* QuickJSSandbox.makeWithClock
        const realm = yield* sandbox.openRealm!({
          flows,
          limits: { totalMs: 30, callMs: 1000, pauseTotalMsFor }
        })
        const fiber = yield* realm.evaluate({
          cell: Cell.source(`await ctx.call("fs/list", {}); ctx.done("child done")`),
          frame: 0,
          call: () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(Cell.CallResult.new({ outcome: "success", value: null }))
            )
        }).pipe(Effect.forkChild({ startImmediately: true }))
        yield* Deferred.await(entered)
        now = 80
        yield* TestClock.adjust(80)
        if (pauseTotalMsFor?.includes("fs/list")) expect(fiber.pollUnsafe()).toBeUndefined()
        yield* Deferred.succeed(release, undefined)
        return (yield* Fiber.join(fiber)).outcome
      }).pipe(
        Effect.provideService(QuickJSSandbox.ComputeClock, { now: () => now }),
        Effect.scoped,
        Effect.provide(TestClock.layer()),
        Effect.runPromise
      )
    }
    const normal = await wait()
    const unmatched = await wait(["other"])
    const paused = await wait(["fs/list"])
    expect(normal).toMatchObject({ _tag: "rejected", code: "limit_exceeded" })
    expect(unmatched).toMatchObject({ _tag: "rejected", code: "limit_exceeded" })
    expect(paused).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: "child done" } })
  })

  it("retries a rejected cached module load instead of poisoning the cache", async () => {
    let attempts = 0
    const load = QuickJSSandbox.cacheSuccessful(() => {
      attempts += 1
      return attempts === 1 ? Promise.reject(new Error("transient")) : Promise.resolve("loaded")
    })
    await expect(load()).rejects.toThrow("transient")
    await expect(load()).resolves.toBe("loaded")
    expect(attempts).toBe(2)
  })

  it("maps a rejected module load into the typed sandbox channel", async () => {
    const cause = new Error("module unavailable")
    await expect(Effect.runPromise(
      QuickJSSandbox.loadModule(() => Promise.reject(cause))
    )).rejects.toMatchObject({
      code: "runtime_failed",
      message: "QuickJS WebAssembly module could not be loaded",
      cause
    })
  })

  it("reads compute time through the injected synchronous clock", async () => {
    let now = 0
    const outcome = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.makeWithClock
      const limits = { timeMs: 2, steps: Number.MAX_SAFE_INTEGER }
      const realm = yield* sandbox.openRealm!({ flows, limits })
      const frame = yield* realm.evaluate({ cell: Cell.source(`while (true) {}`), frame: 0, call: succeeds, limits })
      return frame.outcome
    }).pipe(
      Effect.provideService(QuickJSSandbox.ComputeClock, { now: () => now++ }),
      Effect.scoped,
      Effect.runPromise
    )
    expect(outcome).toMatchObject({ _tag: "rejected", code: "limit_exceeded" })
  })

  it("runs at exactly the minimum heap and refuses the byte below it", async () => {
    const atMinimum = await outcomeOf(`ctx.done("ok")`, {
      limits: { memoryBytes: Sandbox.minimumMemoryBytes }
    })
    expect(atMinimum).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: "ok" } })

    const below = await resultOf(`ctx.done("ok")`, {
      limits: { memoryBytes: Sandbox.minimumMemoryBytes - 1 }
    })
    expect(below).toMatchObject({
      _tag: "Failure",
      failure: {
        code: "unsupported",
        message: `The memoryBytes limit must be a safe integer of at least ${Sandbox.minimumMemoryBytes} bytes`
      }
    })
  })

  it("stops an unbounded allocation at the heap ceiling while its step budget is untouched", async () => {
    // Memory before steps: the step budget is effectively infinite, so the only
    // thing that can end this cell is the heap.
    const outcome = await outcomeOf(
      `const held = []
       for (let index = 0; index < 1000000; index++) held.push({ index: index, pad: "x".repeat(64) })
       ctx.done(String(held.length))`,
      { limits: { memoryBytes: Sandbox.minimumMemoryBytes, steps: Number.MAX_SAFE_INTEGER } }
    )

    expect(outcome).toStrictEqual(new Cell.Raised({ name: "InternalError", message: "out of memory" }))
  }, 60_000)

  it("stops a cell that never returns at the step ceiling while its heap is untouched", async () => {
    // Steps before memory: the mirror of the case above. The loop allocates
    // nothing, so only the interpreter budget can stop it.
    const outcome = await outcomeOf(
      `let total = 0
       while (true) total = total + 1`,
      { limits: { steps: 100, memoryBytes: Sandbox.defaultLimits.memoryBytes, timeMs: 60_000 } }
    )

    expect(outcome).toStrictEqual(
      new Cell.Rejected({
        code: "limit_exceeded",
        message: "This cell exceeded its limit of 100 interpreter steps"
      })
    )
  })

  it("stops a cell that never returns at the compute clock when no other ceiling can", async () => {
    // A counter clock, so the ceiling is a count of interrupt polls rather
    // than however long the host takes to spin through a real second.
    let now = 0
    const outcome = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.makeWithClock
      const limits = { timeMs: 1000, steps: Number.MAX_SAFE_INTEGER, totalMs: 30_000 }
      const realm = yield* sandbox.openRealm!({ flows, limits })
      const frame = yield* realm.evaluate({
        cell: Cell.source(
          `let total = 0
           while (true) total = total + 1`
        ),
        frame: 0,
        call: succeeds,
        limits
      })
      return frame.outcome
    }).pipe(
      Effect.provideService(QuickJSSandbox.ComputeClock, { now: () => now++ }),
      Effect.scoped,
      Effect.runPromise
    )

    expect(outcome).toStrictEqual(
      new Cell.Rejected({
        code: "limit_exceeded",
        message: "This cell exceeded its wall-clock limit of 1000 milliseconds"
      })
    )
  })

  it("does not charge checkpoint suspension to the cell compute clock", async () => {
    let now = 0
    const outcome = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.makeWithClock
      const limits = { timeMs: 1_000, steps: Number.MAX_SAFE_INTEGER }
      const realm = yield* sandbox.openRealm!({ flows, limits })
      const frame = yield* realm.evaluate({
        cell: Cell.source(
          `const checkpoint = await ctx.checkpoint()
           let sum = 0
           for (let index = 0; index < 100000; index++) sum += index
           ctx.done(checkpoint.checkpoint + String(sum).slice(0, 0))`
        ),
        frame: 0,
        call: succeeds,
        mint: () =>
          Effect.sync(() => {
            now += 5_000
            return Cell.CallResult.new({
              outcome: "success",
              value: Cell.checkpoint("slow-checkpoint")
            })
          }),
        limits
      })
      return frame.outcome
    }).pipe(
      Effect.provideService(QuickJSSandbox.ComputeClock, { now: () => now }),
      Effect.scoped,
      Effect.runPromise
    )

    expect(outcome).toMatchObject({
      _tag: "settled",
      transition: { _tag: "complete", output: "slow-checkpoint" }
    })
  })

  it("charges the prelude to the step budget, so a realm too small for its own catalog never opens", async () => {
    // The catalog is installed by interpreted code, and it is installed once
    // for the run rather than once per frame. A budget this small is therefore
    // spent at the open, before any cell has been asked for — and the run is
    // told so there rather than one frame at a time.
    const result = await Effect.runPromise(
      Effect.result(
        Effect.gen(function*() {
          const sandbox = yield* QuickJSSandbox.make
          return yield* sandbox.openRealm!({ flows: wideCatalog(400), limits: { steps: 1 } })
        }).pipe(Effect.scoped)
      )
    )

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        code: "runtime_failed",
        message: "The sandbox prelude failed to install",
        cause: { name: "InternalError", message: "interrupted" }
      }
    })
  })

  it("fails the realm when the prelude itself cannot fit the heap", async () => {
    // A prelude that cannot be installed is the binding failing at its job, not
    // the cell failing at its own, so it travels in the error channel — and it
    // travels from the open, before any cell has been asked for.
    const result = await Effect.runPromise(
      Effect.result(
        Effect.gen(function*() {
          const sandbox = yield* QuickJSSandbox.make
          return yield* sandbox.openRealm!({
            flows: wideCatalog(1, "y".repeat(3 * 1024 * 1024)),
            limits: { memoryBytes: Sandbox.minimumMemoryBytes, steps: Number.MAX_SAFE_INTEGER }
          })
        }).pipe(Effect.scoped)
      )
    )

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "flows/harness/SandboxError",
        code: "runtime_failed",
        message: "The sandbox prelude failed to install",
        cause: { name: "InternalError", message: "out of memory" }
      }
    })
  })

  it("lets a cell that settles synchronously through a zero whole-evaluation ceiling", async () => {
    // `totalMs` bounds waiting, and this cell never waits: it is finished
    // before the ceiling has anything to interrupt.
    const outcome = await outcomeOf(`ctx.done("instant")`, {
      limits: { totalMs: 0 }
    })

    expect(outcome).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: "instant" } })
  })

  it("refuses zero step and time budgets before they can interrupt the prelude's scaffolding", async () => {
    for (
      const [limits, name, minimum] of [
        [{ steps: 0 }, "steps", Sandbox.minimumSteps],
        [{ timeMs: 0 }, "timeMs", Sandbox.minimumTimeMs]
      ] as const
    ) {
      const result = await resultOf(`ctx.done("unreachable")`, { limits })
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: {
          code: "unsupported",
          message: `The ${name} limit must be a safe integer of at least ${minimum}`
        }
      })
    }
  })
})

describe("QuickJSSandbox realm", () => {
  it("passes the immutable original task to Jev across frames without copying it into cell source", async () => {
    const task = "Fix file selection.\nRequirements: preserve \"quoted\" paths and Unicode λ."
    await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.make
      const realm = yield* sandbox.openRealm!({
        flows: { jev: new Cell.FlowProjection({ ...flows["fs/list"]!, name: "jev" }) },
        task
      })
      const received: Array<Schema.Json> = []
      for (
        const [frame, text] of [
          "try { ctx.task = \"paraphrase\" } catch {} ; await ctx.call(\"jev\", { state: { task: ctx.task }, questions: {} })",
          "await ctx.call(\"jev\", { state: { task: ctx.task }, questions: {} })"
        ].entries()
      ) {
        const result = yield* realm.evaluate({
          cell: Cell.source(text),
          frame,
          call: ({ input }) => {
            received.push(input)
            return succeeds({ ordinal: 0, flow: "jev", input })
          }
        })
        expect(result.outcome._tag).toBe("settled")
      }
      expect(received).toEqual(Array.from({ length: 2 }, () => ({ state: { task }, questions: {} })))
    })))
  })

  it("does not invoke an array index accessor while weighing the realm", async () => {
    const frames = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.make
      const realm = yield* sandbox.openRealm!({ flows })
      const installed = yield* realm.evaluate({
        cell: Cell.source(`globalThis.probeTouched = false
globalThis.probedArray = []
Object.defineProperty(globalThis.probedArray, "0", {
  enumerable: true,
  get: function () {
    globalThis.probeTouched = true
    throw new Error("the memory probe invoked the getter")
  }
})`),
        frame: 0,
        call: succeeds
      })
      const observed = yield* realm.evaluate({
        cell: Cell.source(`ctx.done(String(globalThis.probeTouched))`),
        frame: 1,
        call: succeeds
      })
      return { installed, observed }
    }).pipe(Effect.scoped, Effect.runPromise)

    expect(frames.installed.bindings).toContainEqual(
      expect.objectContaining({ name: "probedArray", type: "array", size: "1 items" })
    )
    expect(frames.observed.outcome).toMatchObject({
      _tag: "settled",
      transition: { _tag: "complete", output: "false" }
    })
  })

  it("evaluates the boundary's compiled program instead of parsing the cell again", async () => {
    // The controller parses once, at the boundary, and hands the realm what it
    // compiled. The text beside it here is module syntax, which `Sandbox.compile`
    // refuses — so a realm that parsed again could not have settled this frame.
    const frame = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.make
      const realm = yield* sandbox.openRealm!({ flows })
      return yield* realm.evaluate({
        cell: Cell.source("import { readFileSync } from \"node:fs\""),
        program: "ctx.done(\"the boundary's program\")",
        frame: 0,
        call: succeeds
      })
    })))

    expect(frame.outcome).toMatchObject({
      _tag: "settled",
      transition: { _tag: "complete", output: "the boundary's program" }
    })
  })

  it("projects a thrown non-object into a stable raised outcome", async () => {
    expect(await outcomeOf(`throw "plain"`)).toStrictEqual(new Cell.Raised({ name: "Error", message: "plain" }))
    expect(await outcomeOf(`throw 42`)).toStrictEqual(new Cell.Raised({ name: "Error", message: "42" }))
    expect(await outcomeOf(`throw null`)).toStrictEqual(new Cell.Raised({ name: "Error", message: "null" }))
  })

  it("projects a thrown object by its name and message, and defaults each one separately", async () => {
    expect(await outcomeOf(`throw { name: "Custom", message: "detail" }`)).toStrictEqual(
      new Cell.Raised({ name: "Custom", message: "detail" })
    )
    // A structure is rendered as the structure it is. `[object Object]` is the
    // defect PROGRAM change 1 names verbatim and it is not reachable from here.
    expect(await outcomeOf(`throw { name: "Custom", message: 7 }`)).toStrictEqual(
      new Cell.Raised({ name: "Custom", message: `{"message":7,"name":"Custom"}` })
    )
    expect(await outcomeOf(`throw { code: 7 }`)).toStrictEqual(
      new Cell.Raised({ name: "Error", message: `{"code":7}` })
    )
  })

  it("reads what a cell threw only as primitive strings, and runs its accessors only inside the frame's budget", async () => {
    const limits = { steps: 5_000, memoryBytes: Sandbox.defaultLimits.memoryBytes, timeMs: 60_000 }
    const exhausted = new Cell.Rejected({
      code: "limit_exceeded",
      message: "This cell exceeded its limit of 5000 interpreter steps"
    })
    const started = Date.now()
    // A getter and a `toJSON` that never return run in the realm, and the frame's budget stops each. The realm
    // has no `Proxy`, so an accessor is the only trap a cell can put behind a property.
    expect(await outcomeOf(`throw { get message() { for (;;) {} } }`, { limits })).toStrictEqual(exhausted)
    expect(await outcomeOf(`throw typeof Proxy`, { limits })).toStrictEqual(
      new Cell.Raised({ name: "Error", message: "undefined" })
    )
    expect(await outcomeOf(`throw { toJSON() { for (;;) {} } }`, { limits })).toStrictEqual(exhausted)
    // A boxed string is not a string: it is described as data, never read as the message.
    expect(await outcomeOf(`throw { name: new String("Boxed"), message: new String("x") }`, { limits })).toStrictEqual(
      new Cell.Raised({ name: "Error", message: `{"message":"x","name":"Boxed"}` })
    )
    // Coercion traps never run: the host asks for no string the realm did not already hold.
    expect(
      await outcomeOf(
        `throw { toString() { for (;;) {} }, valueOf() { for (;;) {} }, [Symbol.toPrimitive]() { for (;;) {} } }`,
        {
          limits
        }
      )
    ).toStrictEqual(new Cell.Raised({ name: "Error", message: "{}" }))
    // A value JSON cannot carry is named as one, and a throwing accessor is only an absent message.
    expect(await outcomeOf(`const loop = {}; loop.self = loop; throw loop`, { limits })).toStrictEqual(
      new Cell.Raised({ name: "Error", message: "The cell threw a value that has no bounded JSON form" })
    )
    expect(await outcomeOf(`throw { get message() { throw new Error("trap") }, code: 7 }`, { limits })).toStrictEqual(
      new Cell.Raised({ name: "Error", message: "The cell threw a value that has no bounded JSON form" })
    )
    expect(await outcomeOf(`throw undefined`, { limits })).toStrictEqual(
      new Cell.Raised({ name: "Error", message: "The cell threw a value that has no bounded JSON form" })
    )
    expect(Date.now() - started).toBeLessThan(20_000)
  })

  it("names a park reason the contract does not declare, rather than throwing at the cell", async () => {
    // `ctx.park` is checked on the host, not inside the realm: a reason the
    // contract does not declare is a transition the next frame is asked to fix,
    // not a throw that reads like a bug in the cell's own logic.
    const contract = await outcomeOf(`ctx.park("waiting-forever", "held")`) as Cell.Rejected
    expect(contract.code).toBe("invalid_transition")
    expect(contract.message).toContain("waiting-input")
  })

  it("refuses a cell whose parentheses do not balance, before the realm sees it", async () => {
    // A cell is evaluated as a global script, so unbalanced parentheses are a
    // syntax error the boundary parse reads before the realm is asked — neither
    // shape reaches the realm at all, and neither can spend the step budget
    // getting there.
    for (
      const escape of [
        `})(), (function () { throw "primitive" })(), (async () => {`,
        `})(), (function () { let t = 0; while (true) t = t + 1 })(), (async () => {`
      ]
    ) {
      const outcome = await outcomeOf(escape, { limits: { steps: 20 } })
      expect(outcome, escape).toMatchObject({ _tag: "rejected", code: "compile_failed" })
      expect((outcome as Cell.Rejected).message).toContain("line 1")
    }
  })
})

describe("QuickJSSandbox calls", () => {
  it("refuses every input shape JSON cannot carry, without opening a boundary", async () => {
    const observed: Array<Sandbox.Invocation> = []
    const call: Sandbox.Handler = (invocation) => {
      observed.push(invocation)
      return Effect.succeed(Cell.CallResult.new({ outcome: "success", value: null }))
    }

    for (
      const expression of [
        `new (class Point { constructor() { this.x = 1 } })()`,
        `(function () { const a = {}; a.self = a; return a })()`,
        `{ go: function () {} }`,
        `{ n: NaN }`,
        `{ u: undefined }`,
        `[Symbol("x")]`
      ]
    ) {
      const outcome = await outcomeOf(
        `try {
           await ctx.call("fs/list", ${expression})
         } catch (error) {
           ctx.done(error.name + ": " + error.message)
         }
         ctx.done("accepted")`,
        { call }
      )
      expect(outcome, expression).toMatchObject({
        _tag: "settled",
        transition: { _tag: "complete", output: "TypeError: ctx.call input must be JSON-serializable" }
      })
    }

    expect(observed).toEqual([])
  })

  it("accepts a null-prototype object as ordinary JSON input", async () => {
    const observed: Array<Sandbox.Invocation> = []
    const outcome = await outcomeOf(
      `const bare = Object.create(null)
       bare.path = "."
       await ctx.call("fs/list", bare)
       ctx.done("accepted")`,
      {
        call: (invocation) => {
          observed.push(invocation)
          return Effect.succeed(Cell.CallResult.new({ outcome: "success", value: null }))
        }
      }
    )

    expect(observed.map((invocation) => invocation.input)).toEqual([{ path: "." }])
    expect(outcome).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: "accepted" } })
  })

  it("sends an omitted or undefined call input to the host as null", async () => {
    const observed: Array<Sandbox.Invocation> = []
    const outcome = await outcomeOf(
      `await ctx.call("fs/list")
       await ctx.call("fs/list", undefined)
       ctx.done("sent")`,
      {
        call: (invocation) => {
          observed.push(invocation)
          return Effect.succeed(Cell.CallResult.new({ outcome: "success", value: null }))
        }
      }
    )

    expect(observed.map((invocation) => invocation.input)).toEqual([null, null])
    expect(outcome).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: "sent" } })
  })

  it("refuses source the boundary parse accepts and the realm does not", async () => {
    // The parser accepts explicit resource management, but this QuickJS
    // release does not. The realm must retain its own compile refusal.
    const outcome = await outcomeOf(`function f() { using resource = null; }\nf()`)

    expect(outcome).toMatchObject({ _tag: "rejected", code: "compile_failed" })
    expect((outcome as Cell.Rejected).message).toContain("The cell did not compile:")
  })

  it("names a failure the host reported without a message", async () => {
    const outcome = await outcomeOf(
      `const result = await ctx.call("fs/list", {})
       ctx.done(result.error.code + "|" + result.error.message)`,
      { call: () => Effect.succeed(Cell.CallResult.new({ outcome: "failure", value: { why: "denied" } })) }
    )

    expect(outcome).toMatchObject({
      _tag: "settled",
      transition: { _tag: "complete", output: `flow_failed|The flow call failed` }
    })
  })

  it("runs the first call a cell issues only after an unrelated await has resumed it", async () => {
    // The frame starts with nothing queued and nothing settled: the driver has
    // to run the realm's job queue before it can decide the cell is stuck.
    const observed: Array<Sandbox.Invocation> = []
    const outcome = await outcomeOf(
      `await null
       const listed = await ctx.call("fs/list", { path: "." })
       ctx.done(String(listed.entries.length))`,
      {
        call: (invocation) => {
          observed.push(invocation)
          return Effect.succeed(
            Cell.CallResult.new({ outcome: "success", value: { entries: ["a", "b"], exitCode: 0 } })
          )
        }
      }
    )

    expect(observed).toHaveLength(1)
    expect(outcome).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: "2" } })
  })
})

describe("QuickJSSandbox settlement", () => {
  // Astra W2-A H1. The host used to settle a call by resolving the realm's
  // promise with an object it had built, and promise resolution reads `then`
  // off any object it is handed: an accessor on `Object.prototype` ran in the
  // host's own call. A reply now crosses as JSON text and is decoded by the
  // realm's own parser inside the cell's continuation.
  const traps = `globalThis.trapped = []
    for (const key of ["then", "ok", "value", "aborted", "failure"]) {
      Object.defineProperty(Object.prototype, key, {
        __proto__: null,
        configurable: true,
        get() { trapped.push(key); return undefined },
        set() { trapped.push("set:" + key) }
      })
    }`

  it("settles a call without reading then or any reply member through Object.prototype", async () => {
    const outcome = await outcomeOf(
      `${traps}
       const answer = await ctx.call("fs/list", {})
       ctx.done(answer + "|" + trapped.join(","))`,
      { call: () => Effect.succeed(Cell.CallResult.new({ outcome: "success", value: "listing" })) }
    )
    expect(outcome).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: "listing|" } })
  })

  it("reads a failure reply's members as own data, and its then only inside the cell's continuation", async () => {
    const outcome = await outcomeOf(
      `${traps}
       const result = await ctx.call("fs/list", {})
       ctx.done(result.ok + "|" + result.error.code + "|" + trapped.join(","))`,
      { call: () => Effect.succeed(Cell.CallResult.new({ outcome: "failure", value: { why: "denied" } })) }
    )
    // The one `then` is the realm resolving the cell's own promise with the
    // failure object, in a job the frame's budget covers.
    expect(outcome).toMatchObject({
      _tag: "settled",
      transition: { _tag: "complete", output: "false|flow_failed|then" }
    })
  })

  it("never runs a then trap that does not return while the host settles, and bounds one the cell's own job reaches", async () => {
    const limits = { steps: 5_000, memoryBytes: Sandbox.defaultLimits.memoryBytes, timeMs: 60_000 }
    // Loops only for a reply envelope or a failure, the two objects that carry
    // their own `ok`; the cell's own completion value is left alone.
    const trap = `const owns = Function.prototype.call.bind(Object.prototype.hasOwnProperty)
      Object.defineProperty(Object.prototype, "then", {
        __proto__: null,
        get() { if (owns(this, "ok")) for (;;) {} return undefined }
      })`
    const started = Date.now()
    // The envelope never meets promise resolution, in the host or in the realm.
    expect(
      await outcomeOf(`${trap}\nctx.done(await ctx.call("fs/list", {}))`, {
        limits,
        call: () => Effect.succeed(Cell.CallResult.new({ outcome: "success", value: "listing" }))
      })
    ).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: "listing" } })
    // A failure is resolved by the realm's continuation, so the trap runs
    // there and the frame's step budget ends it.
    expect(
      await outcomeOf(`${trap}\nctx.done(String(await ctx.call("fs/list", {})))`, {
        limits,
        call: () => Effect.succeed(Cell.CallResult.new({ outcome: "failure", value: { why: "denied" } }))
      })
    ).toStrictEqual(
      new Cell.Rejected({ code: "limit_exceeded", message: "This cell exceeded its limit of 5000 interpreter steps" })
    )
    expect(Date.now() - started).toBeLessThan(20_000)
  })

  it("survives a job that grows the WebAssembly memory, from a cell or from a large reply", async () => {
    // quickjs-emscripten-core 0.32 read a job's context through a view the
    // growth detached, and disposal then aborted the module for every realm.
    expect(
      await outcomeOf(
        `await null
         globalThis.held = "x".repeat(40 * 1024 * 1024) + "🗼"
         ctx.done(String(held.length))`
      )
    ).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: String(40 * 1024 * 1024 + 2) } })
    expect(
      await outcomeOf(`const text = await ctx.call("fs/list", {}); ctx.done(String(text.length))`, {
        call: () =>
          Effect.succeed(Cell.CallResult.new({ outcome: "success", value: `${"y".repeat(12 * 1024 * 1024)}🗼` }))
      })
    ).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: String(12 * 1024 * 1024 + 2) } })
    expect(await outcomeOf(`ctx.done("still usable")`)).toMatchObject({
      _tag: "settled",
      transition: { _tag: "complete", output: "still usable" }
    })
  }, 60_000)

  it(
    "settles every reply size around the heap ceiling as a value or a heap refusal, and the module survives",
    async () => {
      for (const count of [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 8_000, 12_000]) {
        const exit = await evaluate(`const listed = await ctx.call("fs/list", {}); ctx.done(String(listed.length))`, {
          limits: { memoryBytes: Sandbox.minimumMemoryBytes, steps: Number.MAX_SAFE_INTEGER },
          call: () =>
            Effect.succeed(
              Cell.CallResult.new({
                outcome: "success",
                value: Array.from({ length: count }, (_, index) => ({ index }))
              })
            )
        })
        expect(Exit.isSuccess(exit)).toBe(true)
        if (Exit.isSuccess(exit)) {
          expect(
            exit.value._tag === "settled" || (exit.value._tag === "rejected" && exit.value.reason === "heap")
          ).toBe(true)
        }
      }
      expect(await outcomeOf(`ctx.done("still usable")`)).toMatchObject({ _tag: "settled" })
    },
    60_000
  )
})

describe("QuickJSSandbox boundary sizes", () => {
  // Astra W2-A M1. Every string is measured inside QuickJS before any of it is
  // copied into host memory.
  it("refuses an oversized call input in the realm, before the host copies or dispatches it", async () => {
    let calls = 0
    const outcome = await outcomeOf(
      `let refused = ""
       try { await ctx.call("fs/list", { blob: "x".repeat(16 * 1024 * 1024) }) } catch (error) { refused = error.name }
       let named = ""
       try { await ctx.call("f".repeat(1025), {}) } catch (error) { named = error.name }
       ctx.done(refused + "|" + named)`,
      {
        call: () =>
          Effect.sync(() => {
            calls++
            return Cell.CallResult.new({ outcome: "success", value: null })
          })
      }
    )
    expect(outcome).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: "TypeError|TypeError" } })
    expect(calls).toBe(0)
  }, 60_000)

  it("names an oversized thrown string and drops an oversized message, copying neither", async () => {
    expect(await outcomeOf(`throw "x".repeat(64 * 1024 + 1)`)).toStrictEqual(
      new Cell.Raised({ name: "Error", message: "The cell threw a string longer than 65536 UTF-16 code units" })
    )
    expect(await outcomeOf(`throw "x".repeat(64 * 1024)`)).toStrictEqual(
      new Cell.Raised({ name: "Error", message: "x".repeat(64 * 1024) })
    )
    const raised = await outcomeOf(`throw new RangeError("x".repeat(64 * 1024 + 1))`)
    expect(raised).toMatchObject({ _tag: "raised", name: "RangeError" })
    expect((raised as Cell.Raised).message.length).toBeLessThan(1024)
  })

  it("keeps admission closed when the panel reading is too large to copy out", async () => {
    const frames = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.make
      const realm = yield* sandbox.openRealm!({ flows })
      const first = yield* realm.evaluate({
        cell: Cell.source(`globalThis["n".repeat(5 * 1024 * 1024)] = 1`),
        frame: 0,
        call: succeeds
      })
      const second = yield* realm.evaluate({ cell: Cell.source(`ctx.done("ran")`), frame: 1, call: succeeds })
      return { first: first.outcome, second: second.outcome }
    }).pipe(Effect.scoped, Effect.runPromise)
    expect(frames.first._tag).toBe("settled")
    expect(frames.second).toMatchObject({
      _tag: "rejected",
      code: "limit_exceeded",
      message: expect.stringContaining("too large to measure")
    })
  }, 60_000)
})

describe("QuickJSSandbox interruption", () => {
  it.each(["interruption", "permission failure"] as const)(
    "closes cleanly after %s with nested async finally calls",
    async (reason) => {
      let calls = 0
      const failure = new HarnessError({ code: "engine_failed", message: "permission park" })
      const exit = await evaluate(
        `try { await ctx.call("fs/list", {}) } finally {
           try { await ctx.call("fs/list", {}) } finally {
             try { await ctx.call("fs/list", {}) } finally {
               await ctx.call("fs/list", {})
             }
           }
         }`,
        {
          call: () => {
            calls += 1
            return reason === "interruption" ? Effect.interrupt : Effect.fail(failure)
          }
        }
      )
      // evaluate includes scope closure, so leaked handles appear as defects
      // in this Exit rather than escaping a later, unobserved finalizer.
      const after = await outcomeOf(`ctx.done("after")`)
      expect(calls).toBe(1)
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        if (reason === "interruption") expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        else expect(exit.cause.reasons).toEqual([expect.objectContaining({ _tag: "Fail", error: failure })])
      }
      expect(after).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: "after" } })
    },
    60_000
  )

  it("bounds teardown jobs even when cleanup keeps scheduling microtasks", async () => {
    const exit = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.makeWithClock
      const realm = yield* sandbox.openRealm!({ flows, limits: { steps: Number.MAX_SAFE_INTEGER } })
      return yield* realm.evaluate({
        cell: Cell.source(`try { await ctx.call("fs/list", {}) } finally {
          while (true) { await null }
        }`),
        frame: 0,
        call: () => Effect.interrupt
      })
    }).pipe(
      // Neither wall-clock nor step exhaustion can rescue an unbounded drain.
      Effect.provideService(QuickJSSandbox.ComputeClock, { now: () => 0 }),
      Effect.scoped,
      Effect.exit,
      Effect.runPromise
    )
    expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
    expect(await outcomeOf(`ctx.done("after")`)).toMatchObject({
      _tag: "settled",
      transition: { _tag: "complete", output: "after" }
    })
  }, 60_000)

  it("tears the realm down when a frame is interrupted mid-call, and a fresh realm still runs", async () => {
    const result = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.make
      const entered = yield* Deferred.make<void>()
      const scope = yield* Effect.scope
      const realm = yield* sandbox.openRealm!({ flows }).pipe(Effect.provideService(Scope.Scope, scope))
      const frame = yield* realm.evaluate({
        cell: Cell.source(`await ctx.call("fs/list", {})\nctx.done("unreachable")`),
        frame: 0,
        call: () => Deferred.succeed(entered, void 0).pipe(Effect.andThen(Effect.never))
      }).pipe(Effect.forkChild({ startImmediately: true }))

      // Interrupt only once the frame is genuinely suspended in a host call.
      yield* Deferred.await(entered)
      yield* Fiber.interrupt(frame)
      const exit = yield* Fiber.await(frame)

      // A realm opened after it proves the shared WebAssembly module was not
      // left in a broken state.
      const next = yield* sandbox.openRealm!({ flows })
      const after = yield* next.evaluate({
        cell: Cell.source(`ctx.done("after")`),
        frame: 0,
        call: succeeds
      })
      return { after: after.outcome, exit }
    }).pipe(Effect.scoped, Effect.runPromise)

    expect(Exit.isFailure(result.exit) && Cause.hasInterruptsOnly(result.exit.cause)).toBe(true)
    expect(result.after).toMatchObject({ _tag: "settled", transition: { _tag: "complete", output: "after" } })
  }, 60_000)
})

describe("QuickJSSandbox memory pressure", () => {
  it.each([
    ["Map values", "new Map()", "held.set(index, chunk)"],
    ["Map keys", "new Map()", "held.set(chunk, index)"],
    ["Set values", "new Set()", "held.add(chunk)"],
    ["nested Map values", "new Map()", "held.set(index, new Map([[index, { payload: chunk }]]))"]
  ])("refuses strings accumulated in %s across frames", async (_, collection, retain) => {
    const frames = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.make
      const realm = yield* sandbox.openRealm!({
        flows,
        limits: { memoryBytes: 4 * 1024 * 1024, steps: Number.MAX_SAFE_INTEGER }
      })
      const frames: Array<Sandbox.RealmFrame> = []
      for (
        const [frame, source] of [
          `var held = ${collection}
         { let index = 0; let chunk = "a".repeat(1200 * 1024); ${retain} }`,
          `{ let index = 1; let chunk = "b".repeat(1200 * 1024); ${retain} }`,
          `console.log("must be refused")`,
          `held.clear(); console.log("freed")`,
          `console.log("recovered")`
        ].entries()
      ) {
        frames.push(yield* realm.evaluate({ cell: Cell.source(source), frame, call: succeeds }))
      }
      return frames
    }).pipe(Effect.scoped, Effect.runPromise)

    expect(frames[0]!.outcome._tag).toBe("settled")
    expect(frames[1]!.outcome._tag).toBe("settled")
    // The supplemental estimate is enforced at the next frame's admission,
    // unlike a native allocation failure, which raises inside the cell.
    expect(frames[2]!.outcome).toMatchObject({
      _tag: "rejected",
      code: "limit_exceeded",
      message: expect.stringContaining("held (")
    })
    expect(frames[2]!.prints).toBe("")
    for (const frame of frames.slice(3)) {
      expect(frame.outcome).toMatchObject({ _tag: "rejected", code: "limit_exceeded" })
      expect(frame.prints).toBe("")
    }
  })

  it("uses captured collection intrinsics without invoking cell accessors", async () => {
    const frames = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.make
      const realm = yield* sandbox.openRealm!({
        flows,
        limits: { memoryBytes: 4 * 1024 * 1024, steps: Number.MAX_SAFE_INTEGER }
      })
      const frames: Array<Sandbox.RealmFrame> = []
      for (
        const [frame, source] of [
          `var touched = false
         var held = new Map([[0, new Set(["a".repeat(600 * 1024)])]])`,
          `held.set(1, new Set(["b".repeat(600 * 1024)]))
         { let trap = function () { touched = true; throw new Error("probe ran cell code") }
           Object.getPrototypeOf(held.entries()).next = trap
           Object.getPrototypeOf(new Set().values()).next = trap
           Map.prototype.entries = trap
           Set.prototype.values = trap
           Object.setPrototypeOf(held, null)
           Object.defineProperty(held, "size", { enumerable: true, get: trap })
           Object.defineProperty(held, Symbol.iterator, { get: trap })
           globalThis.Map = null
           globalThis.Set = null }`,
          `console.log(String(touched))`,
          `held = null; console.log(String(touched))`
        ].entries()
      ) {
        frames.push(yield* realm.evaluate({ cell: Cell.source(source), frame, call: succeeds }))
      }
      return frames
    }).pipe(Effect.scoped, Effect.runPromise)

    expect(frames[0]!.outcome._tag).toBe("settled")
    expect(frames[1]!.outcome._tag).toBe("settled")
    expect(frames[2]!.outcome._tag).toBe("settled")
    expect(frames[2]!.prints).toBe("false")
    expect(frames[3]!.outcome._tag).toBe("settled")
    expect(frames[3]!.prints).toBe("false")
  })

  it.each([
    ["Map node budget", `var held = new Map(); for (var i = 0; i < 100001; i++) held.set(i, null)`],
    ["Set node budget", `var held = new Set(); for (var i = 0; i < 200001; i++) held.add(i)`],
    [
      "collection depth",
      `var held = new Map();
      { let cursor = held; for (let i = 0; i < 40; i++) {
        let next = new Map(); cursor.set(i, new Set([next])); cursor = next
      } }`
    ]
  ])("refuses an incomplete traversal at the %s", async (_, source) => {
    const frames = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.make
      const realm = yield* sandbox.openRealm!({
        flows,
        limits: { steps: Number.MAX_SAFE_INTEGER, timeMs: 60_000 }
      })
      const installed = yield* realm.evaluate({ cell: Cell.source(source), frame: 0, call: succeeds })
      const refused = yield* realm.evaluate({ cell: Cell.source(`console.log("refused")`), frame: 1, call: succeeds })
      return { installed, refused }
    }).pipe(Effect.scoped, Effect.runPromise)

    expect(frames.installed.outcome._tag).toBe("settled")
    expect(frames.refused.outcome).toMatchObject({
      _tag: "rejected",
      code: "limit_exceeded",
      message: expect.stringContaining("too large to measure")
    })
    expect(frames.refused.prints).toBe("")
  }, 60_000)

  it("cuts Map and Set cycles and still charges their own properties", async () => {
    const frames = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.make
      const realm = yield* sandbox.openRealm!({
        flows,
        limits: { memoryBytes: 4 * 1024 * 1024, steps: Number.MAX_SAFE_INTEGER }
      })
      const frames: Array<Sandbox.RealmFrame> = []
      for (
        const [frame, source] of [
          `var held = new Map(); held.set(held, new Set([held]))`,
          `held.payload = ["a".repeat(1200 * 1024), "b".repeat(1200 * 1024)]`,
          `console.log("must be refused")`
        ].entries()
      ) {
        frames.push(yield* realm.evaluate({ cell: Cell.source(source), frame, call: succeeds }))
      }
      return frames
    }).pipe(Effect.scoped, Effect.runPromise)

    expect(frames[0]!.outcome._tag).toBe("settled")
    expect(frames[1]!.outcome._tag).toBe("settled")
    expect(frames[2]!.outcome).toMatchObject({
      _tag: "rejected",
      code: "limit_exceeded",
      message: expect.stringContaining("held (")
    })
  })

  it("rejects excessive JSON nesting without leaking partial handles", async () => {
    let value: Schema.Json = null
    for (let depth = 0; depth < 10_000; depth++) value = { child: value }
    // The host may hand the bridge any JSON tree, independent of a schema
    // constructor's own recursion limit.
    const result = Object.assign(Cell.CallResult.new({ outcome: "success", value: null }), { value })
    const outcome = await outcomeOf("const listed = await ctx.call(\"fs/list\", {}); ctx.done(\"received\")", {
      call: () => Effect.succeed(result)
    })
    expect(outcome).toMatchObject({ _tag: "rejected", code: "limit_exceeded", reason: "heap" })
    expect(await outcomeOf("ctx.done(\"still usable\")")).toMatchObject({
      _tag: "settled",
      transition: { _tag: "complete", output: "still usable" }
    })
  }, 60_000)

  it("accounts for array storage when the JSON bytes fit the remaining heap", async () => {
    const exit = await evaluate("const listed = await ctx.call(\"fs/list\", {}); ctx.done(String(listed.length))", {
      limits: { memoryBytes: Sandbox.minimumMemoryBytes, steps: Number.MAX_SAFE_INTEGER },
      call: () => Effect.succeed(Cell.CallResult.new({ outcome: "success", value: Array(200_000).fill(0) }))
    })
    expect(exit).toMatchObject({
      _tag: "Success",
      value: { _tag: "rejected", code: "limit_exceeded", reason: "heap" }
    })
  }, 60_000)

  it("rejects a result larger than the remaining heap without aborting the frame", async () => {
    const exit = await evaluate(
      `const listed = await ctx.call("fs/list", {})
       ctx.done(String(listed.blob.length))`,
      {
        limits: { memoryBytes: Sandbox.minimumMemoryBytes, steps: Number.MAX_SAFE_INTEGER },
        call: () =>
          Effect.succeed(
            Cell.CallResult.new({ outcome: "success", value: { blob: "z".repeat(3 * 1024 * 1024) } })
          )
      }
    )

    expect(exit).toMatchObject({
      _tag: "Success",
      value: { _tag: "rejected", code: "limit_exceeded", reason: "heap" }
    })
  }, 60_000)
})

describe("QuickJSSandbox module quarantine", () => {
  it("caps abandoned runtimes across frames, realms and sandbox instances", async () => {
    const base = singlefile as unknown as QuickJSSyncVariant
    let allocated = 0
    let overflows = 0
    // Inject a faulty Variant service; allocation and all other evaluation
    // still run through the real WASM runtime.
    const faulty: QuickJSSyncVariant = {
      ...base,
      importFFI: async () => {
        const FFI = await base.importFFI()
        return class extends FFI {
          constructor(...args: ConstructorParameters<typeof FFI>) {
            super(...args)
            const allocate = this.QTS_NewRuntime
            const evaluate = this.QTS_Eval
            this.QTS_NewRuntime = () => {
              allocated++
              return allocate()
            }
            this.QTS_Eval = (...args) => {
              if (args[3] === "cell-0.js") {
                overflows++
                throw new RangeError("injected host stack overflow")
              }
              return evaluate(...args)
            }
          }
        }
      }
    }
    const variant = QuickJSVariant.layerVariant(faulty)
    const result = await Effect.gen(function*() {
      const sandbox = yield* QuickJSSandbox.makeWithVariant
      const realm = yield* sandbox.openRealm!({ flows })
      const first = yield* realm.evaluate({ cell: Cell.source("ctx.done(1)"), frame: 0, call: succeeds })
      const second = yield* Effect.exit(
        realm.evaluate({ cell: Cell.source("ctx.done(2)"), frame: 1, call: succeeds })
      )
      const reopened = yield* Effect.exit(sandbox.openRealm!({ flows }))
      const another = yield* QuickJSSandbox.makeWithVariant
      const shared = yield* Effect.exit(another.openRealm!({ flows }))
      return { first, second, reopened, shared }
    }).pipe(Effect.scoped, Effect.provide(variant), Effect.provide(QuickJSSandbox.layerClockLive), Effect.runPromise)
    expect(result.first.outcome).toMatchObject({ _tag: "rejected", reason: "stack" })
    for (
      const exit of [result.second, result.reopened, result.shared] as ReadonlyArray<Exit.Exit<unknown, unknown>>
    ) {
      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(exit.cause.reasons).toEqual([
          expect.objectContaining({ _tag: "Fail", error: expect.objectContaining({ code: "runtime_failed" }) })
        ])
      }
    }
    expect(allocated).toBe(1)
    expect(overflows).toBe(1)
  })
})

it.each([
  ["const first = 1", "(() => { globalThis.answer = 2 })()"],
  ["const first = 1", "[2].forEach(n => { globalThis.answer = n })"],
  ["const first = 1 // trailing comment", "(() => { globalThis.answer = 2 })()"],
  ["const first = 1", "`value`; globalThis.answer = 2"]
])("separates cell block expressions: %s / %s", async (first, second) => {
  const fence = (body: string) => "```cell\n" + body + "\n```"
  const extracted = Result.getOrThrow(Cell.extract([fence(first), fence(second), fence("ctx.done(answer)")].join("\n")))
  expect(await outcomeOf(extracted.source.text)).toMatchObject({
    _tag: "settled",
    transition: { _tag: "complete", output: "2" }
  })
})

it("reports one heap refusal when the VM cannot queue either settlement", async () => {
  // Fail only the reactions after the host starts answering. Calling undefined
  // yields a real QuickJS exception handle and exercises its disposal.
  const base = singlefile as unknown as QuickJSSyncVariant
  let remaining = 0
  const variant = QuickJSVariant.layerVariant({
    ...base,
    importFFI: async () => {
      const FFI = await base.importFFI()
      return class extends FFI {
        constructor(...args: ConstructorParameters<typeof FFI>) {
          super(...args)
          const invoke = this.QTS_Call
          this.QTS_Call = (ctx, fn, receiver, count, args) => {
            if (remaining > 0 && count === 1) {
              remaining--
              return invoke(ctx, receiver, receiver, count, args)
            }
            return invoke(ctx, fn, receiver, count, args)
          }
        }
      }
    }
  })
  const frame = await Effect.gen(function*() {
    const sandbox = yield* QuickJSSandbox.makeWithVariant
    const realm = yield* sandbox.openRealm!({ flows })
    return yield* realm.evaluate({
      frame: 0,
      cell: Cell.source("await Promise.all([ctx.call(\"fs/list\", {}),ctx.call(\"fs/list\", {})])"),
      call: (request) => {
        if (request.ordinal === 0) remaining = 2
        return succeeds(request)
      }
    })
  }).pipe(Effect.scoped, Effect.provide(variant), Effect.provide(QuickJSSandbox.layerClockLive), Effect.runPromise)
  expect(remaining).toBe(0)
  expect(frame.outcome).toMatchObject({ _tag: "rejected", code: "limit_exceeded", reason: "heap" })
})
