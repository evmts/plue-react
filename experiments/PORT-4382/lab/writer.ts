/** A fake model: replies that are already written, streamed at a set pace. */
import * as Model from "@smthrs/model/Model"
import * as ModelEvent from "@smthrs/model/ModelEvent"
import type * as ModelRequest from "@smthrs/model/ModelRequest"
import { Effect, Stream } from "effect"
import type * as Time from "./time.ts"

/** How fast the reply arrives. */
export interface Pace {
  /** Full-scale milliseconds before the first visible character. */
  readonly thinkMs: number
  readonly tokensPerSecond: number
}

/** Average characters per token assumed for code and prose. */
export const charsPerToken = 4

const { ModelEvent: Event } = ModelEvent

/** Builds the model over a fixed list of replies, and keeps every request it was sent. */
export const make = (options: {
  readonly replies: ReadonlyArray<string>
  readonly pace: Pace
  readonly time: Time.Time
  readonly stopReasons?: ReadonlyArray<"stop" | "length"> | undefined
  /** Waited on before the last piece of each reply, where a test needs a moment rather than a duration. */
  readonly beforeEnd?: (() => Promise<void>) | undefined
}) => {
  const { pace, replies, stopReasons = [], time } = options
  const requests: Array<ModelRequest.ModelRequest> = []
  const model = Model.make({
    stream: (request) =>
      Stream.suspend(() => {
        const index = requests.length
        requests.push(request)
        const text = replies[index]
        if (text === undefined) throw new Error(`No reply is written for request ${index}`)
        const perMs = pace.tokensPerSecond * charsPerToken / 1000
        const chunk = 24
        const startedAt = time.now() + pace.thinkMs
        const deltas = Array.from({ length: Math.ceil(text.length / chunk) }, (_, at) => at)
        return Stream.fromIterable(deltas, { chunkSize: 1 }).pipe(
          Stream.mapEffect((at) => {
            const delta = Event.TextDelta({
              type: "text-delta",
              id: "reply",
              text: text.slice(at * chunk, (at + 1) * chunk)
            })
            if (at === deltas.length - 1 && options.beforeEnd !== undefined) {
              return Effect.as(Effect.promise(options.beforeEnd), delta)
            }
            // Paced against the start, so a late timer does not slow the reply.
            const due = startedAt + Math.min(text.length, (at + 1) * chunk) / perMs - time.now()
            return due <= 0 ? Effect.succeed(delta) : Effect.as(time.sleep(due), delta)
          }),
          (body) =>
            Stream.concat(
              Stream.make(Event.TextStart({ type: "text-start", id: "reply" })),
              Stream.concat(
                body,
                Stream.make(
                  Event.TextEnd({ type: "text-end", id: "reply" }),
                  Event.Usage({ inputTokens: 1000, outputTokens: Math.ceil(text.length / charsPerToken) }),
                  Event.Settle({ type: "settle", stopReason: stopReasons[index] ?? "stop" })
                )
              )
            )
        )
      })
  })
  return { model, requests }
}
