import { describe, expect, it } from "vitest"
import type { EstimateKey, EstimateRecord } from "../src/Estimate.ts"
import { project, schedule } from "../src/EstimateMonitor.ts"

const key: EstimateKey = { runId: "job", launchId: "launch", attempt: 1 }
const claim = { key, startedAt: 1_000 }
const estimate: EstimateRecord = {
  key,
  status: "available",
  values: [
    { strategy: "duration", unit: "wall_seconds", expected: 5, low: 2, high: 6 },
    { strategy: "calls", unit: "turns", expected: 5, low: 2, high: 10 },
    { strategy: "usage", unit: "tokens", expected: 10, low: 2, high: 10 }
  ]
}

describe("estimate monitor", () => {
  it("prioritizes running overruns and freezes completed measurements at the outcome", () => {
    const progress = { key, at: 2_000, actuals: { turns: 6, tokens: 9 } }
    const running = { claim, estimate, progress }
    const other = { ...key, runId: "previous" }
    const completed = {
      claim: { ...claim, key: other },
      estimate: { ...estimate, key: other },
      progress: { ...progress, key: other },
      outcome: { key: other, status: "completed" as const, at: 3_000, actuals: { turns: 5 } }
    }
    const [active, done] = project([completed, running], 6_000)
    expect(active).toMatchObject({
      status: "running",
      elapsed: 5_000,
      estimates: [
        { actual: 5, remaining: 0, overBy: null, risk: "warning" },
        { actual: 6, remaining: null, overBy: 1, risk: "overrun" },
        { actual: 9, remaining: 1, overBy: null, risk: "warning" }
      ]
    })
    expect(done).toMatchObject({
      status: "completed",
      elapsed: 2_000,
      estimates: [
        { actual: 2, remaining: 3, risk: "ok" },
        { actual: 5, remaining: 0, risk: "ok" },
        { actual: null, remaining: null, overBy: null, risk: "unknown" }
      ]
    })
    expect(project([running, completed], 6_000)).toEqual([active, done])
  })

  it("reports a pending prediction through the exact deadline and preserves explicit timeouts", () => {
    const rows = project([
      { claim },
      { claim: { ...claim, timeoutMs: 999 } },
      { claim: { ...claim, timeoutMs: 1000 } },
      { claim, estimate: { key, status: "timeout", values: [] } }
    ], 2_000)
    expect(rows.map((row) => row.estimateStatus)).toEqual(["unavailable", "unavailable", "pending", "timeout"])
    expect(rows.flatMap((row) => row.estimates)).toEqual([])
  })

  it("distinguishes late starts from missing claims and preserves recovery evidence", () => {
    const job = { id: "job", expectedAt: 100, graceMs: 10 }
    const recovered = { ...job, claimedAt: 102, lastVerifiedAt: 111, recoveryEvidence: "owner-retry" }
    expect(schedule([job], 99)[0]?.status).toBe("upcoming")
    expect(schedule([job], 110)[0]?.status).toBe("due")
    expect(schedule([job, { ...job, startedAt: 110 }, { ...job, startedAt: 111 }, recovered], 111)).toMatchObject([
      { status: "missed_unclaimed" },
      { status: "on_time", startedAt: 110 },
      { status: "late_start", startedAt: 111 },
      { ...recovered, status: "recovered", startStatus: "claimed_no_start" }
    ])
  })
})
