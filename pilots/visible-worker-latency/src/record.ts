/** The durable record of one page visit. */
import { Schema } from "effect"

/** Every time is epoch milliseconds. */
export const Interaction = Schema.Struct({
  id: Schema.Number,
  /** The click's own event timestamp. */
  start: Schema.Number,
  handledAt: Schema.Number,
  /** Compositor timestamp of the first captured frame showing this id. */
  capturedAt: Schema.NullOr(Schema.Number),
  /** When the driver received that frame. */
  receivedAt: Schema.NullOr(Schema.Number),
  probe: Schema.Struct({
    drawnAt: Schema.Number,
    firstFrame: Schema.Number,
    firstCallback: Schema.Number,
    secondFrame: Schema.Number,
    secondCallback: Schema.Number
  }),
  /** When the worker's message reached the main thread. */
  ackAt: Schema.Number,
  /** Longest Event Timing duration in this interaction, or null when all were under 16 ms. */
  eventDuration: Schema.NullOr(Schema.Number)
})
export type Interaction = typeof Interaction.Type

export const Run = Schema.Struct({
  case: Schema.String,
  repeat: Schema.Number,
  browser: Schema.String,
  startedAt: Schema.Number,
  endedAt: Schema.Number,
  interactionCount: Schema.Number,
  /** Durations of every reported interaction on the page, longest first. */
  durations: Schema.Array(Schema.Number),
  undecodedFrames: Schema.Number,
  clockSkew: Schema.Number,
  load: Schema.Struct({ before: Schema.Number, after: Schema.Number }),
  interactions: Schema.Array(Interaction)
})
export type Run = typeof Run.Type
