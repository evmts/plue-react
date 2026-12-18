import { strict as assert } from "node:assert"
import test from "node:test"
import { inspect } from "./cloud-watch.mjs"

const now = Date.now()
const report = { at: now, open: {} }
const run = { createdAt: new Date(now - 10000).toISOString(), status: "completed", conclusion: "success" }

test("absence of either independent heartbeat is actionable including clock skew", () => {
  for (const stale of [null, { ...report, at: now + 1 }, { ...report, at: now - 600000 }]) {
    assert.equal(inspect(stale, [run], null, now).issues, 1)
  }
  for (const runs of [[], [{ ...run, status: "in_progress" }], [{ ...run, conclusion: "failure" }],
    [{ ...run, createdAt: new Date(now - 600000).toISOString() }]]) {
    assert.equal(inspect(report, runs, null, now).issues, 1)
  }
  assert.equal(inspect(report, [{ ...run, status: "queued" }, run], null, now).issues, 0)
})

test("desktop handoff deduplicates stable outages, preserves worsening and never echoes findings", () => {
  const outage = { ...report, open: { "private-marker": now } }
  const first = inspect(outage, [run], null, now)
  assert.equal(first.changed, true)
  assert.ok(!JSON.stringify(first).includes("private-marker"))
  assert.equal(inspect(outage, [run], first, now).changed, false)
  const next = { ...outage, at: now + 1, worsened: ["mail/rejected"] }
  const worse = inspect(next, [run], first, now + 1)
  assert.equal(worse.changed, true)
  assert.equal(inspect(next, [run], worse, now + 2).changed, false)
  assert.equal(inspect(report, [run], worse, now + 2).changed, true)
})
