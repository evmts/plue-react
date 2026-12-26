import assert from "node:assert/strict"
import { test } from "node:test"
import { classify, decide, percentile } from "./gate.mjs"

const row = (agents, p95 = 50, lateWrites = 0, extra = {}) => ({ agents, takeovers: 100, p95, lateWrites, valid: true, ...extra })
const rows = (p95, late) => [row(1), row(4), row(16, p95, late)]

test("nearest-rank percentiles return a measured sample and reject gaps", () => {
  assert.equal(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 0.95), 95)
  assert.equal(percentile([7], 0.95), 7)
  assert.throws(() => percentile([], 0.5))
  assert.throws(() => percentile([1, NaN], 0.5))
})

test("commits are classified by who had control and when the write was sent", () => {
  const issued = new Map([["before", 0], ["gap", 5], ["held", 8], ["stale", 9], ["fresh", 40]])
  const log = [["commit", 1, "before"], ["press", 10], ["commit", 11, "gap"], ["takeover", 12], ["commit", 13, "held"],
    ["press", 30], ["resume", 31], ["commit", 35, "stale"], ["commit", 45, "fresh"]].map(([type, t, id]) => ({ type, t, id }))
  assert.deepEqual(classify(log, issued), { held: ["held"], stale: ["stale"], gap: ["gap"], commits: 5 })
  assert.throws(() => classify([{ type: "commit", t: 1, id: "unknown" }], issued))
})

test("the gate follows the owner's rule at its boundaries", () => {
  assert.equal(decide(rows(200, 0)).verdict, "KILL")
  assert.equal(decide(rows(200.1, 0)).verdict, "PROTOTYPE_REQUIRED")
  assert.equal(decide(rows(50, 1)).verdict, "PROTOTYPE_REQUIRED")
  assert.equal(decide(rows(300, 0), rows(200, 0)).verdict, "GO")
  assert.equal(decide(rows(300, 0), rows(200.1, 0)).verdict, "KILL")
  assert.equal(decide(rows(300, 0), rows(100, 1)).verdict, "KILL")
  assert.equal(decide(rows(300, 0), [row(1), row(4, 216), row(16, 80)]).verdict, "KILL")
  // A late write at any level counts, not only at 16 agents.
  assert.equal(decide([row(1, 50, 1), row(4), row(16)]).verdict, "PROTOTYPE_REQUIRED")
})

test("short, missing or invalid runs never reach a verdict", () => {
  assert.equal(decide([row(1), row(4)]).verdict, "INCOMPLETE")
  assert.equal(decide([row(1), row(4), row(16, 50, 0, { takeovers: 99 })]).verdict, "INCOMPLETE")
  assert.equal(decide([row(1), row(4), row(16, 50, 0, { valid: false })]).verdict, "INCOMPLETE")
  assert.equal(decide(rows(300, 0), [row(16)]).verdict, "INCOMPLETE")
})
