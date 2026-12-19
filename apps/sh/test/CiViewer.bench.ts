import assert from "node:assert/strict"
import { it } from "vitest"
import { progress } from "../src/protocol/CiProgress.ts"
import type { CiResult } from "../src/protocol/CiRun.ts"
import { fileRows, inputsFor, readIndex } from "../src/ui/CiFiles.ts"
import { adjacent, layout, previousWork, selectedResult } from "../src/ui/CiLayout.ts"

// Build fixtures and check outputs outside the measured loop. Keep the last
// timed value observable and check it too. No timing threshold on shared hosts.
function workload<T>(name: string, run: () => T, verify: (result: T) => void) {
  it(name, async ({ bench }) => {
    let result = run()
    verify(result)
    const { latency } = await bench(name, () => { result = run() }).run({ time: 250, warmupTime: 75, iterations: 10 })
    assert(latency.samplesCount >= 10 && Number.isFinite(latency.p99))
    console.log(JSON.stringify({ name, samples: latency.samplesCount, medianMs: latency.p50, p99Ms: latency.p99 }))
    verify(result)
  })
}

const list = <T>(length: number, f: (i: number) => T) => Array.from({ length }, (_, i) => f(i))
const label = (i: number) => "//pkg:job-" + i
const line = (row: unknown) => JSON.stringify(row) + "\n"
const check = (i: number, ...needs: string[]): CiResult => ({ label: label(i), needs, status: "waiting" })
const chain = list(2000, i => i ? check(i, label(i - 1)) : check(i))
const initial = line({ plan: chain })
const burst = list(4000, i => line({ label: label(i % 100), status: "running", durationMs: i })).join("")
const replacement = line({ plan: list(1000, i => ({ label: label(i), needs: [label(1700), label(1701)] })) })
const finish = line({ label: label(1999), status: "ran", durationMs: 780 })
const brokenTail = initial + "{\"status\":\n"

workload("journal • initial 2000-check plan", () => progress(initial), rows => {
  assert.equal(rows?.length, 2000)
  assert.deepEqual(rows?.at(-1), chain.at(-1))
})
workload("journal • coalesce 4000 timing updates", () => progress(burst), rows => {
  assert.equal(rows?.length, 100)
  assert.equal(rows?.[0]?.durationMs, 3900)
  assert.equal(rows?.at(-1)?.durationMs, 3999)
})
workload("journal • replace half of a loaded plan", () => progress(replacement, chain), rows => {
  assert.equal(rows?.filter(r => r.needs?.length === 2).length, 1000)
  assert.deepEqual(rows?.[1000], chain[1000])
})
workload("journal • append final delta to a full view", () => progress(finish, chain), rows => {
  assert.equal(rows?.length, 2000)
  assert.deepEqual(rows?.at(-1), { ...chain.at(-1), status: "ran", durationMs: 780 })
})
workload("journal • discard a corrupt last record", () => progress(brokenTail), rows => assert.equal(rows, undefined))

const backwards = [...chain].reverse()
const star = list(1500, i => i ? check(i, label(0)) : check(i))
const join = [...star, check(1500, ...star.slice(1).map(r => r.label))]
const bypass = list(700, i => i < 2 ? check(i) : check(i, label(i - 1), label(0)))
const duplicates = list(1000, i => i ? check(i, ...Array<string>(8).fill(label(0))) : check(0))
workload("graph • rank a reversed chain", () => layout(backwards, false), g => {
  assert.equal(g.nodes.at(-1)?.depth, 1999)
  assert.equal(g.edges.length, 1999)
})
workload("graph • parallel fan-out on a narrow screen", () => layout(star, true), g => {
  assert.equal(g.nodes.filter(n => n.depth === 1).length, 1499)
  assert.equal(g.edges.length, 1499)
})
workload("graph • shared result barrier", () => layout(join, false), g => {
  assert.equal(g.nodes.at(-1)?.depth, 2)
  assert.equal(g.edges.filter(e => e.to.label === label(1500)).length, 1499)
})
workload("graph • detour edges around intermediate cards", () => layout(bypass, true), g => {
  assert.equal(g.edges.filter(e => e.path.includes(" v8 ")).length, 697)
})
workload("graph • normalize duplicate prerequisites", () => layout(duplicates, false), g => {
  assert.equal(g.edges.length, 999)
  assert.equal(g.nodes.at(-1)?.depth, 1)
})

const nodes = layout(join, false).nodes
const hits: CiResult[] = chain.map((r, i) => ({ ...r, status: i % 2 ? "hit" : "ran", savedMs: i }))
const active: CiResult[] = [...hits.slice(0, -1), { label: label(1999), status: "running" }]
workload("keyboard • find the nearest of 1499 peers", () => adjacent(nodes, 0, "ArrowRight"),
  node => assert.equal(node?.r.label, label(750)))
workload("inspector • follow after the pinned row disappears", () => selectedResult(active, "gone"),
  row => assert.equal(row?.label, label(1999)))
workload("summary • aggregate measured hits among reruns", () => previousWork(hits),
  total => assert.equal(total, 1000000))

const index = chain.map((r, i) => ({
  label: r.label, dependencies: r.needs!, inputs: [{ path: "packages/" + i + "/src/index.ts" }, { path: "config.json" }],
}))
const raw = JSON.stringify(index.map(t => ({
  ...t, inputs: [
    ...t.inputs.map(input => ({ ...input, kind: "file" })),
    { kind: "glob", pattern: "src/**/*.ts", exclude: ["dist/**", "../other"] },
  ],
})))
const ring = index.map((t, i) => ({ ...t, dependencies: [label((i + 1) % index.length)] }))
const all = inputsFor(index, label(1999), true)!
const deep = list(300, i => ({ path: "root/" + "a/".repeat(i) + "spec.ts", owners: [] }))
const siblings = list(4000, i => ({ path: "src/" + i + ".ts", owners: [] }))
workload("files • decode mixed file and glob declarations", () => readIndex(raw), targets => {
  assert.equal(targets.length, 2000)
  assert.deepEqual(targets.at(-1)?.inputs[2]?.exclude, ["dist/**"])
})
workload("files • resolve a sharded check without transitive inputs", () => inputsFor(index, label(999) + "#spec", false),
  rows => assert.deepEqual(rows?.map(r => r.path), ["config.json", "packages/999/src/index.ts"]))
workload("files • aggregate shared owners through a deep closure", () => inputsFor(index, label(1999), true), rows => {
  assert.equal(rows?.length, 2001)
  assert.equal(rows?.[0]?.owners.length, 2000)
})
workload("files • traverse cyclic workspace declarations once", () => inputsFor(ring, label(0), true), rows => {
  assert.equal(rows?.length, 2001)
  assert.equal(new Set(rows?.[0]?.owners.map(o => o.label)).size, 2000)
})
workload("tree • compress package source directories", () => fileRows(all, [], false), rows => {
  assert.equal(rows.filter(r => r.name.endsWith("/src")).length, 2000)
  assert.equal(rows.filter(r => r.name === "index.ts").length, 2000)
})
workload("tree • expand deep search results", () => fileRows(deep, [], true), rows => {
  assert.equal(rows.filter(r => !r.count).length, 300)
  assert.equal(Math.max(...rows.map(r => r.depth)), 300)
})
workload("tree • hide a wide generated folder", () => fileRows(siblings, ["src/"], false), rows => {
  assert.equal(rows.length, 1)
  assert.equal(rows[0]?.count, 4000)
  assert.equal(rows[0]?.open, false)
})
