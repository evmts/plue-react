import * as Scheduler from "@smthrs/targets/Scheduler"
import * as Schema from "effect/Schema"
import { describe, expect, it } from "vitest"
import { RunRecord } from "../../src/contract/RunRecord.vibe"
import { assign, fnv1a32, labelsOf, partition, Shard, shardOf } from "../../src/contract/Shard.vibe"

describe("shard limits", () => {
  it.each([0, -1, 2.5, Infinity, NaN])("rejects invalid count %s even for an empty plan", (count) => {
    expect(() => shardOf("test", count)).toThrow()
    expect(() => assign([], count, {})).toThrow()
    expect(() => labelsOf([], { count, index: 0 })).toThrow()
  })

  it.each([-1, 2, 3])("rejects index %i for two shards on input and in a persisted run", (index) => {
    const shard = { count: 2, index }
    expect(labelsOf(["a"], shard)).toEqual([])
    expect(Schema.is(Shard)(shard)).toBe(false)
    expect(Schema.is(RunRecord)({ ok: true, results: [], counts: { hit: 0, ran: 0, failed: 0, skipped: 0 }, shard }))
      .toBe(false)
  })

  it("needs balancing storage only for measured labels, even at the full 32-bit hash modulus", () => {
    const count = 2 ** 32
    expect(fnv1a32("a")).toBe(0xe40c292c)
    expect(shardOf("a", count)).toBe(fnv1a32("a"))
    expect([...assign([], count, {})]).toEqual([])
    expect([...assign(["a", "short", "long"], count, { short: 1, long: 9 })]).toEqual([
      ["long", 0],
      ["short", 1],
      ["a", 0xe40c292c]
    ])
  })
})

describe("shared build scheduling", () => {
  it("uses the planner's median for incomplete timings while the flat assign API hashes missing labels", () => {
    const labels = ["//:a", "//:b", "//:d"]
    const targets = labels.map((label) => ({ label, dependencies: [] }))
    const measured = new Map([["//:a", 10]])
    const plan = partition(targets, 2, measured)
    expect(plan.algorithm).toEqual("median-closure/v1")
    expect(plan.select(0).owned).toEqual(["//:a", "//:d"])
    expect(plan.select(1).owned).toEqual(["//:b"])
    expect(plan.owners).toEqual(Scheduler.partition(targets, 2, measured).owners)
    expect(assign(labels, 2, Object.fromEntries(measured)).get("//:d")).toBe(1)
    expect(partition(targets, 2).algorithm).toEqual("fnv1a32/v1")
  })

  it("keeps one owner for a shared prerequisite and runs it wherever needed", () => {
    const targets = [
      { label: "base", dependencies: [] },
      { label: "a", dependencies: ["base"] },
      { label: "b", dependencies: ["base"] }
    ]
    const measured = new Map([["a", 20], ["b", 10]])
    const plan = partition(targets, 2, measured)
    targets[2]!.dependencies.length = 0
    measured.clear()
    expect(plan.select(0)).toEqual({ owned: ["base", "a"], closure: new Set(["a", "base"]) })
    expect(plan.select(1)).toEqual({ owned: ["b"], closure: new Set(["b", "base"]) })
    expect(() => plan.select(2)).toThrow("Invalid shard index")
  })
})
