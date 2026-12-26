import { describe, expect, it } from "vitest"
import { createTelemetryCollector, telemetryFromEnvironment } from "../src/internal/RemoteCacheTelemetry.ts"

describe("remote cache operator reports", () => {
  const build = { target: "Build", label: "//pkg:build" }

  it("keeps disabled reports empty even when a caller records work", () => {
    for (const value of [undefined, "", "0", " False ", "OFF"]) {
      const lines: Array<string> = []
      const collector = createTelemetryCollector(
        telemetryFromEnvironment(value, (line) => lines.push(line)),
        "local-only"
      )
      collector.recordTargetOutcome({ ...build, outcome: "remote_hit", bytesDownloaded: 15 })
      collector.beginRemoteSpan()()
      collector.addLookupMs(10)
      collector.emitCloseSummary()
      expect(collector.snapshot()).toMatchObject({ activeRemoteWallTimeMs: 0, summedLookupTimeMs: 0, byTarget: [] })
      expect(lines).toEqual([])
    }
  })

  it("reports one JSON summary with distinct worker costs and zero defaults for missing measurements", () => {
    const lines: Array<string> = []
    const config = telemetryFromEnvironment(" Json ", (line) => lines.push(line))
    const collector = createTelemetryCollector(config, "undici-pool")
    const first = collector.beginRemoteSpan()
    const second = collector.beginRemoteSpan()
    first()
    first()
    collector.addLookupMs(7.125)
    collector.addPublishMs(6)
    collector.addBytes("downloaded", 128)
    collector.addAdaptiveSavingsMs(3)
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, -1, 0]) {
      collector.addLookupMs(invalid)
      collector.addPublishMs(invalid)
      collector.addBytes("downloaded", invalid)
      collector.addAdaptiveSavingsMs(invalid)
    }
    for (const outcome of ["remote_hit", "execution", "budget_exceeded", "adaptive_skip"] as const) {
      collector.recordTargetOutcome({ ...build, outcome })
    }
    const earlier = collector.snapshot()
    second()
    const remoteTime = collector.snapshot().activeRemoteWallTimeMs
    second()
    collector.recordTargetOutcome({ ...build, label: "//pkg:other", outcome: "remote_hit", durationMs: 4 })
    collector.emitCloseSummary()
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toMatchObject({
      kind: "smithers-cache-telemetry",
      transport: "undici-pool",
      activeRemoteWallTimeMs: remoteTime,
      summedLookupTimeMs: 7.13,
      summedPublishTimeMs: 6,
      bytes: { downloaded: 128 },
      estimatedMsSavedByAdaptive: 3,
      byTarget: [
        { label: "//pkg:other", restoreMs: 4 },
        {
          ...build,
          remoteHits: 1,
          adaptiveSkips: 1,
          budgetExceeded: 1,
          restoreMs: 0,
          observedExecutionMs: 0,
          bytesDownloaded: 0,
          estimatedMsSaved: 0
        }
      ]
    })
    expect(earlier.byTarget).toHaveLength(1)
    expect(earlier.activeRemoteWallTimeMs).toBeLessThanOrEqual(remoteTime)
  })

  it("shares the diagnostic line limit across slow restores and skips without losing the summary", () => {
    const lines: Array<string> = []
    const collector = createTelemetryCollector(
      telemetryFromEnvironment("on", (line) => lines.push(line)),
      "custom-fetch"
    )
    for (let i = 0; i < 13; i++) {
      collector.logSlowRestore(build.label, 13, 5)
      collector.logAdaptiveDecision("adaptive_skip", build.label, "slow metadata")
    }
    collector.logSlowRestore("//pkg:overflow", 17, 6)
    collector.emitCloseSummary()
    expect(lines).toHaveLength(26)
    expect(lines[0]).toContain("took 13ms")
    expect(lines[1]).toContain("skipped slow remote restore")
    expect(lines[24]).toBe(lines[0])
    expect(lines[25]).toContain("cache telemetry transport=custom-fetch")
  })
})
