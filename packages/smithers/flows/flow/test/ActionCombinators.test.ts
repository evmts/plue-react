// Deep reviewed and polished by a human on 2026-08-10.

import { describe, expect, it } from "@effect/vitest"
import { Action, DurableDeferred, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Cause, Context, Effect, Exit, Layer, Schema, Tracer } from "effect"
import type * as EffectDigest from "effect/crypto/Digest"
import { effect } from "./Harness.ts"
import { layerMemoryOver, layerWired, makeInstance, makeMemoryState } from "./MemoryFlowRuntime.ts"

const Label = Context.Reference<string>("test/Label", { defaultValue: () => "none" })
const Owner = Context.Reference<string>("test/Owner", { defaultValue: () => "none" })

describe("Action combinators", () => {
  effect("uses one stable action span name with dispatch attributes", () => {
    const spans: Array<Tracer.NativeSpan> = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      }
    })
    const step = Action.make({
      name: "Observe/action",
      success: Schema.Number,
      execute: Effect.succeed(7)
    })
    const Run = Action.make("Observe/run", {
      payload: { id: Schema.String },
      success: Schema.Number
    })
    const flow = Flow.make("Observe/flow", {
      payload: { id: Schema.String },
      success: Schema.Number,
      body: (payload) => Run.call(payload)
    })
    const layer = layerWired(Layer.mergeAll(
      Run.toLayer(() => step),
      Interpreter.layer(flow)
    ))
    return Effect.gen(function*() {
      expect(yield* flow.execute({ id: "x" }, { executionId: "observe-run" })).toBe(7)
      const span = spans.find((candidate) => candidate.attributes.get("action") === "Observe/action")
      expect(span?.name).toBe("Action.execute")
      expect(span?.attributes.get("executionId")).toBe("observe-run")
      expect(span?.attributes.get("attempt")).toBe(1)
      expect(span?.attributes.get("tier")).toBe("sealed")
      expect(span?.attributes.get("outcome")).toBe("success")
      expect(spans.some((candidate) => candidate.name === "Observe/action")).toBe(false)
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(Tracer.Tracer, tracer)
    )
  })

  effect("annotate returns a new action carrying the annotation", () =>
    Effect.sync(() => {
      const base = Action.make({
        name: "Annotate/base",
        success: Schema.Number,
        execute: Effect.succeed(1)
      })
      const annotated = base.annotate(Label, "audited")

      expect(Context.get(annotated.annotations, Label)).toBe("audited")
      // the original action is untouched
      expect(Context.get(base.annotations, Label)).toBe("none")
      expect(annotated.name).toBe(base.name)
    }))

  effect("annotateMerge merges an annotation context into the action", () =>
    Effect.sync(() => {
      const base = Action.make({
        name: "Annotate/merge",
        success: Schema.Number,
        execute: Effect.succeed(1)
      }).annotate(Label, "first")
      const merged = base.annotateMerge(Context.make(Owner, "will"))

      expect(Context.get(merged.annotations, Owner)).toBe("will")
      // pre-existing annotations survive the merge
      expect(Context.get(merged.annotations, Label)).toBe("first")
    }))

  effect("annotated actions still execute normally", () => {
    const step = Action.make({
      name: "Annotate/execute",
      success: Schema.Number,
      idempotencyKey: "annotate/execute",
      execute: Effect.succeed(7)
    }).annotate(Label, "audited")
    const Run = Action.make("Annotate/execute/run", {
      payload: { id: Schema.String },
      success: Schema.Number
    })
    const flow = Flow.make("Annotate/execute", {
      payload: { id: Schema.String },
      success: Schema.Number,
      idempotencyKey: ({ id }) => id,
      body: (payload) => Run.call(payload)
    })
    const layer = layerWired(
      Layer.mergeAll(Run.toLayer(() => step), Interpreter.layer(flow))
    )
    return Effect.gen(function*() {
      expect(yield* flow.execute({ id: "a" })).toBe(7)
    }).pipe(Effect.provide(layer))
  })

  for (const value of [42, "42"]) {
    effect(`raceAll replays a ${typeof value} through its own codec after reopening`, () =>
      Effect.gen(function*() {
        const host = Flow.make("Race/codecs", { payload: {}, body: () => Node.succeed(undefined) })
        const state = makeMemoryState()
        const contest = Action.raceAll("codecs", [
          Action.make({
            name: "Race/number",
            success: Schema.NumberFromString,
            execute: typeof value === "number" ? Effect.succeed(value) : Effect.never
          }),
          Action.make({
            name: "Race/string",
            success: Schema.String,
            execute: typeof value === "string" ? Effect.succeed(value) : Effect.never
          })
        ])
        for (let attempt = 0; attempt < 2; attempt++) {
          const result = yield* contest.pipe(
            Effect.provideService(FlowRuntime.FlowInstance, makeInstance(host, "codec-race")),
            Effect.provide(layerMemoryOver(state))
          )
          expect(result).toBe(value)
          expect(typeof result).toBe(typeof value)
          expect(state.actions.size).toBe(attempt === 0 ? 1 : 0)
          state.actions.clear()
        }
      }))
  }

  effect("raceAll replays the typed failure and reads untagged legacy results", () =>
    Effect.gen(function*() {
      const host = Flow.make("Race/errors", { payload: {}, body: () => Node.succeed(undefined) })
      const state = makeMemoryState()
      const actions = [
        Action.make({
          name: "Race/error-number",
          success: Schema.String,
          error: Schema.NumberFromString,
          execute: Effect.fail(42)
        }),
        Action.make({
          name: "Race/error-string",
          success: Schema.String,
          error: Schema.String,
          execute: Effect.fail("42")
        })
      ] as const
      const replay = () =>
        Action.raceAll("errors", actions).pipe(
          Effect.exit,
          Effect.provideService(FlowRuntime.FlowInstance, makeInstance(host, "errors")),
          Effect.provide(layerMemoryOver(state))
        )
      const first = yield* replay()
      expect(Exit.isFailure(first)).toBe(true)
      const errors = (exit: typeof first) =>
        Exit.isFailure(exit) ? exit.cause.reasons.filter(Cause.isFailReason).map((r) => r.error) : []
      expect(errors(yield* replay())).toEqual(errors(first))
      const legacy = DurableDeferred.make("raceAll/Action/old", { success: Schema.String })
      const answer = yield* Effect.gen(function*() {
        yield* DurableDeferred.into(Effect.succeed("legacy"), legacy)
        return yield* Action.raceAll("old", actions)
      }).pipe(
        Effect.provideService(FlowRuntime.FlowInstance, makeInstance(host, "old")),
        Effect.provide(layerMemoryOver(state))
      )
      expect(answer).toBe("legacy")
    }))

  effect("raceAll returns the first action result and persists it for replay", () => {
    let fastRuns = 0
    const fast = Action.make({
      name: "Race/fast",
      success: Schema.Number,
      idempotencyKey: "race/fast",
      execute: Effect.sync(() => {
        fastRuns++
        return 1
      })
    })
    const slow = Action.make({
      name: "Race/slow",
      success: Schema.Number,
      idempotencyKey: "race/slow",
      execute: Effect.never as Effect.Effect<number>
    })
    const Race = Action.make("Race/all/run", {
      payload: { id: Schema.String },
      success: Schema.Number
    })
    const flow = Flow.make("Race/all", {
      payload: { id: Schema.String },
      success: Schema.Number,
      idempotencyKey: ({ id }) => id,
      body: (payload) => Race.call(payload)
    })
    const layer = layerWired(Layer.mergeAll(
      Race.toLayer(() =>
        Effect.gen(function*() {
          const first = yield* Action.raceAll("winner", [fast, slow])
          const second = yield* Action.raceAll("winner", [fast, slow])
          return first + second
        })
      ),
      Interpreter.layer(flow)
    ))
    return Effect.gen(function*() {
      expect(yield* flow.execute({ id: "r" })).toBe(2)
      // the second race reads the persisted deferred instead of racing again
      expect(fastRuns).toBe(1)
    }).pipe(Effect.provide(layer))
  })

  effect("raceAll ignores a losing failure and returns the surviving success", () => {
    const failing = Action.make({
      name: "Race/failing",
      success: Schema.Number,
      error: Schema.String,
      idempotencyKey: "race/failing",
      execute: Effect.fail("nope")
    })
    const pending = Action.make({
      name: "Race/pending",
      success: Schema.Number,
      error: Schema.String,
      idempotencyKey: "race/pending",
      execute: Effect.succeed(5)
    })
    const Race = Action.make("Race/failure/run", {
      payload: { id: Schema.String },
      success: Schema.Number,
      error: Schema.String
    })
    const flow = Flow.make("Race/failure", {
      payload: { id: Schema.String },
      success: Schema.Number,
      error: Schema.String,
      idempotencyKey: ({ id }) => id,
      body: (payload) => Race.call(payload)
    })
    const layer = layerWired(Layer.mergeAll(
      Race.toLayer(() => Action.raceAll("loser", [failing, pending])),
      Interpreter.layer(flow)
    ))
    return Effect.gen(function*() {
      // Effect.raceAll only fails when every effect fails
      expect(yield* flow.execute({ id: "f" })).toBe(5)
    }).pipe(Effect.provide(layer))
  })
})
