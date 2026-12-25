import { Action, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Schema } from "effect"
import { generate, type Packet } from "./recipe.ts"

const implementationVersion = "factory/generate-1"
const payload = { packet: Schema.String }
const Produce = Action.make("factory/Produce", {
  payload,
  success: Schema.String,
  error: Schema.String,
  idempotencyKey: ({ packet }) => packet,
  fileBoundary: { readSet: [], writeSet: [], boundaryMode: "hard" },
  implementationVersion
})

/** Count actual invocations separately from completed cache lookups. */
export const producer = (invoked: () => void) =>
  Produce.toLayer(({ packet }) =>
    Effect.try({
      try: () => {
        invoked()
        return generate(JSON.parse(packet) as Packet)
      },
      catch: (cause) => cause instanceof Error ? cause.message : "Invalid recipe"
    }), { implementationVersion })

export const layer = producer(() => {})

export default Flow.make("factory", {
  description: "Materialize an executable change from its pinned inputs and upstream outputs.",
  capabilities: [],
  effects: { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "sealed" },
  modelInvocable: false,
  payload: { packet: Schema.String },
  success: Schema.String,
  error: Schema.String,
  body: Node.capture({ implementationVersion }, (input) => Produce.call(input))
})
