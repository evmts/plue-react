import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { JournalEvent } from "../../../packages/smithers/flows/journal/src/index.ts"
import * as SegmentFormat from "../src/SegmentFormat.ts"
import type { Row } from "../src/SegmentFormat.ts"

const integer = fc.oneof(fc.nat(50), fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }))
const hex = (digits: number) =>
  fc.array(fc.constantFrom(..."0123456789abcdef"), { minLength: digits, maxLength: digits }).map((all) => all.join(""))
const uuid = hex(32).map((all) =>
  `${all.slice(0, 8)}-${all.slice(8, 12)}-${all.slice(12, 16)}-${all.slice(16, 20)}-${all.slice(20)}`
)
const text = fc.oneof(
  fc.string({ unit: "grapheme" }),
  fc.string({ unit: "binary" }).map((value) => value.toWellFormed()),
  hex(64),
  hex(40),
  hex(33),
  uuid,
  uuid.map((value) => value.toUpperCase()),
  // The characters the format uses as marks, raw and escaped, next to things it looks for.
  fc.constantFrom(
    "\u0000\u0001\u0002\u0003\u0004\u0005\u0006",
    "\\u0001",
    "\n\n",
    "run-abcdef",
    "x run-abcdef run-abcdef"
  ),
  fc.string({ minLength: 48, maxLength: 200 })
)
const json = fc.oneof(
  fc.jsonValue({ stringUnit: "grapheme" }).map((value) => JSON.stringify(value)),
  fc.dictionary(text, fc.oneof(text, integer, fc.array(text))).map((value) => JSON.stringify(value)),
  // Valid JSON the journal's own encoder never writes, which the table still accepts.
  fc.constantFrom("{ \"a\" : 1 }", "[1.0,1e5,-0,00]", "1E400", "\"\\u0041\\/\"", "{\"a\":1,\"a\":2}", " null ", "{", "")
)
const rows = fc.array(
  fc.record({ runId: text.filter((value) => value.length > 0), count: fc.integer({ min: 1, max: 8 }) }),
  { minLength: 1, maxLength: 4 }
).chain((runs) => {
  const ids = [...new Map(runs.map((run) => [run.runId, run.count])).entries()]
  return fc.tuple(...ids.map(([runId, count]) =>
    fc.array(
      fc.record({
        seqGap: fc.nat(3),
        eventId: fc.option(text, { freq: 3 }),
        sourceId: fc.oneof(text, fc.constant(`source/${runId}/trace`)),
        sourceSeq: integer,
        emittedAtMs: integer,
        eventType: fc.constantFrom("a", "b", "control.agent.turn-opened"),
        payloadJson: json,
        metaJson: json
      }),
      { minLength: count, maxLength: count }
    ).map((bodies) => {
      let seq = -1
      return bodies.map(({ eventId, seqGap, ...body }): Row => ({
        runId,
        seq: seq += 1 + seqGap,
        eventId: eventId ?? JournalEvent.makeEventId(
          runId as JournalEvent.RunId,
          body.sourceId as JournalEvent.SourceId,
          body.sourceSeq as JournalEvent.SourceSeq
        ),
        ...body
      }))
    })
  )).map((all) => all.flat())
})

describe("a segment", () => {
  it("gives back every field of every row it was made from", async () => {
    await fc.assert(
      fc.asyncProperty(rows, async (input) => {
        const segment = await SegmentFormat.decode(await SegmentFormat.encode(input))
        expect(input.map((_, at) => segment.row(at))).toEqual(input)
      }),
      { numRuns: 400 }
    )
  })

  it("answers sequence, time and type from its index alone", async () => {
    await fc.assert(
      fc.asyncProperty(rows, async (input) => {
        const index = await SegmentFormat.decodeIndex(await SegmentFormat.encode(input))
        expect(input.map((_, at) => [
          index.runIds[index.runs[at]!],
          index.seqs[at],
          index.times[at],
          index.typeNames[index.types[at]!]
        ])).toEqual(input.map((row) => [row.runId, row.seq, row.emittedAtMs, row.eventType]))
      }),
      { numRuns: 100 }
    )
  })

  it("refuses rows of one run that are not adjacent", async () => {
    const [first, second, third] = ["run-aaaaaa", "run-bbbbbb", "run-aaaaaa"].map((runId, seq): Row => ({
      runId,
      seq,
      eventId: `event-${seq}`,
      sourceId: "s",
      sourceSeq: seq,
      emittedAtMs: 0,
      eventType: "t",
      payloadJson: "1",
      metaJson: "{}"
    }))
    await expect(SegmentFormat.encode([first!, second!, third!])).rejects.toThrow("adjacent")
  })
})
