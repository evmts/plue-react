/**
 * Two deterministic flows: `correction-resolver` answers one question from supplied records, and
 * `correction-resolver-pilot` scores it. Neither reads files, calls a model or touches the network.
 *
 * Library catalog entries: `@smthrs/flow` (Flow, Action), `@smthrs/plan` (Node.capture), `effect` (Schema, Effect).
 */
import { Action, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Layer, Schema } from "effect"
import { questions, records } from "./corpus.ts"
import { evaluate, Report } from "./pilot.ts"
import { Record, Resolution, resolve } from "./resolver.ts"

const implementationVersion = "correction-resolver/v1"
const effects = { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "sealed" } as const

const ResolveInput = Schema.Struct({ records: Schema.Array(Record), query: Schema.String })
const PilotInput = Schema.Struct({
  /** Genuine supersessions counted in the frozen wiki, or null when nobody has counted them. */
  frozenSupersessions: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))
})

const Resolve = Action.make("correction-resolver/resolve", {
  implementationVersion,
  payload: ResolveInput,
  success: Resolution
})
const Evaluate = Action.make("correction-resolver/evaluate", {
  implementationVersion,
  payload: PilotInput,
  success: Report
})

export const layer = Layer.merge(
  Resolve.toLayer((input) => Effect.sync(() => resolve(input.records, input.query)), { implementationVersion }),
  Evaluate.toLayer((input) => Effect.sync(() => evaluate(records, questions, input.frozenSupersessions)), {
    implementationVersion
  })
)

export const Pilot = Flow.make("correction-resolver-pilot", {
  description: "Score the correction resolver against four baselines on synthetic dated records.",
  capabilities: [],
  effects,
  modelInvocable: false,
  payload: PilotInput,
  success: Report,
  body: Node.capture({ implementationVersion }, (input) => Evaluate.call(input))
})

export default Flow.make("correction-resolver", {
  description: "Find a decision in supplied records and follow its corrections to the current one.",
  capabilities: [],
  effects,
  modelInvocable: false,
  payload: ResolveInput,
  success: Resolution,
  body: Node.capture({ implementationVersion }, (input) => Resolve.call(input))
})
