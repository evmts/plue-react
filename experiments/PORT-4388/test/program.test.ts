/** Programs that must be refused, and what the author is told. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { now, random, runs } from "../bench/rows.ts"
import plugin from "../demo/fleet.plugin.json" with { type: "json" }
import { Engine } from "../src/engine.ts"
import { cells } from "../src/format.ts"
import { check, type Program, type Row, type RowSchema } from "../src/program.ts"

const text = { type: "string" }
const maybe = (type: string): RowSchema => ({ type: [type, "null"] })
const schema: RowSchema = {
  type: "object",
  required: ["key", "agent", "state", "queuedAt"],
  properties: {
    key: text,
    agent: text,
    state: {
      type: "string",
      enum: ["queued", "working", "stalled", "stopping", "stopped", "failed", "done", "retried"]
    },
    queuedAt: text,
    claimedAt: maybe("string"),
    lastEventAt: maybe("string"),
    endedAt: maybe("string"),
    runner: maybe("string"),
    accountLabel: maybe("string"),
    title: maybe("string"),
    reason: maybe("string"),
    number: maybe("integer"),
    contextTokens: maybe("integer"),
    costUsd: maybe("number"),
    labels: { type: "array" }
  }
}
const fleet = plugin.contributes.views[0]!.render.blocks[0] as unknown as Program
const problems = (program: unknown) =>
  check(program, ["core/agent-runs"], (query) => (query === "core/agent-runs" ? schema : undefined))
const refused = (change: object, path: string, detail: RegExp | string): void => {
  const found = problems({ ...fleet, ...change })
  assert.equal(found.length, 1, JSON.stringify(found))
  assert.equal(found[0]!.path, path)
  if (typeof detail === "string") assert.equal(found[0]!.detail, detail)
  else assert.match(found[0]!.detail, detail)
}
const column = (value: object) => ({ columns: [{ label: "A", ...value }] })

test("the demo plugin's list is admitted", () => assert.deepEqual(problems(fleet), []))

test("a misspelled field names the field it is near", () => {
  refused(column({ text: "{titel}" }), "columns[0].text", "the rows have no titel; did you mean title?")
  refused({ search: ["runer"] }, "search[0]", "the rows have no runer; did you mean runner?")
  refused({ sort: [{ by: "queued" }] }, "sort[0].by", "the rows have no queued")
  refused({ type: "lists" }, "type", "is list")
  refused({ colums: [] }, "colums", "unknown field; did you mean columns?")
})

test("a value the field never holds is refused", () => {
  refused({ where: [{ field: "state", in: ["runing"] }] }, "where[0].in[0]", "state is never this value")
  refused(
    { where: [{ field: "state", in: ["dome"] }] },
    "where[0].in[0]",
    "state is never this value; did you mean done?"
  )
  refused({ where: [{ field: "state" }] }, "where[0]", "has either in or not")
})

test("a format that cannot read its field is refused", () => {
  refused(column({ text: "{title|usd}" }), "columns[0].text", "title is not a number")
  refused(column({ text: "{title|ago}" }), "columns[0].text", "times has no title")
  refused(column({ text: "{agent|word}" }), "columns[0].text", "words has no agent")
  refused(column({ text: "{agent|upper}" }), "columns[0].text", /^a format is one of/)
  refused(column({ text: "{agent" }), "columns[0].text", "a brace is not closed")
  refused(column({ text: "{agent.name}" }), "columns[0].text", "a placeholder is {field} or {field|format}")
  refused(column({ text: "{labels}" }), "columns[0].text", "labels is not a single value")
  refused(column({ span: { from: ["agent"] } }), "columns[0].span.from[0]", "times has no agent")
})

test("a sum that would drift, a loose key and too many columns are refused", () => {
  refused({ counts: [{ label: "cost", sum: "costUsd" }] }, "counts[0].sum", "costUsd is not an integer field")
  refused({ key: "title" }, "key", "is a required string field")
  refused({ columns: Array(17).fill({ label: "A", text: "{agent}" }) }, "columns", "is a list of 1 to 16 entries")
  refused({ query: "core/todos" }, "query", "names a query in the view's reads")
})

test("every problem comes back at once", () => {
  const found = problems({
    ...fleet,
    label: "",
    search: ["runer"],
    columns: [
      { label: "A", text: "{titel}" },
      { label: "B", text: "{agent", align: "left" }
    ]
  })
  assert.deepEqual(
    found.map(({ path }) => path),
    ["label", "search[0]", "columns[0].text", "columns[1].text", "columns[1].align"]
  )
})

test("no input makes the check throw, and every admitted one draws", () => {
  const junk = [
    null,
    1,
    "x",
    [],
    {},
    { query: 1 },
    { type: "list", query: "core/agent-runs", columns: [null, 1, {}], words: { state: 3 } }
  ]
  for (const input of junk) assert.ok(problems(input).length > 0, JSON.stringify(input))
  const next = random(11)
  const pieces: ReadonlyArray<unknown> = [
    null,
    1,
    "",
    "state",
    "queuedAt",
    "costUsd",
    "__proto__",
    [],
    ["agent"],
    ["queuedAt"],
    [{ field: "agent", label: "A" }],
    [{ field: "agent", in: ["x", null] }],
    [{ by: "costUsd", dir: "desc" }],
    [{ by: "agent", first: [null] }],
    [{ label: "A", text: "{costUsd|usd}{agent}" }],
    [{ label: "A", text: ["{number}", "{lastEventAt|ago}"], tone: "state", sort: "number" }],
    { state: { done: { word: "Done" } } }
  ]
  const rows = [...runs(20), {}, { key: "bare" }] as ReadonlyArray<Row>
  let admitted = 0
  for (let index = 0; index < 24_000; index++) {
    const program: Record<string, unknown> = { ...fleet }
    for (let edit = 0; edit <= index % 3; edit++) {
      const keys = Object.keys(fleet)
      program[keys[Math.floor(next() * keys.length)]!] = pieces[Math.floor(next() * pieces.length)]
    }
    if (problems(program).length > 0) continue
    admitted += 1
    const engine = new Engine(program as unknown as Program, schema)
    engine.set(rows)
    for (const line of engine.read(0, engine.length)) {
      if (line.kind === "row")
        for (const cell of cells(engine.program)) assert.equal(typeof cell.text(line.row, now), "string")
    }
  }
  assert.ok(admitted > 900, `only ${admitted} programs were admitted`)
})
