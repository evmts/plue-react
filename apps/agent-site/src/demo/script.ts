import { Seat, SeatResolver } from "@smthrs/agent"
import { Model, ModelEvent, type ModelRequest } from "@smthrs/model"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import type { ExampleId } from "./examples.ts"

/** One reply: a sentence, then the program the agent runs. */
type Reply = readonly [says: string, cell: string]

const lines = (...code: ReadonlyArray<string>): string => code.join("\n")

/**
 * What the model says next, from the text the loop has sent it so far.
 *
 * Each reply after the first is found in what a tool returned, so the script
 * can't go on unless the loop brought that result back.
 */
const script: Record<ExampleId, (seen: string) => Reply> = {
  "typed-answer": () => [
    "One person, two kinds of item.",
    lines(
      `const items = [{ name: "flat white", quantity: 2 }, { name: "croissant", quantity: 1 }]`,
      `ctx.done({ customer: "Ana", items })`
    )
  ],
  "tool-call": (seen) => {
    const day = /^Day: (\w+)$/m.exec(seen)?.[1]
    return day === undefined
      ? [
        "I'll read the notes.",
        lines(`const notes = await ctx.call("read", { path: "notes/launch.md" })`, `console.log(notes.content)`)
      ]
      : ["The notes name the day.", `ctx.done({ answer: ${JSON.stringify(day)}, file: "notes/launch.md" })`]
  },
  "failed-call": (seen) => {
    const port = /"port": (\d+)/.exec(seen)?.[1]
    const file = /File not found: config\/server\.json\. config holds: (\S+)\./.exec(seen)?.[1]
    if (file === undefined) {
      return [
        "I'll read the settings.",
        lines(
          `const settings = await ctx.call("read", { path: "config/server.json" })`,
          `console.log(settings.ok ? settings.content : settings.error.message)`
        )
      ]
    }
    const path = JSON.stringify(`config/${file}`)
    return port === undefined
      ? [
        `There is no such file. The folder has ${file}.`,
        lines(`const found = await ctx.call("read", { path: ${path} })`, `console.log(found.content)`)
      ]
      : ["That file has the port.", `ctx.done({ answer: ${JSON.stringify(port)}, file: ${path} })`]
  }
}

const sent = (request: ModelRequest.ModelRequest): string =>
  request.messages
    .flatMap(({ content }) => content.flatMap((part) => part.type === "text" ? [part.text] : []))
    .join("\n")

const { TextStart, TextDelta, TextEnd, Usage, Settle } = ModelEvent.ModelEvent

const model = (example: ExampleId): Model.Model =>
  Model.make({
    stream: (request) =>
      Stream.suspend(() => {
        const [says, cell] = script[example](sent(request))
        return Stream.make(
          TextStart({ type: "text-start", id: "reply" }),
          TextDelta({ type: "text-delta", id: "reply", text: says }),
          TextDelta({ type: "text-delta", id: "reply", text: `\n\n\`\`\`cell\n${cell}\n\`\`\`` }),
          TextEnd({ type: "text-end", id: "reply" }),
          Usage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }),
          Settle({ type: "settle", stopReason: "stop" })
        )
      })
  })

/** The seat every example declares. */
export const seat = "scripted"

/** Resolves {@link seat} to the script, and no other. Its route names no real host and is never called. */
export const layerSeats = (example: ExampleId) =>
  SeatResolver.layer({
    resolve: (id) =>
      id === seat
        ? Effect.succeed(Seat.make({
          id,
          modelId: seat,
          model: model(example),
          route: {
            prepare: () =>
              Effect.succeed({
                routeId: seat,
                protocolId: seat,
                method: "POST",
                url: "https://scripted.invalid/",
                publicHeaders: {},
                body: new Uint8Array(),
                bodyText: ""
              })
          },
          contextWindowTokens: 200_000
        }))
        : Effect.fail(new Seat.SeatUnresolved({ seat: id, message: "The demo has one seat." }))
  })
