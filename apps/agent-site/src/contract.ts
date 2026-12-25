import * as Schema from "effect/Schema"
import type * as Stream from "effect/Stream"

/** Where a run happens: the scripted demo in this tab, or the visitor's own agent on their machine. */
export const RunSource = Schema.Literals(["demo", "local"])
export type RunSource = typeof RunSource.Type

/** Every way a run can fail. A code only, never an agent's or a host's own text. */
export const FailureCode = Schema.Literals([
  "limit_time",
  "limit_steps",
  "limit_output",
  "limit_input",
  "unavailable",
  "bridge_unreachable",
  "bridge_refused",
  "bridge_lost",
  "agent_failed",
  "protocol"
])
export type FailureCode = typeof FailureCode.Type

/** What the page asks a runner to do. `example` names a demo example; a local run sends `prompt`. */
export const RunRequest = Schema.Struct({
  id: Schema.String,
  prompt: Schema.String,
  example: Schema.optional(Schema.String)
})
export type RunRequest = typeof RunRequest.Type

/**
 * One run, in order: one `started`, any number of `text`, `call` and `result`,
 * then exactly one of `done`, `failed` or `cancelled`. A refused run is
 * `started`, then `failed`.
 *
 * `text` events in a row are pieces of one message. Each `result` names an
 * earlier `call`. A run the page interrupts delivers nothing more, so whoever
 * interrupts it records `cancelled`.
 */
export const RunEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("started"), id: Schema.String, source: RunSource }),
  Schema.Struct({ type: Schema.Literal("text"), id: Schema.String, text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("call"), id: Schema.String, call: Schema.String, name: Schema.String, input: Schema.String }),
  Schema.Struct({ type: Schema.Literal("result"), id: Schema.String, call: Schema.String, ok: Schema.Boolean, output: Schema.String }),
  Schema.Struct({ type: Schema.Literal("done"), id: Schema.String, output: Schema.String }),
  Schema.Struct({ type: Schema.Literal("failed"), id: Schema.String, code: FailureCode, retryable: Schema.Boolean }),
  Schema.Struct({ type: Schema.Literal("cancelled"), id: Schema.String })
])
export type RunEvent = typeof RunEvent.Type

/** The one interface the page drives. Interrupting the stream cancels the run. */
export interface Runner {
  readonly source: RunSource
  readonly run: (request: RunRequest) => Stream.Stream<RunEvent>
}
