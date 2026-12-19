import { expect, it } from "vitest"
import { maxProgressBytes, progress } from "../src/protocol/CiProgress.ts"
import { fileRows, inputsFor, readIndex } from "../src/ui/CiFiles.ts"
import { adjacent, layout } from "../src/ui/CiLayout.ts"

const label = "//web:build"
const running = { label, status: "running" }
const journal = (...events: unknown[]) => events.map(event => JSON.stringify(event) + "\n").join("")
const plan = (needs: string[]) => ({ plan: [{ label, needs }] })

it("ignores even parseable events until the writer commits the newline", () => {
  expect(progress(journal(running) + JSON.stringify({ label, status: "failed" }))).toEqual([running])
})

it("rejects the whole batch on a malformed completed record without altering prior rows", () => {
  const initial = progress(journal(running))!
  expect(progress(journal({ label, status: "hit" }) + "{\n", initial)).toBeUndefined()
  expect(initial).toEqual([running])
})

it("attaches a late plan without rolling a finished check back to waiting", () => {
  const hit = { label, status: "hit", durationMs: 0 }
  expect(progress(journal(hit, plan(["//:lib"])))).toEqual([{ ...hit, needs: ["//:lib"] }])
})

it("keeps edges charged when a repeated plan omits needs", () => {
  const full = plan(Array(8192).fill("//:lib"))
  expect(progress(journal(full, { plan: [{ label }, { label: "//:release", needs: [label] }] }))).toBeUndefined()
})

it("returns capacity when an explicit empty replan removes dependencies", () => {
  const needs = Array(8192).fill("//:lib")
  const rows = progress(journal(plan(needs), plan([]), { plan: [{ label: "//:other", needs }] }))
  expect(rows?.map(r => r.needs?.length)).toEqual([0, 8192])
})

it("accepts updates at capacity but refuses a new unscheduled check", () => {
  const rows = progress(journal({ plan: Array.from({ length: 2000 }, (_, i) => ({ label: "//:" + i })) }))!
  expect(progress(journal({ ...running, label: "//:1999" }), rows)?.at(-1)?.status).toBe("running")
  expect(progress(journal(running), rows)).toBeUndefined()
})

it("applies the journal cap before discarding a trailing partial line", () => {
  const exact = journal(running).padEnd(maxProgressBytes, " ")
  expect(progress(exact)).toEqual([running])
  expect(progress(exact + "{")).toBeUndefined()
})

it("retains only recognized diagnostic fields even on skipped checks", () => {
  const row = { label, status: "skipped", reason: "Upstream check failed" }
  expect(progress(journal({ ...row, output: "trace", savedMs: 750, needs: ["//:foo"] }))).toEqual([row])
})

it("keeps a valid duration when a later event supplies an out-of-range measurement", () => {
  expect(progress(journal({ ...running, durationMs: 86400000 }, { label, status: "ran", durationMs: 86400001 })))
    .toEqual([{ label, status: "ran", durationMs: 86400000 }])
})

it("does not let a status update inject the plan-only waiting state", () => {
  expect(progress(journal(running, { label, status: "waiting" }))).toBeUndefined()
})

const target = (name: string, ...paths: string[]) => ({
  label: name, dependencies: [], inputs: paths.map(path => ({ kind: "file", path })),
})
const read = (...targets: unknown[]) => readIndex(JSON.stringify(targets))

it("rejects duplicate owners instead of silently shadowing the first declaration", () => {
  expect(() => read(target(label, "first"), target(label, "second"))).toThrow("Invalid target")
})

it("uses the exact check index before falling back to its parent target", () => {
  const shard = label + "#spec"
  const index = read(target(label, "all"), target(shard, "only"))
  expect(inputsFor(index, shard, true)?.map(e => e.path)).toEqual(["only"])
})

it("sanitizes exclusions separately from the glob and drops malformed lists", () => {
  const glob = { kind: "glob", pattern: "src/**" }
  const index = read({ ...target(label), inputs: [
    { ...glob, exclude: ["out/**", "./bad", "tmp//test", "C:/data"] }, { ...glob, exclude: "all" },
  ] })
  expect(index[0]!.inputs.map(input => input.exclude)).toEqual([["out/**"], []])
})

it("retains both matching declarations from one owner when their exclusions differ", () => {
  const index = read({ ...target(label), inputs: ["a", "b"].map(path => ({ kind: "glob", pattern: "**", exclude: [path] })) })
  expect(inputsFor(index, label, false)?.[0]?.owners.map(o => o.input.exclude)).toEqual([["a"], ["b"]])
})

it("collapses only the common chain, keeping a sibling file beside the nested folder", () => {
  const entries = inputsFor(read(target(label, "a/b/c/x", "a/b/y")), label, false)!
  expect(fileRows(entries, [], false).map(r => [r.name, r.depth, r.count]))
    .toEqual([["a/b", 0, 2], ["c", 1, 1], ["x", 2, 0], ["y", 1, 0]])
})

it("opens deep matches while searching and honors an explicit collapse", () => {
  const entries = inputsFor(read(target(label, "a/x", "a/b/y", "a/b/c/z")), label, false)!
  const names = (search: boolean, toggled: string[]) => fileRows(entries, toggled, search).map(r => r.name)
  expect(names(false, [])).not.toContain("z")
  expect(names(true, [])).toContain("z")
  expect(names(true, ["a/b/c/"])).not.toContain("z")
})

const check = (label: string, ...needs: string[]) => ({ label, needs, status: "waiting" as const })

it("keeps independent ranks intact when a disconnected cycle arrives", () => {
  const graph = layout([check("a", "b"), check("b", "a"), check("c"), check("d", "c")], false)
  expect(graph.nodes.map(n => n.r.label)).toEqual(["a", "b", "c", "d"])
  expect(graph.edges.map(e => e.to.label)).toEqual(["d"])
})

it("draws a long dependency outside the intermediate card band", () => {
  const graph = layout([check("a"), check("b", "a"), check("c", "a", "b")], true)
  const bypass = graph.edges.find(e => e.from.label === "a" && e.to.label === "c")
  expect(bypass?.path).toContain("H" + (graph.xMax + 4) + " ")
})

it("resolves equal keyboard distances in stable plan order", () => {
  const { nodes } = layout([check("root"), check("first", "root"), check("second", "root")], false)
  expect(adjacent(nodes, 0, "ArrowRight")?.r.label).toBe("first")
})

it("does not wrap past the last lane to a card directly behind it", () => {
  const { nodes } = layout([check("a"), check("b"), check("c", "a")], false)
  expect(adjacent(nodes, 1, "ArrowDown")).toBeUndefined()
})
