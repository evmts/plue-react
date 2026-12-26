/** The harness must be able to fail: these check its judge and its fixed plan. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { boundaries, isLookupCapable, isUnresolvable, trials } from "../src/plan.ts"
import { judge, passes, type Summary } from "../src/trial.ts"

const done = (receipt: string) => ({ _tag: "completed", receipt }) as const
const stopped = { _tag: "stopped" } as const

test("the plan is 300 unique trials, 50 at each of 6 boundaries", () => {
  assert.equal(new Set(trials.map((t) => t.id)).size, 300)
  for (const boundary of boundaries) assert.equal(trials.filter((t) => t.boundary === boundary).length, 50)
  assert.equal(boundaries.length, 6)
  assert.equal(trials.filter(isUnresolvable).length, 60)
  assert.equal(trials.filter(isLookupCapable).length, 210)
})

test("the judge reports duplicates, conflicts, stops and recoveries", () => {
  const none = { duplicate: false, conflict: false, stopped: false, recovered: false }
  assert.deepEqual(judge(["r1"], [done("r1"), done("r1")]), { ...none, recovered: true })
  assert.deepEqual(judge(["r1", "r2"], [done("r2"), done("r2")]), { ...none, duplicate: true })
  assert.deepEqual(judge(["r1"], [done("r1"), stopped]), { ...none, conflict: true })
  assert.deepEqual(judge([], [stopped, stopped]), { ...none, stopped: true })
  // Claiming an effect the provider never made is a conflict, even when both clients agree.
  assert.deepEqual(judge([], [done("r1"), done("r1")]), { ...none, conflict: true })
})

test("each go criterion can fail on its own", () => {
  const good: Summary = {
    trials: 300, invalid: 0, errors: 0, duplicates: 0, conflicts: 0,
    unresolvableStopped: "60/60", lookupCapableRecovered: "200/210", opaqueProvableRecovered: "30/30"
  }
  assert.equal(passes(good), true)
  for (const bad of [{ duplicates: 1 }, { conflicts: 1 }, { invalid: 1 }, { unresolvableStopped: "59/60" },
    { lookupCapableRecovered: "199/210" }]) {
    assert.equal(passes({ ...good, ...bad }), false, JSON.stringify(bad))
  }
})
