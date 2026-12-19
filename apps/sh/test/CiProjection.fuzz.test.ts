import assert from "node:assert/strict"
import { it } from "vitest"
import { progress } from "../src/protocol/CiProgress.ts"
import type { CiResult } from "../src/protocol/CiRun.ts"
import { fileRows, inputsFor, readIndex, type InputIndex } from "../src/ui/CiFiles.ts"
import { adjacent, layout, previousWork, selectedResult } from "../src/ui/CiLayout.ts"

const seed = Number(process.env.EFFECT_FUZZ_SEED ?? 20261218)
const runs = Number(process.env.EFFECT_FUZZ_EXECUTIONS ?? 100)
assert(Number.isSafeInteger(seed) && Number.isSafeInteger(runs) && runs > 0)

type Draw = (limit: number) => number
function property(name: string, check: (draw: Draw) => void) {
  it(name, () => {
    for (let i = 0; i < runs; i++) {
      let state = Math.imul(seed + i, 0x9e3779b1) >>> 0
      try {
        check(limit => {
          state = (Math.imul(state, 1664525) + 1013904223) >>> 0
          return Math.floor(state / 2 ** 32 * limit)
        })
      } catch (cause) {
        throw new Error("Replay with EFFECT_FUZZ_SEED=" + (seed + i) + " EFFECT_FUZZ_EXECUTIONS=1", { cause })
      }
    }
  })
}

const list = <T>(length: number, f: (i: number) => T) => Array.from({ length }, (_, i) => f(i))
const label = (i: number) => "//pkg:task-" + i
const statuses = ["ran", "failed", "hit", "running", "skipped"] as const
const events = (draw: Draw) => list(10 + draw(60), () => ({
  label: label(draw(9)), status: statuses[draw(statuses.length)]!, durationMs: draw(100000),
}))
const lines = (rows: unknown[]) => rows.map(row => JSON.stringify(row) + "\n").join("")

property("incremental journal folding equals a single complete upload across event boundaries", draw => {
  const rows = events(draw)
  const cut = 1 + draw(rows.length - 1)
  const plan = { plan: rows.map(({ label }) => ({ label, needs: [label + ".gen"] })) }
  const first = progress(lines([plan, ...rows.slice(0, cut)]))
  assert.deepEqual(progress(lines(rows.slice(cut)), first), progress(lines([plan, ...rows])))
})

property("first observation orders rows and last observation supplies the measurements", draw => {
  const rows = events(draw)
  const expected = [...new Set(rows.map(r => r.label))].map(name => [...rows].reverse().find(r => r.label === name))
  assert.deepEqual(progress(lines(rows)), expected)
})

property("every incomplete line cut leaves exactly the preceding committed state", draw => {
  const rows = events(draw)
  const tail = JSON.stringify(rows.pop())
  const body = lines(rows)
  assert.deepEqual(progress(body + tail.slice(0, 1 + draw(tail.length))), progress(body))
})

property("unrecognized metadata cannot change displayed rows", draw => {
  const rows = events(draw)
  const extra = rows.map(row => ({ ...row, reason: "trace " + draw(500), needs: [label(draw(4))], savedMs: draw(300) }))
  assert.deepEqual(progress(lines(extra)), progress(lines(rows)))
})

property("a malformed dependency invalidates the entire plan at any position", draw => {
  const plan = events(draw).map(({ label }) => ({ label, needs: [label] }))
  plan[draw(plan.length)]!.needs.push(label(draw(9)) + [" ", ":", "\n!", "?", "#"][draw(5)])
  assert.equal(progress(lines([{ plan }])), undefined)
})

property("edge admission tracks the actual effective plan after mixed replacements and omissions", draw => {
  const old = 4000 + draw(4193)
  const replacement = draw(2) ? draw(8193) : undefined
  const remaining = 8192 - (replacement ?? old)
  const count = remaining + draw(2)
  const needs = (n: number) => Array(n).fill("//:x")
  const plan = [{ label: label(0), needs: needs(old) },
    { label: label(0), needs: replacement === undefined ? undefined : needs(replacement) },
    { label: label(1), needs: needs(count) }]
  const rows = progress(lines([{ plan }]))
  if (count > remaining) assert.equal(rows, undefined)
  else assert.deepEqual(rows?.map(r => r.needs?.length), [replacement ?? old, count])
})

function graph(draw: Draw): CiResult[] {
  const rows = list(5 + draw(25), i => ({
    label: label(i), needs: list(draw(6), () => label(i ? draw(i) : 99)),
    status: statuses[draw(statuses.length)]!, savedMs: draw(10000),
  }))
  for (let i = rows.length - 1; i > 0; i--) {
    const j = draw(i + 1)
    ;[rows[i], rows[j]] = [rows[j]!, rows[i]!]
  }
  return rows
}

property("ranks equal the longest known prerequisite chain independent of arrival order", draw => {
  const rows = graph(draw)
  const distance = new Map(rows.map(r => [r.label, 0]))
  // Relax all known edges; a DAG of n nodes has at most n-1 edges in a path.
  for (let pass = 1; pass < rows.length; pass++) for (const row of rows) {
    for (const n of row.needs!) distance.set(row.label, Math.max(distance.get(row.label)!, (distance.get(n) ?? -1) + 1))
  }
  const nodes = layout(rows, !!draw(2)).nodes
  assert.deepEqual(new Map(nodes.map(n => [n.r.label, n.depth])), distance)
})

property("rendered wires are the simple induced graph on known labels", draw => {
  const rows = graph(draw)
  const pairs = rows.flatMap(a => rows.filter(b => b.needs!.includes(a.label)).map(b => a.label + ">" + b.label))
  const actual = layout(rows, !!draw(2)).edges.map(e => e.from.label + ">" + e.to.label)
  assert.deepEqual(actual.sort(), pairs.sort())
})

property("rotating a graph preserves visual rank and lane order", draw => {
  const rows = graph(draw)
  const wide = layout(rows, false).nodes.sort((a, b) => a.x - b.x || a.y - b.y)
  const tall = layout(rows, true).nodes.sort((a, b) => a.y - b.y || a.x - b.x)
  assert.deepEqual(wide.map(n => n.r.label), tall.map(n => n.r.label))
})

property("keyboard movement chooses a minimal weighted distance in the requested half plane", draw => {
  const nodes = layout(graph(draw), !!draw(2)).nodes
  const i = draw(nodes.length), start = nodes[i]!
  const key = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"][draw(4)]!
  const score = (node: typeof start) => {
    const x = node.x - start.x, y = node.y - start.y
    const delta = key === "ArrowLeft" ? -x : key === "ArrowRight" ? x : key === "ArrowUp" ? -y : y
    return delta <= 0 ? Infinity : 2 * (Math.abs(x) + Math.abs(y)) - delta
  }
  const result = adjacent(nodes, i, key)
  assert.equal(result ? score(result) : Infinity, Math.min(...nodes.map(score)))
  if (result) assert(Number.isFinite(score(result)))
})

property("automatic selection obeys priority and falls back to the final settled row", draw => {
  const rows: CiResult[] = graph(draw).map(r => draw(5) ? r : { ...r, status: "waiting" })
  const priority = { failed: 3, running: 2, waiting: 1, hit: 0, ran: 0, skipped: 0 }
  const max = Math.max(...rows.map(r => priority[r.status]))
  const expected = max ? rows.find(r => priority[r.status] === max) : rows.at(-1)
  assert.equal(selectedResult(rows, "absent"), expected)
})

property("previous work is additive across partitions and unknown when unmeasured", draw => {
  const rows = graph(draw)
  const halves = [rows.slice(0, 3), rows.slice(3)]
  const hits = rows.filter(r => r.status === "hit")
  const total = hits.reduce((n, r) => n + r.savedMs!, 0)
  assert.equal(previousWork(rows), hits.length ? total : undefined)
  assert.equal(halves.reduce((sum, part) => sum + (previousWork(part) ?? 0), 0), total)
})

property("output ports exist exactly where at least one known consumer names the card", draw => {
  const rows = graph(draw)
  for (const node of layout(rows, !!draw(2)).nodes) {
    assert.equal(node.hasOutput, rows.some(r => r.needs!.includes(node.r.label)))
  }
})

function index(draw: Draw): InputIndex {
  const count = 4 + draw(12)
  return list(count, i => ({
    label: label(i), dependencies: list(draw(6), () => label(draw(count + 1))),
    inputs: list(1 + draw(6), () => ({ path: "root" + draw(3) + "/src/" + draw(3) + "/file" + draw(8) })),
  }))
}

property("ownership is exactly the fixed point of reachable declarations, including cycles", draw => {
  const targets = index(draw)
  const reachable = new Set([label(0)])
  for (let i = 0; i < targets.length; i++) {
    for (const target of targets) if (reachable.has(target.label)) {
      for (const dep of target.dependencies) reachable.add(dep)
    }
  }
  const expected = targets.filter(t => reachable.has(t.label)).flatMap(t => t.inputs.map(i => [i.path, t.label]))
  const entries = inputsFor(targets, label(0), true)!
  assert.deepEqual(entries.flatMap(e => e.owners.map(o => [e.path, o.label])).sort(), expected.sort())
})

property("direct path sets ignore dependency graph rewrites and index order", draw => {
  const targets = index(draw)
  const expected = new Set(targets[0]!.inputs.map(i => i.path))
  const entries = inputsFor([...targets].reverse(), label(0), false)!
  assert.equal(entries.length, expected.size)
  assert.deepEqual(new Set(entries.map(e => e.path)), expected)
})

property("fully expanded trees preserve every unique path once", draw => {
  const entries = inputsFor(index(draw), label(0), true)!
  const leaves = fileRows(entries, [], true).filter(r => !r.count)
  assert.deepEqual(leaves.map(r => r.path).sort(), entries.map(e => e.path).sort())
})

property("directory totals count descendant paths independently of disclosure state", draw => {
  const entries = inputsFor(index(draw), label(0), true)!
  const toggles = fileRows(entries, [], true).filter(r => r.count && draw(2)).map(r => r.path)
  for (const row of fileRows(entries, toggles, false)) {
    if (row.count) assert.equal(row.count, entries.filter(e => e.path.startsWith(row.path)).length)
  }
})

property("collapsing a folder removes precisely its descendants without changing unrelated rows", draw => {
  const entries = inputsFor(index(draw), label(0), true)!
  const all = fileRows(entries, [], true)
  const dirs = all.filter(r => r.count)
  const path = dirs[draw(dirs.length)]!.path
  const collapsed = fileRows(entries, [path], true)
  assert.deepEqual(collapsed, all.filter(r => r.path === path || !r.path.startsWith(path))
    .map(r => r.path === path ? { ...r, open: false } : r))
})

property("merged folder names reconstruct the original paths by following depth changes", draw => {
  const entries = inputsFor(index(draw), label(0), true)!
  const stack: string[] = []
  for (const row of fileRows(entries, [], true)) {
    stack.length = row.depth
    stack.push(row.name)
    assert.equal(stack.join("/") + (row.count ? "/" : ""), row.path)
  }
})

property("invalid relative segments are discarded without discarding valid sibling inputs", draw => {
  const paths = list(20, i => "src/" + i + "/file.ts")
  const inputs = paths.flatMap(path => [
    { kind: "file", path },
    { kind: "file", path: path.replace("src/", "src/" + ["", ".", "..", "bad\\name", "x:y", "x\t"][draw(6)] + "/") },
  ])
  const result = readIndex(JSON.stringify([{ label: label(0), dependencies: [], inputs }]))
  assert.deepEqual(result[0]!.inputs.map(input => input.path), paths)
})
