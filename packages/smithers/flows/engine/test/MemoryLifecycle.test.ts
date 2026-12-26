import { describe, expect } from "@effect/vitest"
import { Action, DurableDeferred, Flow, FlowRuntime } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Cause, Deferred, Effect, Exit, Logger, Option, Schema, Scope } from "effect"
import { FlowEngine } from "../src/index.ts"
import { effect, pollUntil } from "./Harness.ts"

const declare = (tag: string) =>
  Flow.make(`memory-lifecycle/${tag}`, { payload: {}, success: Schema.Number, body: () => Node.succeed(0) })

const wait = (flow: ReturnType<typeof declare>, id: string, tag: "Suspended" | "Complete") =>
  Effect.gen(function*() {
    const result = yield* pollUntil(flow.poll(id), (result) => result._tag === tag, { turns: 300 })
    expect(Option.isSome(result) && result.value._tag).toBe(tag)
    return Option.isSome(result) && result.value._tag === "Complete" ? result.value.exit : undefined
  })

const acquire = (events: Array<string>) =>
  Effect.gen(function*() {
    events.push("acquire")
    yield* Flow.withRollback(Effect.void, () => Effect.sync(() => void events.push("rollback")))
    yield* Flow.addFinalizer((exit) =>
      Effect.sync(() => void events.push(Exit.isSuccess(exit) ? "release" : "cancel")))
  })

describe("memory round scopes", () => {
  effect("a failed parked finalizer warns once and does not replace the next round's result", () => {
    const warnings: Array<unknown> = []
    const logger = Logger.make((entry) => {
      if (entry.logLevel === "Warn") warnings.push(entry.message)
    })
    let releases = 0
    return Effect.gen(function*() {
      yield* Effect.scoped(Effect.gen(function*() {
        const engine = yield* FlowRuntime.FlowRuntime
        const flow = declare("cleanup")
        yield* engine.register(flow, () =>
          Effect.gen(function*() {
            if (releases > 0) return 42
            yield* Flow.addFinalizer(() => Effect.suspend(() => {
              releases++
              return Effect.die("cleanup failed")
            }))
            return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
          }))
        yield* flow.execute({}, { executionId: "cleanup", discard: true })
        yield* wait(flow, "cleanup", "Suspended")
        expect(releases).toBe(0)
        yield* flow.resume("cleanup")
        expect(yield* wait(flow, "cleanup", "Complete")).toEqual(Exit.succeed(42))
      })).pipe(Effect.provide(FlowEngine.layerMemory), Effect.provideService(Logger.CurrentLoggers, new Set([logger])))
      expect(releases).toBe(1)
      expect(warnings).toEqual([["A parked flow finalizer failed during release"]])
    })
  })

  for (const mode of ["running", "parked", "failed"] as const) {
    effect(`cancellation settles a registered ${mode} round and rolls back once`, () =>
      Effect.scoped(Effect.gen(function*() {
        const engine = yield* FlowRuntime.FlowRuntime
        const flow = declare(mode).annotate(Flow.SuspendOnFailure, mode !== "parked")
        const entered = yield* Deferred.make<void>()
        const events: Array<string> = []
        yield* engine.register(flow, () =>
          Effect.gen(function*() {
            yield* acquire(events)
            yield* Deferred.succeed(entered, undefined)
            if (mode === "running") return yield* Effect.never
            if (mode === "failed") return yield* Effect.die("park me")
            return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
          }))
        yield* flow.execute({}, { executionId: mode, discard: true })
        yield* Deferred.await(entered)
        if (mode !== "running") yield* wait(flow, mode, "Suspended")
        expect(events).toEqual(["acquire"])
        yield* engine.interrupt(flow, mode)
        const exit = yield* wait(flow, mode, "Complete")
        expect(exit && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        yield* engine.interrupt(flow, mode)
        yield* flow.resume(mode)
        expect(events).toEqual(["acquire", "cancel", "rollback"])
      })).pipe(Effect.provide(FlowEngine.layerMemory)))
  }

  effect("a parked action releases its own flow scope on cancellation", () =>
    Effect.scoped(Effect.gen(function*() {
      const engine = yield* FlowRuntime.FlowRuntime
      const flow = declare("action")
      const releases: Array<string> = []
      const step = Action.make({
        name: "memory-lifecycle/park",
        success: Schema.Number,
        execute: Effect.gen(function*() {
          yield* Flow.addFinalizer((exit) => Effect.sync(() => void releases.push(exit._tag)))
          return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
        })
      })
      yield* engine.register(flow, () => step)
      yield* flow.execute({}, { executionId: "action", discard: true })
      yield* wait(flow, "action", "Suspended")
      expect(releases).toEqual([])
      yield* flow.interrupt("action")
      yield* wait(flow, "action", "Complete")
      expect(releases).toEqual(["Failure"])
    })).pipe(Effect.provide(FlowEngine.layerMemory)))

  effect("replay, registration handover and layer shutdown release each parked scope once", () => {
    const events: Array<string> = []
    return Effect.gen(function*() {
      yield* Effect.scoped(Effect.gen(function*() {
        const engine = yield* FlowRuntime.FlowRuntime
        const flow = declare("replay")
        const park = () =>
          Effect.gen(function*() {
            yield* acquire(events)
            return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
          })
        yield* engine.register(flow, () => acquire(events).pipe(Effect.as(1)))
        const inner = yield* Scope.make()
        yield* engine.register(flow, park).pipe(Scope.provide(inner))
        yield* flow.execute({}, { executionId: "repeat", discard: true })
        yield* wait(flow, "repeat", "Suspended")
        yield* flow.resume("repeat")
        yield* wait(flow, "repeat", "Suspended")
        expect(events).toEqual(["acquire", "release", "acquire"])
        yield* Scope.close(inner, Exit.void)
        yield* flow.resume("repeat")
        expect(yield* wait(flow, "repeat", "Complete")).toEqual(Exit.succeed(1))
        yield* engine.register(flow, park)
        yield* flow.execute({}, { executionId: "shutdown", discard: true })
        yield* wait(flow, "shutdown", "Suspended")
        expect(events).toHaveLength(7)
      })).pipe(Effect.provide(FlowEngine.layerMemory))
      expect(events).toEqual(Array.from({ length: 4 }, () => ["acquire", "release"]).flat())
    })
  })

  effect("an incompatible replacement sees neither a fresh input nor a replay", () =>
    Effect.scoped(Effect.gen(function*() {
      const engine = yield* FlowRuntime.FlowRuntime
      const first = Flow.make("memory-lifecycle/payload", {
        payload: { value: Schema.Number },
        success: Schema.Number,
        body: () => Node.succeed(1)
      })
      const replacement = Flow.make(first._tag, {
        payload: { value: Schema.String },
        success: Schema.Number,
        body: () => Node.succeed(2)
      })
      let calls = 0
      yield* engine.register(first, () => Effect.flatMap(FlowRuntime.FlowInstance, Flow.suspend))
      yield* first.execute({ value: 1 }, { executionId: "old", discard: true })
      const parked = yield* pollUntil(first.poll("old"), (result) => result._tag === "Suspended", { turns: 100 })
      expect(Option.isSome(parked)).toBe(true)
      yield* engine.register(replacement, () => Effect.sync(() => ++calls))
      yield* first.resume("old")
      for (const executionId of ["old", "fresh"]) {
        const exit = yield* Effect.exit(first.execute({ value: 1 }, { executionId }))
        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true)
      }
      expect(calls).toBe(0)
    })).pipe(Effect.provide(FlowEngine.layerMemory)))
})

for (const mode of ["handoff", "defect"] as const) {
  effect(`a child waking into a ${mode} wakes two parked generations`, () =>
    Effect.scoped(Effect.gen(function*() {
      const engine = yield* FlowRuntime.FlowRuntime
      const root = declare("root")
      const parent = declare("parent")
      const child = declare("child").annotate(Flow.CaptureDefects, false)
      const target = declare("target")
      const gate = DurableDeferred.make("memory-lifecycle/gate", { success: Schema.Number })
      yield* engine.register(root, () => parent.execute({}, { executionId: "parent" }).pipe(Effect.orDie))
      yield* engine.register(parent, () => child.execute({}, { executionId: "child" }).pipe(Effect.orDie))
      yield* engine.register(child, () =>
        Effect.gen(function*() {
          yield* DurableDeferred.await(gate)
          if (mode === "defect") return yield* Effect.die("child failed")
          const instance = yield* FlowRuntime.FlowInstance
          instance.handoff = new Flow.Handoff({ flow: target._tag, payload: {} })
          return 0
        }))
      yield* engine.register(target, () => Effect.succeed(42))
      yield* root.execute({}, { executionId: "root", discard: true })
      yield* wait(root, "root", "Suspended")
      yield* wait(parent, "parent", "Suspended")
      yield* DurableDeferred.succeed(gate, {
        token: DurableDeferred.tokenFromExecutionId(gate, { flow: child, executionId: "child" }),
        value: 1
      })
      const exit = yield* wait(root, "root", "Complete")
      if (mode === "handoff") expect(exit).toEqual(Exit.succeed(42))
      else expect(exit && Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe("child failed")
    })).pipe(Effect.provide(FlowEngine.layerMemory)))
}
