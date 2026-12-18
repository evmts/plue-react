import { Schema } from "effect"
import { expect, it } from "vitest"
import { CiRun, type CiResult } from "../src/protocol/CiRun.ts"
import { adjacent, duration, layout, previousWork, selectedResult } from "../src/ui/CiLayout.ts"
import { inputsFor, fileRows, readIndex } from "../src/ui/CiFiles.ts"
import { endpoint } from "../src/ui/CiPage.ts"

it("only forwards run selectors and validates measured times", () => {
  expect(endpoint("?at=7&failure")).toBe("/api/ci/run")
  expect(endpoint("?sandboxId=cloud-1&requestId=x%2By&other=z")).toBe("/api/ci/run?sandboxId=cloud-1&requestId=x%2By")
  const run: CiRun = { id: "1", title: "Tests", status: "passed", durationMs: 100, results: [{ label: "a", status: "hit" }] }
  expect(Schema.decodeUnknownSync(CiRun)(run)).toEqual(run)
  expect(() => Schema.decodeUnknownSync(CiRun)({ ...run, durationMs: -1 })).toThrow()
  expect(() => Schema.decodeUnknownSync(CiRun)({ ...run, results: [{ label: "a", status: "hit", savedMs: Infinity }] })).toThrow()
})

it("distinguishes the duration of a cache lookup from previous work", () => {
  const hit = { label: "build", status: "hit" as const, durationMs: 123 }
  expect(previousWork([hit])).toBeUndefined()
  expect(previousWork([{ ...hit, savedMs: 0 }])).toBe(0)
  expect(previousWork([{ ...hit, savedMs: 300 }, { ...hit, savedMs: 700 }, { ...hit, status: "ran", savedMs: 1000 }])).toBe(1000)
  expect([0, 999, 3500, 60100, 187000].map(duration)).toEqual(["0ms", "999ms", "3.5s", "1m 0s", "3m 7s"])
})

const results: CiResult[] = [
  { label: "test", status: "waiting", needs: ["build", "types", "build"] },
  { label: "build", status: "running", needs: ["types"] },
  { label: "types", status: "hit", needs: ["schema"] },
]
it.each([false, true])("places only named dependencies, including late arrivals (vertical=%s)", vertical => {
  const { nodes, edges } = layout(results, vertical)
  expect(nodes.map(n => n.r.label)).toEqual(["types", "build", "test"])
  expect(edges.map(e => [e.from.label, e.to.label])).toEqual([["types", "build"], ["build", "test"], ["types", "test"]])
  expect(adjacent(nodes, 0, vertical ? "ArrowDown" : "ArrowRight")?.r.label).toBe("build")
  expect(adjacent(nodes, 2, vertical ? "ArrowUp" : "ArrowLeft")?.r.label).toBe("build")
  expect(adjacent(nodes, 1, "Home")?.r.label).toBe("types")
  expect(adjacent(nodes, 1, "End")?.r.label).toBe("test")
  expect(layout([...results, { label: "schema", status: "ran" }], vertical).edges).toHaveLength(4)
  expect(layout([{ label: "a", status: "ran" }, { label: "b", status: "ran" }], vertical).edges).toHaveLength(0)
  expect(layout([{ label: "a", needs: ["a"], status: "waiting" }], vertical).edges).toHaveLength(0)
})

it("follows an active check, prefers a failure and preserves a manual selection", () => {
  expect(selectedResult([], null)).toBeUndefined()
  expect(selectedResult(results, "missing")?.label).toBe("build")
  const failure: CiResult = { label: "lint", status: "failed" }
  expect(selectedResult([...results, failure], null)).toBe(failure)
  expect(selectedResult([...results, failure], "test")).toBe(results[0])
})

it("groups declared paths, follows dependencies once and distinguishes missing checks", () => {
  const index = readIndex(JSON.stringify([
    { label: "//:app", dependencies: ["//:lib", "//:missing"], inputs: [
      { kind: "file", path: "src/checkout/cart.ts" },
      { kind: "file", path: "../private" },
      { kind: "file", path: "/outside/workspace" },
      { kind: "glob", pattern: "test/**/*.ts", exclude: ["test/tmp/**"] },
    ] },
    { label: "//:lib", dependencies: ["//:app"], inputs: [
      { kind: "file", path: "src/checkout/cart.ts" }, { kind: "file", path: "src/shared/cart.ts" },
    ] },
    { label: "//:empty", dependencies: [], inputs: [] },
  ]))
  expect(inputsFor(index, "//:missing", true)).toBeUndefined()
  expect(inputsFor(index, "//:empty", true)).toEqual([])
  const direct = inputsFor(index, "//:app#test/cart.ts", false)!
  expect(direct.map(e => e.path)).toEqual(["src/checkout/cart.ts", "test/**/*.ts"])
  expect(direct[1]!.owners[0]!.input.exclude).toEqual(["test/tmp/**"])
  const all = inputsFor(index, "//:app", true)!
  expect(all).toHaveLength(3)
  expect(all[0]!.owners.map(o => o.label)).toEqual(["//:app", "//:lib"])
  expect(fileRows(all, [], false).filter(row => row.name === "cart.ts")).toHaveLength(2)
  expect(fileRows(all, ["src/"], false).filter(row => row.name === "cart.ts")).toHaveLength(0)
  expect(() => readIndex('[{"label":"//:broken"}]')).toThrow()
})
