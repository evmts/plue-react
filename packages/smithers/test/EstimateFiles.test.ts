import type { Estimate } from "@smthrs/agent"
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { project, schedule } from "../agent/src/EstimateMonitor.ts"
import * as EstimateFiles from "../src/EstimateFiles.ts"

const makeDir = (): string => {
  const d = mkdtempSync(join(tmpdir(), "est-test-"))
  chmodSync(d, 0o700)
  return d
}

const key: Estimate.EstimateKey = { runId: "r1", launchId: "l1", attempt: 1 }

describe("EstimateFiles", () => {
  let dir: string
  beforeEach(() => {
    dir = makeDir()
  })
  afterEach(() => {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  })

  it("claim is exclusive", () => {
    const store = EstimateFiles.make(dir)
    const input: Estimate.ClaimInput = {
      key,
      startedAt: Date.now(),
      request: {} as Estimate.ClaimInput["request"],
      context: {} as Estimate.ClaimInput["context"],
      strategies: [],
      version: "1",
      timeoutMs: 5000,
      representation: "snapshot"
    }
    expect(store.claim(input)).toBe(true)
    expect(store.claim(input)).toBe(false)
    // second instance also fails
    const store2 = EstimateFiles.make(dir)
    expect(store2.claim(input)).toBe(false)
  })

  it("persists estimate, progress, outcome and reads back", () => {
    const store = EstimateFiles.make(dir)
    store.claim({
      key,
      startedAt: 1000,
      request: {} as never,
      context: {} as never,
      strategies: [],
      version: "1",
      timeoutMs: 5000,
      representation: "snapshot"
    })
    store.estimate({
      key,
      status: "available",
      values: [{ strategy: "s", unit: "turns", expected: 10, low: 5, high: 15 }]
    })
    store.progress({ key, at: 2000, actuals: { turns: 7 } })
    store.outcome({ key, at: 3000, status: "completed", actuals: { turns: 9 } })
    const entries = EstimateFiles.readAll(dir)
    expect(entries).toHaveLength(1)
  })

  it("files are 0600", () => {
    const store = EstimateFiles.make(dir)
    store.claim({
      key,
      startedAt: 1000,
      request: {} as never,
      context: {} as never,
      strategies: [],
      version: "1",
      timeoutMs: 5000,
      representation: "snapshot"
    })
    for (const f of readdirSync(dir)) {
      expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600)
    }
  })

  it("raw private replay retains prompt and request, projection omits secrets", () => {
    const store = EstimateFiles.make(dir)
    store.claim({
      key,
      startedAt: 1000,
      request: { system: "secret-req" } as never,
      context: { prompt: "secret-ctx" } as never,
      strategies: [],
      version: "1",
      timeoutMs: 5000,
      representation: "snapshot"
    })
    // Raw file retains private data
    const entries = EstimateFiles.readAll(dir)
    expect(entries).toHaveLength(1)
    const rawClaim = JSON.stringify(entries[0]!.claim)
    expect(rawClaim).toContain("secret-req")
    expect(rawClaim).toContain("secret-ctx")
    // Projection omits secrets
    const projected = project(entries, 2000)
    const projJson = JSON.stringify(projected)
    expect(projJson).not.toContain("secret-req")
    expect(projJson).not.toContain("secret-ctx")
  })

  it("wall_seconds overBy and overrun risk", () => {
    const store2 = EstimateFiles.make(dir)
    const k2: Estimate.EstimateKey = { runId: "r2", launchId: "l2", attempt: 1 }
    store2.claim({
      key: k2,
      startedAt: 0,
      request: {} as never,
      context: {} as never,
      strategies: [{ name: "s", unit: "wall_seconds" }],
      version: "1",
      timeoutMs: 10000,
      representation: "snapshot"
    })
    store2.estimate({
      key: k2,
      status: "available",
      values: [{ strategy: "s", unit: "wall_seconds", expected: 2, low: 1, high: 3 }]
    })
    store2.progress({ key: k2, at: 3000, actuals: { wall_seconds: 3 } })
    const entries2 = EstimateFiles.readAll(dir)
    const reports2 = project(entries2.filter((e) => e.claim.key.runId === "r2"), 3000)
    expect(reports2[0]!.estimates[0]!.overBy).toBe(1)
    expect(reports2[0]!.estimates[0]!.risk).toBe("overrun")
  })

  it("wall_seconds overrun with no progress yields unavailable", () => {
    const store = EstimateFiles.make(dir)
    store.claim({
      key,
      startedAt: 1000,
      request: {} as never,
      context: {} as never,
      strategies: [],
      version: "1",
      timeoutMs: 100,
      representation: "snapshot"
    })
    // No estimate, no progress, well past timeout
    const entries = EstimateFiles.readAll(dir)
    const reports = project(entries, 50000)
    expect(reports[0]!.estimateStatus).toBe("unavailable")
  })
})

describe("EstimateMonitor.project", () => {
  it("detects overrun", () => {
    const entries = [{
      claim: { key, startedAt: 1000 },
      estimate: {
        key,
        status: "available" as const,
        values: [{ strategy: "s", unit: "turns" as const, expected: 5, low: 3, high: 7 }]
      },
      progress: { key, at: 2000, actuals: { turns: 8 } }
    }]
    const reports = project(entries, 3000)
    expect(reports[0]!.estimates[0]!.risk).toBe("overrun")
    expect(reports[0]!.estimates[0]!.overBy).toBe(3)
  })

  it("stopped run shows status", () => {
    const entries = [{
      claim: { key, startedAt: 1000 },
      outcome: { key, at: 2000, status: "stopped" as const, actuals: {} }
    }]
    const reports = project(entries, 3000)
    expect(reports[0]!.status).toBe("stopped")
  })

  it("ranks overrunning first", () => {
    const k2: Estimate.EstimateKey = { runId: "r2", launchId: "l2", attempt: 1 }
    const entries = [
      {
        claim: { key: k2, startedAt: 1000 },
        estimate: {
          key: k2,
          status: "available" as const,
          values: [{ strategy: "s", unit: "turns" as const, expected: 10, low: 5, high: 15 }]
        },
        progress: { key: k2, at: 2000, actuals: { turns: 3 } }
      },
      {
        claim: { key, startedAt: 1000 },
        estimate: {
          key,
          status: "available" as const,
          values: [{ strategy: "s", unit: "turns" as const, expected: 5, low: 3, high: 7 }]
        },
        progress: { key, at: 2000, actuals: { turns: 8 } }
      }
    ]
    const reports = project(entries, 3000)
    expect(reports[0]!.key.runId).toBe("r1")
  })
})

describe("EstimateMonitor.schedule", () => {
  it("detects missed unclaimed", () => {
    const results = schedule([{ id: "a", expectedAt: 1000, graceMs: 500 }], 2000)
    expect(results[0]!.status).toBe("missed_unclaimed")
  })

  it("detects late start", () => {
    const results = schedule([{ id: "a", expectedAt: 1000, graceMs: 500, claimedAt: 1000, startedAt: 2000 }], 3000)
    expect(results[0]!.status).toBe("late_start")
  })

  it("detects recovered", () => {
    const results = schedule([{ id: "a", expectedAt: 1000, graceMs: 500, recoveryEvidence: "manual fix" }], 3000)
    expect(results[0]!.status).toBe("recovered")
  })

  it("claimed no start", () => {
    const results = schedule([{ id: "a", expectedAt: 1000, graceMs: 500, claimedAt: 1000 }], 2000)
    expect(results[0]!.status).toBe("claimed_no_start")
  })
})
