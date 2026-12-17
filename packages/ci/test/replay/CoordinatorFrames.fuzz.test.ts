import * as Arbitrary from "effect/Arbitrary"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { createLineSplitter, parseCoordinatorEvent } from "../../src/replay/CoordinatorProtocol.ts"
import { check } from "./fuzz.ts"

const receive = (chunks: ReadonlyArray<string>, limit: number) => {
  const lines: Array<string> = []
  const splitter = createLineSplitter((line) => lines.push(line), limit)
  const accepted = chunks.every((chunk) => splitter.push(chunk))
  splitter.flush()
  splitter.flush()
  return { accepted, lines }
}

describe("coordinator framing", () => {
  it("does not charge a split CRLF to the line at its exact UTF-8 byte limit", () => {
    expect(receive(["éa\r", "\n"], 3)).toEqual({ accepted: true, lines: ["éa"] })
    expect(receive(["éa\r", "b"], 3)).toEqual({ accepted: false, lines: [] })
  })

  it("preserves blank lines, strips one final CR and accepts new input after flushing", () => {
    const lines: Array<string> = []
    const splitter = createLineSplitter((line) => lines.push(line), 1)
    expect(splitter.push("\na\r")).toBe(true)
    splitter.flush()
    expect(lines).toEqual(["", "a"])
    expect(splitter.push("\r\r\n")).toBe(true)
    splitter.flush()
    expect(lines).toEqual(["", "a", "\r"])
    expect(receive(["a\r", "\r\n"], 1)).toEqual({ accepted: false, lines: [] })
  })

  it.each(["long", "long\nok"])("does not flush a rejected line or its suffix after %j", (tail) => {
    expect(receive(["one\n", tail], 3)).toEqual({ accepted: false, lines: ["one"] })
  })

  it("keeps an overflow terminal even if the next chunk looks like a new frame", () => {
    const lines: Array<string> = []
    const splitter = createLineSplitter((line) => lines.push(line), 3)
    expect(splitter.push("long\n")).toBe(false)
    expect(splitter.push("ok\n")).toBe(false)
    splitter.flush()
    expect(lines).toEqual([])
  })

  it("delivers the complete prefix of coordinator events across arbitrary UTF-8 chunk boundaries", async () => {
    const input = Arbitrary.all({
      payloads: Arbitrary.array(Arbitrary.schema(Schema.String), { minLength: 2, maxLength: 6 }),
      stride: Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 32 }))),
      crlf: Arbitrary.schema(Schema.Boolean),
      finalNewline: Arbitrary.schema(Schema.Boolean)
    })
    await check(input, 121706, ({ payloads, stride, crlf, finalNewline }) => {
      const events = payloads.map((text, index) => ({
        type: "chunk",
        id: String(index),
        tag: "session",
        stream: index % 2 ? "stdout" : "stderr",
        data: "🚦\n" + text
      }))
      const lines = events.map((item) => JSON.stringify(item))
      const delimiter = crlf ? "\r\n" : "\n"
      const encoder = new TextEncoder()
      const sizes = lines.map((line) => encoder.encode(line).length)
      const bytes = encoder.encode(lines.join(delimiter) + (finalNewline ? delimiter : ""))
      const decoder = new TextDecoder()
      const chunks: Array<string> = []
      for (let i = 0; i < bytes.length; i += stride) {
        chunks.push(decoder.decode(bytes.subarray(i, i + stride), { stream: true }))
      }
      chunks.push(decoder.decode())
      const limit = Math.max(...sizes)
      const complete = receive(chunks, limit)
      expect(complete).toEqual({ accepted: true, lines })
      expect(complete.lines.map((line) => parseCoordinatorEvent(line, "session"))).toEqual(events)
      expect(receive(chunks, limit - 1)).toEqual({
        accepted: false,
        lines: lines.slice(0, sizes.indexOf(limit))
      })
    })
  })
})
