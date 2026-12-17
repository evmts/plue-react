import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import * as Scheduler from "../src/Scheduler.ts"

const target = (label: string, ...dependencies: Array<string>): Scheduler.Target => ({ label, dependencies })

describe("Scheduler", () => {
  it("assigns the full hash space sparsely and keeps every occurrence in plan order", () => {
    const count = 2 ** 32
    const index = 0xe40c292c
    expect(Scheduler.shardOf("a", count)).toBe(index)
    expect(Scheduler.labelsOf(["a", "b", "a"], { count, index })).toEqual(["a", "a"])
    expect(Schema.is(Scheduler.Shard)({ count, index })).toBe(true)
    expect(Schema.is(Scheduler.Shard)({ count, index: count })).toBe(false)
    const sparse = Scheduler.partition([target("a")], count)
    expect(sparse.algorithm).toBe("fnv1a32/v1")
    expect(sparse.select(index).owned).toEqual(["a"])
    expect(sparse.select(1).owned).toEqual([])
    expect(() => sparse.select(-1)).toThrow(RangeError)
    expect(() => sparse.select(0.1)).toThrow(RangeError)
    expect(() => sparse.select(count)).toThrow(RangeError)
    expect(() => Scheduler.partition([], 0)).toThrow()
    expect(() => Scheduler.split([], new Map(), count)).toThrow("At most")
  })

  it("handles sparse, nonpositive, fractional and overflow-size weights", () => {
    const labels = ["b", "a", "b", "c", "d"]
    const measured = { a: 0, b: -1, c: NaN }
    const assigned = Scheduler.assign(labels, 3, measured)
    expect([...assigned.keys()]).toEqual(["a", "b", "c", "d"])
    for (const [label, index] of assigned) expect(index).toBe(Scheduler.shardOf(label, 3))
    for (const tiny of [Number.MAX_VALUE, 0.125]) {
      const times = { a: Number.MAX_VALUE, b: Number.MAX_VALUE, c: tiny, d: tiny }
      expect([...Scheduler.assign(labels, 2, times).values()]).toEqual([0, 1, 0, 1])
    }
    expect([...Scheduler.assign(labels, 2, { a: 3, b: 2, c: 1, d: 1 }).values()]).toEqual([0, 1, 1, 0])
  })

  it("uses the lower median for unknown roots and orders ties by structural estimates and then label", () => {
    const roots = ["d", "a", "b", "c"]
    const measured = new Map([["a", 9], ["c", 3]])
    const estimates = new Map([["b", 4], ["c", 4], ["a", -1]])
    expect(Scheduler.orderLongestFirst(roots, measured, estimates)).toEqual(["a", "b", "c", "d"])
    expect(Scheduler.orderLongestFirst(roots, new Map(), estimates)).toEqual(["b", "c", "a", "d"])
    expect(Scheduler.split([...roots, "a"], measured, 2)).toEqual([["a"], ["d", "b", "c"]])
    expect(Scheduler.split(roots, measured, 2)).toEqual([["a"], ["d", "b", "c"]])
    expect(Scheduler.split(roots, new Map(), 3)).toEqual([["d", "a"], ["b"], ["c"]])
  })

  it("validates the whole graph before any machine runs", () => {
    expect(() => Scheduler.partition([target("a"), target("a")], 2)).toThrow("Duplicate target")
    expect(() => Scheduler.partition([target("a", "missing")], 2)).toThrow("Missing dependency")
    for (const value of [NaN, -1]) {
      expect(() => Scheduler.partition([target("a")], 2, new Map([["a", value]]))).toThrow("Invalid duration")
    }
  })

  it("charges a shared expensive toolchain only once per machine, while retaining its unique owner", () => {
    const targets = [
      target("tool"),
      target("lib", "tool"),
      target("b", "lib"),
      target("a", "lib"),
      target("c"),
      target("d")
    ]
    const measured = new Map([["tool", 30], ["a", 5], ["b", 5], ["c", 40], ["d", 20]])
    const plan = Scheduler.partition(targets, 2, measured)
    expect(plan.algorithm).toBe("median-closure/v1")
    expect(plan.select(1).owned).toEqual(["tool", "lib", "b", "a"])
    expect(plan.select(0).owned).toEqual(["c", "d"])
    expect(plan.owners.size).toBe(targets.length)
    const enormous = new Map(targets.map(({ label }) => [label, Number.MAX_VALUE]))
    expect(Scheduler.partition(targets, 2, enormous).owners.size).toBe(targets.length)
  })

  it("keeps both sides of cycles and falls back to flat placement on dense graphs", () => {
    const cycle = [target("a", "b"), target("b", "a")]
    for (const timings of [new Map([["a", 2]]), new Map<string, number>()]) {
      const plan = Scheduler.partition(cycle, 2, timings)
      expect(plan.select(0).closure).toEqual(new Set(["a", "b"]))
      expect(plan.select(1).closure).toEqual(new Set(["a", "b"]))
    }
    const libs = Array.from(
      { length: 100 },
      (_, index) => target("lib" + index, ...Array.from({ length: index }, (_, n) => "lib" + n))
    )
    const targets = [...libs, ...Array.from({ length: 200 }, (_, n) => target("test" + n, "lib99"))]
    const times = new Map([["test0", 50]])
    const selected = Scheduler.partition(targets, 2, times).select(0)
    expect(selected.owned).toEqual(Scheduler.split(targets.map(({ label }) => label), times, 2)[0])
  })
})
