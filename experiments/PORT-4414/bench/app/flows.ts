/** The durable flow: `steps` recorded edits, one after another. */
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import type * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

/** `?tier=compensable` declares the edit the way the engine documents for "the body changes the workspace". */
const compensable = new URLSearchParams(location.search).get("tier") === "compensable"

/** One edit. Its repeat is declared safe, so the engine runs it again when its worker died in it. */
export const Edit = Action.make("port-4414/Edit", {
  payload: { index: Schema.Number },
  success: Schema.String,
  error: Schema.String,
  tier: compensable ? "compensable" : "irreversible",
  idempotencyKey: ({ index }) => `edit-${index}`
})

export const Task = Flow.make("port-4414/Task", {
  payload: { steps: Schema.Number },
  success: Schema.String,
  error: Schema.String,
  body: Node.capture({}, ({ steps }) => {
    let node = Edit.call({ index: 0 })
    for (let index = 1; index < steps; index++) node = node.pipe(Node.andThen(Edit.call({ index }))) as typeof node
    return node
  })
})

export const registration = <R>(edit: (index: number) => Effect.Effect<string, string, R>) =>
  Layer.mergeAll(
    Edit.toLayer(({ index }) => edit(index)),
    Interpreter.layer(Task, { callbackIdentity: "stable" })
  ).pipe(Layer.provideMerge(Action.layerImplementations))
