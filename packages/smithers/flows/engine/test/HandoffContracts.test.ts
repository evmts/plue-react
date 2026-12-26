import { expect, it } from "@effect/vitest"
import { Flow, FlowRuntime } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Cause, Context, Effect, Exit, Option, Schema, SchemaGetter } from "effect"
import { roundMismatch } from "../src/FlowEngine/RoundIdentity.ts"
import { FlowEngine } from "../src/index.ts"
import { effect } from "./Harness.ts"

/** Model the journaled edge the interpreter writes, including its wire payload. */
const handoff = (flow: string, payload: Schema.Json = {}) =>
  Effect.map(FlowRuntime.FlowInstance, (instance) => {
    instance.handoff = new Flow.Handoff({ flow, payload })
    return 0
  })

const number = Flow.make("handoff/number", {
  payload: {},
  success: Schema.Number,
  error: Schema.Number,
  body: () => Node.succeed(0)
})
const middle = Flow.make("handoff/middle", { payload: {}, success: Schema.Number, body: () => number.to({}) })
const incompatible = Flow.make("handoff/text", {
  payload: {},
  success: Schema.String,
  error: Schema.String,
  body: () => middle.to({})
})
const compatible = Flow.make("handoff/transformed", {
  payload: {},
  success: Schema.NumberFromString,
  error: Schema.NumberFromString,
  body: () => middle.to({})
})

class FailureMarker extends Context.Service<FailureMarker, string>()("handoff/failure-marker") {}

effect(
  "joining and polling a handoff preserve each failure's own annotations in order",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const engine = yield* FlowRuntime.FlowRuntime
      const cause = Cause.fromReasons<number>([
        Cause.makeFailReason(7).annotate(Context.make(FailureMarker, "first")),
        Cause.makeFailReason(8).annotate(Context.make(FailureMarker, "second"))
      ])
      let calls = 0
      yield* engine.register(number, () => {
        calls++
        return Effect.failCause(cause)
      })
      yield* engine.register(compatible, () => handoff(number._tag))
      const execute = compatible.execute({}, { executionId: "compound" })
      const first = yield* Effect.exit(execute)
      const joined = yield* Effect.exit(execute)
      const targetId = yield* FlowEngine.Round.executionId({ ...FlowEngine.Round.initial("compound"), ordinal: 1 })
      const recorded = Option.getOrThrow(yield* number.poll(targetId))
      expect(recorded._tag).toBe("Complete")
      if (recorded._tag !== "Complete") return
      const outcomes: Array<Exit.Exit<unknown, unknown>> = [first, joined, recorded.exit]
      for (const outcome of outcomes) {
        expect(
          Exit.isFailure(outcome) && outcome.cause.reasons.map((reason) => [
            Cause.isFailReason(reason) && reason.error,
            Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureMarker)
          ])
        ).toEqual([[7, "first"], [8, "second"]])
      }
      expect(calls).toBe(1)
    })).pipe(Effect.provide(FlowEngine.layerMemory))
)

for (const failure of [false, true]) {
  effect(
    `the originating decoded schema checks a terminal ${failure ? "failure" : "success"} across handoffs`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const engine = yield* FlowRuntime.FlowRuntime
        const cause = Cause.fromReasons<number>(
          Cause.fail(7).reasons.map((reason) => reason.annotate(Context.make(FailureMarker, "terminal")))
        )
        yield* engine.register(number, () => failure ? Effect.failCause(cause) : Effect.succeed(7))
        yield* engine.register(middle, () => handoff(number._tag))
        yield* engine.register(incompatible, () => Effect.as(handoff(middle._tag), ""))
        yield* engine.register(compatible, () => handoff(middle._tag))
        const bad = yield* Effect.exit(incompatible.execute({}, { executionId: "bad" }))
        expect(Exit.isFailure(bad) && Cause.hasDies(bad.cause)).toBe(true)
        if (failure && Exit.isFailure(bad)) expect(Cause.squash(bad.cause)).toBe(7)
        const good = yield* Effect.exit(compatible.execute({}, { executionId: "good" }))
        if (failure) {
          expect(Exit.isFailure(good) && good.cause.reasons[0]).toMatchObject({ _tag: "Fail", error: 7 })
          const outcomes: Array<Exit.Exit<unknown, unknown>> = [bad, good]
          for (const outcome of outcomes) {
            if (Exit.isFailure(outcome)) {
              const annotations = Cause.reasonAnnotations(outcome.cause.reasons[0]!)
              expect(Context.getOrUndefined(annotations, FailureMarker)).toBe("terminal")
            }
          }
        } else expect(good).toEqual(Exit.succeed(7))
      })).pipe(Effect.provide(FlowEngine.layerMemory))
  )
}

it("accepts a poll's omitted predecessor but refuses a conflicting handoff position", () => {
  const root = FlowEngine.Round.initial("origin")
  const poll = { ...root, ordinal: 1 }
  const handoff = { ...poll, previousExecutionId: "origin" }
  expect(roundMismatch(handoff, handoff)).toBeUndefined()
  expect(roundMismatch(handoff, poll)).toBeUndefined()
  expect(roundMismatch(handoff, FlowEngine.Round.initial("other")))
    .toEqual({ field: "lineage", expected: "origin", actual: "other" })
  expect(roundMismatch(handoff, root)).toEqual({ field: "round", expected: "1", actual: "0" })
  expect(roundMismatch(handoff, { ...poll, previousExecutionId: "other" }))
    .toEqual({ field: "parent", expected: "origin", actual: "other" })
  expect(roundMismatch(root, { ...root, previousExecutionId: "other" }))
    .toEqual({ field: "parent", expected: "no parent", actual: "other" })
})

effect("a successor can be polled but cannot be admitted as a new root", () =>
  Effect.scoped(Effect.gen(function*() {
    const engine = yield* FlowRuntime.FlowRuntime
    let calls = 0
    yield* engine.register(number, () => Effect.sync(() => ++calls))
    yield* engine.register(middle, () => handoff(number._tag))
    yield* engine.register(compatible, () => handoff(middle._tag))
    const root = "root"
    expect(yield* compatible.execute({}, { executionId: root })).toBe(1)
    const executionId = yield* FlowEngine.Round.executionId({ ...FlowEngine.Round.initial(root), ordinal: 1 })
    const recorded = yield* middle.poll(executionId)
    expect(Option.isSome(recorded) && recorded.value._tag).toBe("Handoff")
    const refused = yield* Effect.exit(middle.execute({}, { executionId }))
    expect(Exit.isFailure(refused) && refused.cause.reasons.find(Cause.isFailReason)?.error)
      .toMatchObject({ code: "execution_identity_conflict", field: "lineage", executionId })
    yield* middle.resume(executionId)
    expect(yield* compatible.execute({}, { executionId: root })).toBe(1)
    expect(calls).toBe(1)
  })).pipe(Effect.provide(FlowEngine.layerMemory)))

class Offset extends Context.Service<Offset, number>()("handoff/offset") {}

effect(
  "a target decodes with its registration services beneath caller overrides",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const engine = yield* FlowRuntime.FlowRuntime
      const value = Schema.Number.pipe(Schema.decodeTo(Schema.Number, {
        decode: SchemaGetter.transformEffect((n: number) => Effect.map(Offset, (offset) => n + offset)),
        encode: SchemaGetter.transform((n: number) => n)
      }))
      const target = Flow.make("handoff/service", {
        payload: { value },
        success: Schema.Number,
        body: () => Node.succeed(0)
      })
      yield* engine.register(target, ({ value }) => Effect.succeed(value)).pipe(Effect.provideService(Offset, 3))
      yield* engine.register(middle, () => handoff(target._tag, { value: 2 }))
      expect(yield* middle.execute({}, { executionId: "registered" })).toBe(5)
      expect(yield* middle.execute({}, { executionId: "override" }).pipe(Effect.provideService(Offset, 7))).toBe(9)
    })).pipe(Effect.provide(FlowEngine.layerMemory))
)
