import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { compile, edit, MAYBE, retry, REUSE, RUN, SKIP } from "../src/forecast.mjs"
import { read } from "../src/journal.mjs"

// Recorded by the published engine: read, edit (changes files), check, decide,
// then post (acts outside) or wait. Written by our own flow in engine.mjs.
const file = name => readFileSync(new URL("fixtures/" + name, import.meta.url), "utf8")
const log = file("sample.jsonl"), plan = JSON.parse(file("sample-plan.json"))
const short = step => step.name.split("/").at(-1)
const named = (run, says) => Object.fromEntries(run.steps.map((step, i) => [short(step), says.state[i]]))
const id = (run, name) => run.steps.find(step => short(step) === name).id

test("two recorded runs become one run with history", () => {
  const run = read(log, plan)
  assert.equal(run.runs, 2)
  assert.deepEqual(Object.fromEntries(run.steps.map(step => [short(step), [step.outcome, step.shared, step.samples.length]])), {
    read: ["clean", true, 1], edit: ["built", false, 2], check: ["clean", true, 1], decide: ["clean", true, 1], post: ["built", false, 2], wait: ["skipped", false, 0] })
})

test("the forecast matches what the engine then did", () => {
  // The engine's third run changed check and ran edit, check and post.
  const run = read(log, plan), says = named(run, edit(compile(run), [id(run, "check")]))
  assert.deepEqual(says, { read: REUSE, edit: RUN, check: RUN, decide: REUSE, post: RUN, wait: SKIP })
})

test("whether the host shares results is read from the record, not assumed", () => {
  assert.equal(read(log).shares, true)
  assert.equal(read(file("private.jsonl")).shares, false)
  // One run looks the same on both kinds of host.
  for (const name of ["sample.jsonl", "private.jsonl"]) {
    const run = read(file(name).split("\n").filter(line => line.includes("\"runId\":\"one\"")).join("\n"))
    assert.equal(run.shares, undefined)
    assert.equal(named(run, edit(compile(run), [id(run, "check")])).read, MAYBE)
  }
  const run = read(file("private.jsonl")), says = named(run, edit(compile(run), [id(run, "check")]))
  assert.deepEqual(says, { read: RUN, edit: RUN, check: RUN, decide: RUN, post: MAYBE, wait: MAYBE })
})

test("without a plan the answer is wider, never narrower", () => {
  const exact = read(log, plan), loose = read(log)
  assert.equal(loose.exact, false)
  for (const step of exact.steps) {
    const sharp = edit(compile(exact), [step.id]), wide = edit(compile(loose), [step.id])
    for (const i of exact.steps.keys()) if (sharp.state[i] === MAYBE) assert.notEqual(wide.state[i], REUSE)
  }
})

test("a stopped run does not call the untouched steps skipped", () => {
  const run = read(file("stopped.jsonl")), says = named(run, edit(compile(run), [id(run, "check")]))
  assert.equal(run.steps.find(step => short(step) === "check").outcome, "failed")
  assert.equal(says.check, RUN)
  assert.notEqual(says.post, SKIP)
  assert.equal(named(run, retry(compile(run), id(run, "check"))).edit, REUSE)
  // A step on no path at all, cut off before its turn. The engine writes the same word for it.
  const cut = file("stopped.jsonl").trim().split("\n").map(JSON.parse)
  for (const row of cut) if (row.kind.endsWith("node-settled") && row.payload.action === "sample/decide") Object.assign(row.payload, { outcome: "skipped", stepKeyDigests: [] })
  const early = read(cut.map(row => JSON.stringify(row)).join("\n"))
  assert.equal(early.steps.find(step => short(step) === "decide").outcome, "unreached")
  assert.notEqual(named(early, edit(compile(early), [id(early, "check")])).decide, SKIP)
})

test("what the reader cannot use is refused with a reason", () => {
  assert.throws(() => read(""), /empty/)
  assert.throws(() => read("{\"a\":1}\nnope"), /Line 2 is not JSON/)
  assert.throws(() => read("{\"kind\":\"flows.engine.run-started\",\"sequence\":1,\"payload\":{}}"), /no recorded plan/)
  assert.throws(() => read("{\"a\":1}"), /no Smithers run/)
  assert.throws(() => read(log.replaceAll("\"kind\":\"All\"", "\"kind\":\"Race\"")), /uses Race, which the forecast does not cover/)
})

// What the command line prints for the same records.
const printed = (rows, { round = 0, more = [] } = {}) => [...rows.map((row, i) => ({ type: "chunk", data: { sequence: i + 1, occurredAt: row.occurredAt, kind: "control.engine.event", runId: "run-x",
  payload: { version: 1, executionId: row.runId, generation: round, sequence: row.sequence, emittedAtMs: row.occurredAt, eventType: row.kind, payload: row.payload } } })), ...more]
  .map(row => JSON.stringify(row)).join("\n")
const rows = log.trim().split("\n").map(JSON.parse)

test("the command line's own output reads the same as the engine's records", () => {
  const other = { type: "chunk", data: { sequence: 0, occurredAt: 1, kind: "control.agent.cell-printed", runId: "run-x", payload: { text: "hi" } } }
  assert.deepEqual(read(printed(rows, { more: [other, { type: "done", ok: true }] }), plan), read(log, plan))
})

test("a log that is cut short or has a hole is refused, not guessed at", () => {
  assert.throws(() => read(printed(rows, { more: [{ type: "done", ok: true, meta: { cta: { commands: [{ command: "runs logs run-x --after 100 --format jsonl" }] } } }] })), /stops early/)
  const gap = reason => ({ type: "chunk", data: { sequence: 9, occurredAt: 1, kind: "control.engine.projection-gap", runId: "run-x", payload: { executionId: "one", generation: 0, reason } } })
  assert.throws(() => read(printed(rows, { more: [gap("compacted")] })), /missing from the log/)
  assert.deepEqual(read(printed(rows, { more: [gap("rewound")] })), read(log))
})

test("only the last copy of a rewound run counts", () => {
  const stale = rows.map(row => row.kind.endsWith("node-settled") ? { ...row, payload: { ...row.payload, outcome: "failed" } } : row)
  assert.deepEqual(read(printed(stale) + "\n" + printed(rows, { round: 1 })), read(log))
  assert.deepEqual(read(printed(rows, { round: 1 }) + "\n" + printed(stale)), read(log))
})

test("a run that starts another run is refused, and the child is not mistaken for it", () => {
  const parent = rows.filter(row => row.runId === "one").map(row => structuredClone(row)), child = rows.filter(row => row.runId === "two")
  for (const row of parent) {
    for (const node of row.payload.graph?.nodes ?? []) if (node.action === "sample/edit") node.kind = "FlowCall"
    if (row.kind.endsWith("node-settled") && row.payload.action === "sample/edit") row.payload.childExecutionId = "two"
  }
  assert.throws(() => read(printed([...parent, ...child])), /starts another run/)
})

test("a step whose dependencies are spread over several pages keeps all of them", () => {
  const split = rows.flatMap(row => {
    if (!row.kind.endsWith("plan-recorded")) return [row]
    const [first, rest] = [structuredClone(row), structuredClone(row)]
    first.payload.graph.nodes = first.payload.graph.nodes.map(node => ({ ...node, dependsOn: node.dependsOn.slice(0, 1) }))
    rest.payload.graph = { edges: [], nodes: rest.payload.graph.nodes.filter(node => node.dependsOn.length > 1).map(node => ({ ...node, dependsOn: node.dependsOn.slice(1) })) }
    assert.ok(rest.payload.graph.nodes.length > 0)
    return [first, { ...rest, kind: row.kind.replace("plan-recorded", "subgraph-appended"), sequence: row.sequence + .5 }]
  }).map(row => JSON.stringify(row)).join("\n")
  assert.deepEqual(read(split, plan), read(log, plan))
})

test("a plan from another version of the flow is refused", () => {
  const other = nodes => ({ ...plan, nodes })
  for (const wrong of [{ ...plan, flow: "other" }, other(plan.nodes.slice(1)), other(plan.nodes.map((node, i) => i === 2 ? { ...node, dependsOn: ["root"] } : node))])
    assert.throws(() => read(log, wrong), /not the one the last run used/)
})

test("runs are read in the order they happened, whatever the order of the files", () => {
  const of = name => log.split("\n").filter(line => line.includes(`"runId":"${name}"`)).join("\n")
  assert.deepEqual(read(of("two") + "\n" + of("one"), plan), read(log, plan))
})

test("records in any order read the same", () => {
  const lines = log.trim().split("\n"), mixed = [...lines.slice(0, 1), ...lines.slice(1).reverse()].join("\n")
  assert.deepEqual(read(mixed, plan), read(log, plan))
})
