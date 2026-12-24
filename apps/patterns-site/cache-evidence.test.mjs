import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { engineRuns, toJsonl } from "./evidence-engine.mjs"
import { affected, change, depths, producerOf, readEvidence, saved, withGraph } from "./site/cache-evidence.mjs"

// Recorded by `smithers-build test '//...' --json` and `graph` on a demo repository.
const recorded = name => readFileSync(new URL(`./evidence-fixtures/${name}.json`, import.meta.url), "utf8")
const statesOf = run => Object.fromEntries(run.nodes.map(node => [node.label, node.state]))
const one = raw => readEvidence(raw).runs[0]

const [cold, warm, edited] = await engineRuns([["cold", "a"], ["warm", "a"], ["edited", "b"]])

test("the engine's own journal separates executed, cached and changed steps", () => {
  assert.deepEqual([cold.executed.length, warm.executed.length], [3, 0])
  assert.deepEqual(edited.executed, ["compile", "package"])
  assert.deepEqual(statesOf(one(toJsonl(cold))), { "incremental/compile": "ran", "incremental/assets": "ran", "incremental/package": "ran" })
  assert.deepEqual(statesOf(one(toJsonl(warm))), { "incremental/compile": "read", "incremental/assets": "read", "incremental/package": "read" })
  assert.deepEqual(statesOf(one(toJsonl(edited))), { "incremental/compile": "ran", "incremental/assets": "read", "incremental/package": "ran" })
})

test("containers collapse into real dependencies between steps", () => {
  const run = one(toJsonl(cold)), byLabel = new Map(run.nodes.map(node => [node.label, node]))
  const compile = byLabel.get("incremental/compile"), pack = byLabel.get("incremental/package")
  assert.deepEqual(new Set(pack.dependsOn), new Set([compile.id, byLabel.get("incremental/assets").id]))
  assert.deepEqual(affected(run, compile.id), [pack.id])
  assert.equal(depths(run).get(pack.id), 1)
  assert.equal(run.partial, false)
})

test("a cache read names its producer, and an imported producer confirms the key", () => {
  const { runs } = readEvidence(toJsonl(cold) + toJsonl(warm))
  const [producer, reader] = runs, node = reader.nodes[0]
  assert.equal(runs.length, 2)
  assert.equal(node.producer.runId, "cold")
  assert.equal(producerOf(reader, runs, node.id).run, producer)
  assert.equal(producerOf(reader, [reader], node.id), undefined)
})

test("a changed key is traced to the changed dependency", () => {
  const { runs: [before, after] } = readEvidence(toJsonl(cold) + toJsonl(edited))
  const find = name => after.nodes.find(node => node.label === "incremental/" + name).id
  assert.deepEqual(change(after, before, find("compile")).causes, [])
  assert.deepEqual(change(after, before, find("package")).causes, [find("compile")])
  assert.equal(change(after, before, find("assets")).kind, "same")
})

test("a missing cache event makes a clean step unknown, never a hit or a replay", () => {
  const without = { ...warm, events: warm.events.filter(event => event.kind !== "flows.engine.cache-provenance") }
  const run = one(toJsonl(without))
  assert.equal(run.partial, true)
  assert.deepEqual(run.counts, { unknown: 3 })
})

test("durable replay is a clean step in a complete log with no cache event", () => {
  const events = warm.events.filter(event => event.kind !== "flows.engine.cache-provenance")
    .map((event, i) => ({ ...event, sequence: i }))
  assert.deepEqual(one(toJsonl({ events })).counts, { replay: 3 })
})

test("a refused record explains the invalidation", () => {
  const key = cold.events.find(event => event.payload.stepKeyDigests?.length).payload.stepKeyDigests[0]
  const events = cold.events.map(event => event.payload.keyDigest === key && event.payload.action === "recorded"
    ? { ...event, payload: { keyDigest: key, action: "expired", ttlMs: 10, ageMs: 25 } } : event)
  const node = one(toJsonl({ events })).nodes.find(item => item.key === key)
  assert.equal(node.state, "invalidated")
  assert.deepEqual(node.facts.find(([name]) => name === "Not reused"), ["Not reused", "Record expired · 25 ms old, limit 10 ms"])
})

test("recorded builds show hits, reruns and measured time only", () => {
  const { graphs } = readEvidence(recorded("graph"))
  const runs = ["cold", "warm", "edited"].map(name => withGraph(one(recorded(name)), graphs))
  assert.deepEqual(runs.map(run => run.counts), [{ ran: 3 }, { read: 3 }, { ran: 2, read: 1 }])
  const [first, second, third] = runs
  assert.deepEqual(third.nodes.find(node => node.id === "//:integration").dependsOn, ["//:api"])
  assert.deepEqual(affected(third, "//:api"), ["//:integration"])
  assert.deepEqual(change(third, second, "//:integration").causes, ["//:api"])
  assert.equal(Math.round(saved(second, runs, "//:api").ran), 311)
  assert.equal(saved(second, [second], "//:api"), undefined)
  assert.equal(saved(third, runs, "//:api"), undefined)
  assert.equal(first.graph, true)
})

test("a saved report keeps its commit and has no graph until one is imported", () => {
  const run = one(recorded("report"))
  assert.equal(run.revision, "1736fb3fb7f7")
  assert.equal(run.dirty, true)
  assert.equal(run.graph, false)
})

test("--plan edges point from dependency to dependent, graph edges the other way", () => {
  const targets = [{ label: "//:a" }, { label: "//:b" }]
  const plan = readEvidence(JSON.stringify({ verb: "build", targets, edges: [{ from: "//:a", to: "//:b" }] })).graphs[0]
  const graph = readEvidence(JSON.stringify({ format: "text", targets, edges: [{ from: "//:b", to: "//:a", kind: "data" }] })).graphs[0]
  assert.deepEqual(plan.edges, graph.edges)
})

test("a receipt's reason and plan are kept, and private paths and tokens are not", () => {
  const run = one(JSON.stringify({ version: 1, ok: true, counts: {},
    results: [{ label: "//:a", status: "ran", key: "k", durationMs: 3, notReused: "/Users/sam/repo/src/a.ts changed ghp_abcdefghijklmnopqrstuvwx" }],
    plan: { verb: "ci", pattern: "//...", targets: [{ label: "//:a", dependencies: [] }, { label: "//:b", dependencies: ["//:a"] }] } }))
  assert.equal(run.nodes[0].state, "invalidated")
  assert.deepEqual(run.nodes[0].facts[0], ["Not reused", "…/a.ts changed [redacted]"])
  assert.equal(run.nodes[1].state, "unknown")
  assert.deepEqual(run.nodes[1].dependsOn, ["//:a"])
})

test("anything else is refused with a reason", () => {
  for (const [raw, message] of [["", /empty/], ["{oops", /not Smithers/], ["{}", /no Smithers/], ['{"results":[]}', /no Smithers/]]) {
    assert.throws(() => readEvidence(raw), message)
  }
})

test("a dependency cycle still lays out", () => {
  const nodes = [{ id: "a", dependsOn: ["b"] }, { id: "b", dependsOn: ["a"] }]
  assert.equal(depths({ nodes }).size, 2)
})
