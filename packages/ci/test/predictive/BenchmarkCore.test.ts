import { describe, expect, it } from "vitest"
import {
  buildCertificationVerdict,
  evaluateAmbitiousGoals,
  evaluateHardGates,
  type GateEvaluationInput
} from "../../src/predictive/BenchmarkGates.ts"
import {
  auditChronology,
  emptyExclusionAccounting,
  emptyExclusionCounts,
  mergeExclusionAccounting,
  normalizeArchivedGhRuns,
  selectCorpusSubset
} from "../../src/predictive/BenchmarkNormalize.ts"
import {
  assertAllowedRepoText,
  containsForbiddenRepo,
  HARD_GATE_THRESHOLDS,
  parsePinnedCorpus,
  resolveRepoSlug,
  resolveRepoUrl
} from "../../src/predictive/BenchmarkSchema.ts"
import {
  bootstrapComputeReduction95,
  bootstrapSpeedupInterval95,
  empiricalPercentile,
  summarizeLatency,
  wilsonInterval95
} from "../../src/predictive/BenchmarkStats.ts"
import { parsePredictArgs } from "../../src/predictive/CliArgs.ts"

const hex40 = (ch: string) => ch.repeat(40)

describe("BenchmarkSchema corpus and safety validation", () => {
  it("validates pinned corpus, derives slugs/URLs and enforces ascending runIds", () => {
    const corpus = parsePinnedCorpus([
      {
        repo: "Effect-TS/effect",
        commit: hex40("a"),
        workflowId: 101,
        runIds: [10, 20, 30],
        fastSubset: true,
        notes: "Primary TS monorepo"
      },
      {
        repo: "wevm/viem",
        id: "viem-core",
        url: "https://github.com/wevm/viem.git",
        commit: hex40("b"),
        workflowId: 202,
        runIds: [1, 2]
      }
    ])
    expect(corpus).toHaveLength(2)
    expect(resolveRepoSlug(corpus[0]!)).toBe("Effect-TS__effect")
    expect(resolveRepoSlug(corpus[1]!)).toBe("viem-core")
    expect(resolveRepoUrl(corpus[0]!)).toBe("https://github.com/Effect-TS/effect.git")
    expect(resolveRepoUrl(corpus[1]!)).toBe("https://github.com/wevm/viem.git")
  })

  it("rejects forbidden eliza / @elizaos references across fields", () => {
    expect(containsForbiddenRepo("elizaOS/eliza")).toBe(true)
    expect(containsForbiddenRepo("@elizaos/core")).toBe(true)
    expect(containsForbiddenRepo("Effect-TS/effect")).toBe(false)
    expect(() => assertAllowedRepoText("elizaOS/plugin-foo", "repo")).toThrow(/Forbidden repository/)
    expect(() => parsePinnedCorpus([{ repo: "elizaOS/eliza", commit: hex40("a"), workflowId: 1, runIds: [1] }]))
      .toThrow(/Forbidden/)
    expect(() =>
      parsePinnedCorpus([{ repo: "acme/ts-app", id: "eliza-fork", commit: hex40("a"), workflowId: 1, runIds: [1] }])
    ).toThrow(/Forbidden/)
    expect(() =>
      parsePinnedCorpus([{
        repo: "acme/ts-app",
        notes: "uses @elizaos/core",
        commit: hex40("a"),
        workflowId: 1,
        runIds: [1]
      }])
    ).toThrow(/Forbidden/)
  })

  it("rejects invalid URLs, duplicate repos/slugs and non-monotonic runIds", () => {
    expect(() => resolveRepoUrl({ repo: "a/b", url: "not-a-url" })).toThrow(/Invalid repository URL/)
    expect(() => resolveRepoUrl({ repo: "a/b", url: "ssh://git@github.com/a/b.git" })).toThrow(/must use https/)
    expect(() => resolveRepoUrl({ repo: "a/b", url: "https://user:pass@github.com/a/b.git" })).toThrow(/credentials/)
    expect(() => resolveRepoUrl({ repo: "a/b", url: "https://github.com/a/b.git?token=1" })).toThrow(
      /query or fragment/
    )
    expect(() =>
      parsePinnedCorpus([
        { repo: "a/b", commit: hex40("a"), workflowId: 1, runIds: [1] },
        { repo: "a/b", commit: hex40("b"), workflowId: 2, runIds: [2] }
      ])
    ).toThrow(/Duplicate pinned repository/)
    expect(() =>
      parsePinnedCorpus([
        { repo: "a/b", id: "same", commit: hex40("a"), workflowId: 1, runIds: [1] },
        { repo: "c/d", id: "same", commit: hex40("b"), workflowId: 2, runIds: [2] }
      ])
    ).toThrow(/Duplicate repository slug/)
    expect(() => parsePinnedCorpus([{ repo: "a/b", commit: hex40("a"), workflowId: 1, runIds: [5, 5] }])).toThrow(
      /strictly ascending/
    )
  })
})

describe("BenchmarkNormalize archived GH runs, exclusions, subsets and chronology", () => {
  it("orders simultaneous runs independently of input order and balances their totals", () => {
    const run = (runId: number) => ({
      repo: "Effect-TS/effect",
      workflowId: 10,
      runId,
      runAttempt: 1,
      commit: hex40(runId === 9 ? "a" : "b"),
      status: "completed",
      conclusion: "success",
      createdAt: Date.UTC(2026, 10, 1),
      jobs: [{ jobId: runId, name: "Tests", status: "completed", conclusion: "success", durationMs: 10 }]
    } as const)
    // The normalized ID is textual. Its ordering breaks the tie before commit or input order.
    const batch = normalizeArchivedGhRuns([run(9), run(10)])
    expect(batch.observations.map((item) => item.runId)).toEqual(["10", "9"])
    expect(batch.observations).toEqual(normalizeArchivedGhRuns([run(10), run(9)]).observations)
    expect(mergeExclusionAccounting([batch.accounting, emptyExclusionAccounting(3)]))
      .toEqual(emptyExclusionAccounting(5))
  })

  it("excludes an ambiguous roster instead of counting parallel jobs as retries", () => {
    const run = {
      repo: "Effect-TS/effect",
      workflowId: 10,
      runId: 100,
      runAttempt: 1,
      commit: hex40("1"),
      status: "completed",
      conclusion: "failure",
      createdAt: Date.UTC(2026, 10, 1)
    }
    const passed = { jobId: 1, name: "Tests (linux)", status: "completed", conclusion: "success" }
    const failed = { ...passed, jobId: 2, name: "Tests-linux", conclusion: "failure" }
    const other = { ...passed, jobId: 3, name: "Build" }
    for (
      const jobs of [
        [passed, failed, other],
        [other, failed, passed],
        [passed, { ...failed, name: passed.name }, other],
        [{ ...passed, target: "//:unit" }, { ...failed, target: "//:unit" }, other]
      ]
    ) {
      const result = normalizeArchivedGhRuns([{ ...run, jobs }], { requireCompleteRoster: true })
      expect(result.observations).toEqual([])
      expect(result.accounting.accountingValid).toBe(true)
      expect(result.accounting.excludedByReason.pairing_mismatch).toBe(1)
      expect(result.accounting.excludedJobsByReason.pairing_mismatch).toBe(3)
    }

    const distinct = normalizeArchivedGhRuns([{
      ...run,
      jobs: [{ ...passed, target: "//:one" }, { ...failed, target: "//:two" }]
    }])
    expect(distinct.observations.map(({ target, failed }) => [target, failed])).toEqual([
      ["//:one", false],
      ["//:two", true]
    ])
    const filtered = normalizeArchivedGhRuns([{ ...run, jobs: [passed, failed, other] }], { ciJobs: [failed.name] })
    expect(filtered.observations[0]).toMatchObject({ failed: true, flaky: false })
    expect(filtered.accounting.excludedJobsByReason.skipped).toBe(2)
  })

  it("keeps critical flags and job name matches local when a target recurs", () => {
    const runs = ["Unit", "Guard", "Unit", "Unit"].map((name, index) => ({
      repo: "Effect-TS/effect",
      workflowId: 10,
      runId: index + 1,
      commit: hex40(String(index + 1)),
      status: "completed",
      conclusion: "success",
      createdAt: Date.UTC(2026, 10, 1) + index,
      jobs: [{
        jobId: index + 1,
        name,
        target: "//:unit",
        status: "completed",
        conclusion: "success",
        critical: index === 2
      }]
    }))
    const result = normalizeArchivedGhRuns(runs, { criticalTargets: ["Guard"] })
    expect(result.observations.map((item) => item.mandatory)).toEqual([undefined, true, true, undefined])
  })

  it("normalizes multi-attempt runs, detects flakes and accounts for every exclusion reason", () => {
    const baseAt = Date.UTC(2026, 10, 1, 12, 0, 0)
    const normalized = normalizeArchivedGhRuns(
      [
        // Valid run with retry detecting a flake on unit and persistent fail on critical security job
        {
          repo: "Effect-TS/effect",
          workflowId: 10,
          runId: 100,
          runAttempt: 1,
          commit: hex40("1"),
          baseCommit: hex40("0"),
          status: "completed",
          conclusion: "failure",
          createdAt: baseAt,
          updatedAt: baseAt + 10_000,
          changedFiles: ["packages/effect/src/Effect.ts"],
          changedLines: 15,
          jobs: [
            {
              jobId: 1,
              name: "Unit Tests",
              status: "completed",
              conclusion: "failure",
              startedAt: baseAt + 1000,
              completedAt: baseAt + 5000,
              project: "packages/effect"
            },
            {
              jobId: 2,
              name: "Security Check",
              status: "completed",
              conclusion: "failure",
              durationMs: 2500,
              target: "//packages/effect:security",
              critical: true
            },
            {
              jobId: 3,
              name: "Cancelled Job",
              status: "completed",
              conclusion: "cancelled"
            },
            {
              jobId: 4,
              name: "Skipped Job",
              status: "completed",
              conclusion: "skipped"
            },
            {
              jobId: 5,
              name: "Neutral Job",
              status: "completed",
              conclusion: "neutral"
            },
            {
              jobId: 6,
              name: "Action Req",
              status: "completed",
              conclusion: "action_required"
            },
            {
              jobId: 7,
              name: "Timed Out",
              status: "completed",
              conclusion: "timed_out"
            },
            {
              jobId: 8,
              name: "Startup Fail",
              status: "completed",
              conclusion: "startup_failure"
            },
            {
              jobId: 9,
              name: "Other Weird",
              status: "completed",
              conclusion: "stale"
            },
            {
              jobId: 10,
              name: "Outage Job",
              status: "completed",
              conclusion: "failure",
              isOutage: true
            },
            {
              jobId: 11,
              name: "Null Conc",
              status: "completed",
              conclusion: null
            },
            {
              jobId: 12,
              name: "Still Running",
              status: "in_progress",
              conclusion: null
            }
          ]
        },
        // Attempt 2 passes unit (making it flaky!) and fails security again
        {
          repo: "Effect-TS/effect",
          workflowId: 10,
          runId: 100,
          runAttempt: 2,
          commit: hex40("1"),
          status: "completed",
          conclusion: "failure",
          createdAt: baseAt,
          updatedAt: baseAt + 20_000,
          jobs: [
            {
              jobId: 21,
              name: "Unit Tests",
              status: "completed",
              conclusion: "success",
              startedAt: new Date(baseAt + 11_000).toISOString(),
              completedAt: new Date(baseAt + 16_000).toISOString(),
              project: "packages/effect"
            },
            {
              jobId: 22,
              name: "Security Check",
              status: "completed",
              conclusion: "failure",
              target: "//packages/effect:security"
            }
          ]
        },
        // Duplicate attempt 2
        {
          repo: "Effect-TS/effect",
          workflowId: 10,
          runId: 100,
          runAttempt: 2,
          commit: hex40("1"),
          status: "completed",
          conclusion: "failure",
          createdAt: baseAt,
          jobs: []
        },
        // Run with invalid commit
        {
          repo: "Effect-TS/effect",
          workflowId: 10,
          runId: 101,
          commit: "not-a-sha",
          status: "completed",
          conclusion: "success",
          createdAt: baseAt + 1000,
          jobs: []
        },
        // Run with invalid timestamp
        {
          repo: "Effect-TS/effect",
          workflowId: 10,
          runId: 102,
          commit: hex40("2"),
          status: "completed",
          conclusion: "success",
          createdAt: "invalid-date",
          jobs: []
        },
        // Cancelled run
        {
          repo: "Effect-TS/effect",
          workflowId: 10,
          runId: 103,
          commit: hex40("3"),
          status: "completed",
          conclusion: "cancelled",
          createdAt: baseAt + 3000,
          jobs: [{ jobId: 30, name: "test", status: "completed", conclusion: "success" }]
        },
        // Completed run with zero valid jobs
        {
          repo: "Effect-TS/effect",
          workflowId: 10,
          runId: 104,
          commit: hex40("4"),
          status: "completed",
          conclusion: "success",
          createdAt: baseAt + 4000,
          jobs: [{ jobId: 31, name: "   ", status: "completed", conclusion: "skipped" }]
        },
        // Root project job with sanitized empty name fallback and explicit target with root project
        {
          repo: "Effect-TS/effect",
          workflowId: 10,
          runId: 105,
          commit: hex40("5"),
          status: "completed",
          conclusion: "success",
          createdAt: baseAt + 5000,
          jobs: [
            { jobId: 40, name: "!!!", status: "completed", conclusion: "success" },
            { jobId: 41, name: "Root", status: "completed", conclusion: "success", target: "//:root-check" }
          ]
        }
      ],
      { ecosystem: "typescript", criticalTargets: ["*security*"], pinnedRunIds: [100, 105, 999] }
    )

    expect(normalized.accounting.accountingValid).toBe(false)
    expect(normalized.accounting.includedRuns).toBe(2)
    expect(normalized.accounting.excludedByReason.duplicate_attempt).toBe(1)
    expect(normalized.accounting.excludedByReason.missing_commit).toBe(1)
    expect(normalized.accounting.excludedByReason.incomplete).toBe(1)
    expect(normalized.accounting.excludedByReason.cancelled).toBe(1)
    expect(normalized.accounting.excludedByReason.missing_jobs).toBe(1)
    expect(normalized.missingPinnedRunIds).toEqual([999])

    const unitObs = normalized.observations.find((o) => o.target === "//packages/effect:unit-tests")!
    expect(unitObs.flaky).toBe(true)
    expect(unitObs.failed).toBe(false)
    expect(unitObs.attempts).toEqual([false, true])

    const secObs = normalized.observations.find((o) => o.target === "//packages/effect:security")!
    expect(secObs.failed).toBe(true)
    expect(secObs.flaky).toBe(false)
    expect(secObs.mandatory).toBe(true)

    const fallbackJob = normalized.observations.find((o) => o.target === "//:job")!
    expect(fallbackJob.project).toBe(".")
    expect(fallbackJob.durationMs).toBe(0)

    const merged = mergeExclusionAccounting([normalized.accounting, emptyExclusionAccounting(3)])
    expect(merged.accountingValid).toBe(false)
    expect(merged.includedRuns).toBe(5)
    expect(emptyExclusionCounts().outage).toBe(0)
  })

  it("deterministically selects fast vs full subsets and audits chronology", () => {
    const corpus = parsePinnedCorpus([
      { repo: "z/repo", commit: hex40("a"), workflowId: 1, runIds: [1, 2, 3, 4, 5] },
      { repo: "a/repo", id: "alpha", commit: hex40("b"), workflowId: 2, runIds: [10, 20, 30, 40], fastSubset: true },
      { repo: "m/repo", commit: hex40("c"), workflowId: 3, runIds: [7, 8] }
    ])
    const fast = selectCorpusSubset(corpus, { scope: "fast", maxFastRepos: 2, maxFastRunsPerRepo: 2 })
    expect(fast.entries.map((e) => e.repo)).toEqual(["a/repo"])
    expect(fast.entries[0]!.runIds).toEqual([10, 20])

    const untaggedCorpus = parsePinnedCorpus([
      { repo: "b/repo", commit: hex40("a"), workflowId: 1, runIds: [1, 2] },
      { repo: "a/repo", commit: hex40("b"), workflowId: 2, runIds: [3, 4] }
    ])
    const fastUntagged = selectCorpusSubset(untaggedCorpus, { scope: "fast", maxFastRepos: 1, maxFastRunsPerRepo: 5 })
    expect(fastUntagged.entries.map((e) => e.repo)).toEqual(["a/repo"])

    const fullFiltered = selectCorpusSubset(corpus, { scope: "full", onlyRepos: ["alpha"] })
    expect(fullFiltered.entries).toHaveLength(1)
    expect(() => selectCorpusSubset(corpus, { scope: "full", onlyRepos: ["missing/repo"] })).toThrow(/No repositories/)

    const chron = auditChronology([
      {
        commit: hex40("1"),
        at: 2000,
        completedAt: 5000,
        runId: "2",
        target: "//:t",
        project: ".",
        files: [],
        attempts: [true],
        failed: false,
        flaky: false,
        durationMs: 100,
        graphDistance: 0
      },
      {
        commit: hex40("2"),
        at: 1000,
        completedAt: 3000,
        runId: "1",
        target: "//:t",
        project: ".",
        files: [],
        attempts: [true],
        failed: false,
        flaky: false,
        durationMs: 100,
        graphDistance: 0
      }
    ])
    expect(chron.strictlyMonotonic).toBe(false)
    expect(chron.inversionsDetected).toBe(1)
    expect(chron.overlappingRunsBuffered).toBe(1)
  })
})

describe("BenchmarkStats and BenchmarkGates statistical and certification guards", () => {
  it("computes nearest-rank percentiles, Wilson 95% and seeded bootstrap intervals honestly", () => {
    expect(empiricalPercentile([], 0.5, 1)).toBeNull()
    expect(empiricalPercentile([1, 2, 3], 0.95, 20)).toBeNull()
    expect(summarizeLatency([]).p50Ms).toBeNull()
    const lat10 = summarizeLatency(Array.from({ length: 10 }, (_, i) => i + 1))
    expect(lat10.p50Ms).toBe(5)
    expect(lat10.p95Ms).toBeNull()
    expect(lat10.p99Ms).toBeNull()
    const lat100 = summarizeLatency(Array.from({ length: 100 }, (_, i) => i + 1))
    expect(lat100.p95Ms).toBe(95)
    expect(lat100.p99Ms).toBe(99)

    expect(wilsonInterval95(0, 0).point).toBeNull()
    const w = wilsonInterval95(4000, 4000)
    expect(w.point).toBe(1)
    expect(w.lower95!).toBeGreaterThan(0.999)

    expect(bootstrapSpeedupInterval95([], [], 0.5, 1).point).toBeNull()
    expect(bootstrapSpeedupInterval95([100], [0], 0.5, 1).point).toBeNull()
    const single = bootstrapSpeedupInterval95([100], [10], 0.5, 1)
    expect(single.point).toBe(10)
    expect(single.lower95).toBeNull()
    const multiA = bootstrapSpeedupInterval95([100, 120, 110], [10, 12, 11], 0.5, 42, 1, 200)
    const multiB = bootstrapSpeedupInterval95([100, 120, 110], [10, 12, 11], 0.5, 42, 1, 200)
    expect(multiA).toEqual(multiB)
    expect(multiA.point).toBeCloseTo(10, 5)

    expect(bootstrapComputeReduction95([], [], 1).point).toBeNull()
    expect(bootstrapComputeReduction95([0], [0], 1).point).toBeNull()
    expect(bootstrapComputeReduction95([100], [20], 1).point).toBeCloseTo(0.8, 5)
    const comp = bootstrapComputeReduction95([100, 200, 300], [20, 40, 60], 7, 200)
    expect(comp.point).toBeCloseTo(0.8, 5)
    expect(comp.lower95!).toBeCloseTo(0.8, 5)
  })

  it("enforces all eight hard gates, ambitious goal and non-certifying guards", () => {
    const passingInput: GateEvaluationInput = {
      mode: "fresh-paired",
      scope: "full",
      repositoriesEvaluated: 4,
      repositoriesWithAttributedRegressions: 4,
      maxSingleRepoRegressionShare: 0.35,
      allChronologyValid: true,
      allPairingValid: true,
      allAccountingValid: true,
      allFreshRealProvenance: true,
      firstActionableMedianSpeedup: {
        point: 14,
        lower95: 11.5,
        upper95: 17,
        method: "bootstrap-percentile-95",
        sampleSize: 40
      },
      firstActionableP95Speedup: {
        point: 7,
        lower95: 5.5,
        upper95: 9,
        method: "bootstrap-percentile-95",
        sampleSize: 40
      },
      actualRegressionRecall: wilsonInterval95(4500, 4500),
      criticalRegressionRecall: wilsonInterval95(12, 12),
      criticalSkips: 0,
      netComputeReduction: {
        point: 0.78,
        lower95: 0.73,
        upper95: 0.82,
        method: "bootstrap-percentile-95",
        sampleSize: 50
      },
      scoringLatency: summarizeLatency(Array.from({ length: 30 }, () => 12)),
      graphExtractionLatency: summarizeLatency(Array.from({ length: 30 }, () => 250)),
      greenMedianSpeedup: { point: 6.2, lower95: 5.4, upper95: 7.1, method: "bootstrap-percentile-95", sampleSize: 30 }
    }

    const passedGates = evaluateHardGates(passingInput)
    expect(passedGates.every((g) => g.status === "pass")).toBe(true)
    const passedGoals = evaluateAmbitiousGoals(passingInput)
    expect(passedGoals[0]!.status).toBe("pass")
    const certified = buildCertificationVerdict("fresh-paired", "full", passedGates)
    expect(certified.eligible).toBe(false)
    expect(certified.status).toBe("preview-only")
    expect(certified.liveRequiredChecksMandatory).toBe(true)
    expect(buildCertificationVerdict("fresh-paired", "full", passedGates.slice(0, 1)).eligible).toBe(false)
    expect(buildCertificationVerdict("fresh-paired", "full", passedGates.map(() => passedGates[0]!)).eligible).toBe(
      false
    )
    expect(certified.claimTier).toBe("preview-only")

    // Historical replay NEVER certifies even with identical strong numbers
    const histGates = evaluateHardGates({ ...passingInput, mode: "historical-replay" })
    expect(histGates.every((g) => g.status === "not-certifying-mode")).toBe(true)
    expect(evaluateAmbitiousGoals({ ...passingInput, mode: "historical-replay" })[0]!.status).toBe(
      "not-certifying-mode"
    )
    const histCert = buildCertificationVerdict("historical-replay", "full", histGates)
    expect(histCert.eligible).toBe(false)
    expect(histCert.liveRequiredChecksMandatory).toBe(true)
    expect(histCert.claimTier).toBe("preview-only")

    // Fast mode NEVER certifies
    const fastGates = evaluateHardGates({ ...passingInput, scope: "fast" })
    expect(fastGates.every((g) => g.status === "not-certifying-mode")).toBe(true)
    const fastCert = buildCertificationVerdict("fresh-paired", "fast", fastGates, ["docker unavailable"])
    expect(fastCert.eligible).toBe(false)

    // Unmeasured / underpowered / failing branches
    const weakInput: GateEvaluationInput = {
      mode: "fresh-paired",
      scope: "full",
      repositoriesEvaluated: 1,
      repositoriesWithAttributedRegressions: 1,
      maxSingleRepoRegressionShare: 0.9,
      allChronologyValid: false,
      allPairingValid: false,
      allAccountingValid: false,
      allFreshRealProvenance: false,
      firstActionableMedianSpeedup: {
        point: null,
        lower95: null,
        upper95: null,
        method: "bootstrap-percentile-95",
        sampleSize: 5
      },
      firstActionableP95Speedup: {
        point: 12,
        lower95: 4,
        upper95: 18,
        method: "bootstrap-percentile-95",
        sampleSize: 25
      },
      actualRegressionRecall: wilsonInterval95(5, 5), // point=1.0 but Wilson lower95 < 0.999 -> underpowered!
      criticalRegressionRecall: wilsonInterval95(0, 0), // unmeasured!
      criticalSkips: 0,
      netComputeReduction: {
        point: 0.75,
        lower95: 0.72,
        upper95: 0.78,
        method: "bootstrap-percentile-95",
        sampleSize: 5
      }, // n < 20 -> underpowered
      scoringLatency: summarizeLatency([5, 6, 7]), // n < 20 -> underpowered
      graphExtractionLatency: summarizeLatency(Array.from({ length: 25 }, () => 1500)), // >= 1000ms -> fail
      greenMedianSpeedup: { point: 2.1, lower95: 1.8, upper95: 2.4, method: "bootstrap-percentile-95", sampleSize: 25 }
    }
    const weakGates = evaluateHardGates(weakInput)
    const byId = new Map(weakGates.map((g) => [g.id, g.status]))
    expect(byId.get("first_actionable_regression_median_speedup")).toBe("underpowered")
    expect(byId.get("first_actionable_regression_p95_speedup")).toBe("underpowered")
    expect(byId.get("actual_regression_recall")).toBe("underpowered")
    expect(byId.get("critical_regression_recall")).toBe("unmeasured")
    expect(byId.get("net_compute_reduction")).toBe("underpowered")
    expect(byId.get("scoring_latency_p95_ms")).toBe("underpowered")
    expect(byId.get("graph_extraction_latency_p95_ms")).toBe("fail")
    expect(byId.get("multi_repo_independent_evidence")).toBe("not-certifying-mode")
    expect(
      evaluateHardGates({ ...weakInput, allFreshRealProvenance: true }).find((g) =>
        g.id === "multi_repo_independent_evidence"
      )?.status
    ).toBe("underpowered")
    expect(evaluateAmbitiousGoals(weakInput)[0]!.status).toBe("fail")

    // Critical skip & recall failure & unmeasured latency & unmeasured green & multi-repo dominance fail
    const failingInput: GateEvaluationInput = {
      ...passingInput,
      maxSingleRepoRegressionShare: 0.85,
      firstActionableMedianSpeedup: {
        point: 2.5,
        lower95: 2.0,
        upper95: 3.0,
        method: "bootstrap-percentile-95",
        sampleSize: 30
      },
      firstActionableP95Speedup: {
        point: null,
        lower95: null,
        upper95: null,
        method: "bootstrap-percentile-95",
        sampleSize: 0
      },
      criticalRegressionRecall: wilsonInterval95(9, 10),
      criticalSkips: 1,
      scoringLatency: summarizeLatency([]),
      graphExtractionLatency: summarizeLatency([]),
      greenMedianSpeedup: {
        point: null,
        lower95: null,
        upper95: null,
        method: "bootstrap-percentile-95",
        sampleSize: 0
      }
    }
    const failMap = new Map(evaluateHardGates(failingInput).map((g) => [g.id, g.status]))
    expect(failMap.get("first_actionable_regression_median_speedup")).toBe("fail")
    expect(failMap.get("first_actionable_regression_p95_speedup")).toBe("unmeasured")
    expect(failMap.get("critical_regression_recall")).toBe("fail")
    expect(failMap.get("scoring_latency_p95_ms")).toBe("unmeasured")
    expect(failMap.get("multi_repo_independent_evidence")).toBe("fail")
    expect(evaluateAmbitiousGoals(failingInput)[0]!.status).toBe("unmeasured")

    // Underpowered green goal
    const underGreen = evaluateAmbitiousGoals({
      ...passingInput,
      greenMedianSpeedup: { point: 6.0, lower95: 4.5, upper95: 7.5, method: "bootstrap-percentile-95", sampleSize: 25 }
    })
    expect(underGreen[0]!.status).toBe("underpowered")
    expect(HARD_GATE_THRESHOLDS.scoringLatencyP95Ms).toBe(100)
  })

  it("validates new predict CLI flags strictly", () => {
    const parsed = parsePredictArgs([
      "benchmark",
      "--corpus",
      "repos.json",
      "--scope",
      "fast",
      "--repos",
      "a/b, c/d",
      "--critical-targets",
      "**:security*",
      "--max-fast-repos",
      "2",
      "--max-fast-runs",
      "50",
      "--exclusions-out",
      "excl.json",
      "--json"
    ])
    expect(parsed.scope).toBe("fast")
    expect(parsed.repos).toEqual(["a/b", "c/d"])
    expect(parsed.criticalTargets).toEqual(["**:security*"])
    expect(parsed.maxFastRepos).toBe(2)
    expect(parsed.maxFastRuns).toBe(50)
    expect(parsed.exclusionsOut).toBe("excl.json")

    expect(() => parsePredictArgs(["benchmark", "--scope", "bad"])).toThrow(/Unknown scope/)
    expect(() => parsePredictArgs(["benchmark", "--max-fast-repos", "0"])).toThrow(/--max-fast-repos/)
    expect(() => parsePredictArgs(["benchmark", "--max-fast-runs", "1"])).toThrow(/--max-fast-runs/)
  })

  it("covers statistical boundary branches, invalid timestamps, overlapping chronology and null lower95 gate", () => {
    // Bootstrap resamples encountering zero denominators skip degenerate draws cleanly
    const spZero = bootstrapSpeedupInterval95([10, 20, 30], [0, 5, 10], 0.5, 42, 1, 60)
    expect(spZero.sampleSize).toBe(3)
    const compZero = bootstrapComputeReduction95([0, 10], [0, 5], 42, 30)
    expect(compZero.sampleSize).toBe(2)

    // Invalid timestamp & missing runAttempt ordering in normalizeArchivedGhRuns
    const norm = normalizeArchivedGhRuns([
      {
        repo: "a/b",
        workflowId: 1,
        runId: 1,
        commit: hex40("1"),
        status: "completed",
        conclusion: "success",
        createdAt: Number.NaN,
        jobs: []
      },
      {
        repo: "a/b",
        workflowId: 1,
        runId: 2,
        commit: hex40("2"),
        status: "completed",
        conclusion: "success",
        createdAt: "not-a-timestamp",
        jobs: []
      },
      {
        repo: "a/b",
        workflowId: 1,
        runId: 3,
        commit: hex40("3"),
        status: "completed",
        conclusion: "success",
        createdAt: 10_000,
        jobs: [{ jobId: 1, name: "unit", status: "completed", conclusion: "success", durationMs: 500 }]
      },
      {
        repo: "a/b",
        workflowId: 1,
        runId: 3,
        commit: hex40("3"),
        status: "completed",
        conclusion: "success",
        createdAt: 10_000,
        jobs: [{ jobId: 2, name: "unit", status: "completed", conclusion: "success", durationMs: 600 }]
      },
      {
        repo: "a/b",
        workflowId: 1,
        runId: 3,
        runAttempt: 2,
        commit: hex40("3"),
        status: "completed",
        conclusion: "success",
        createdAt: 10_000,
        jobs: [{ jobId: 3, name: "unit", status: "completed", conclusion: "success", durationMs: 600 }]
      }
    ])
    expect(norm.accounting.excludedByReason.incomplete).toBe(2)
    expect(norm.accounting.includedRuns).toBe(1)

    // Overlapping chronology where bucket B starts before bucket A completes
    const overlap = auditChronology([
      {
        commit: hex40("a"),
        at: 1000,
        completedAt: 5000,
        runId: "1",
        target: "//:t",
        project: ".",
        files: [],
        attempts: [true],
        failed: false,
        flaky: false,
        durationMs: 4000,
        graphDistance: -1
      },
      {
        commit: hex40("b"),
        at: 2000,
        completedAt: 4000,
        runId: "2",
        target: "//:t",
        project: ".",
        files: [],
        attempts: [true],
        failed: false,
        flaky: false,
        durationMs: 2000,
        graphDistance: -1
      }
    ])
    expect(overlap.overlappingRunsBuffered).toBe(1)

    // Gate with requireLower95=true and lower95=null hits formatNum(null) and null gap
    const nullLowerGates = evaluateHardGates({
      mode: "fresh-paired",
      scope: "full",
      repositoriesEvaluated: 3,
      repositoriesWithAttributedRegressions: 3,
      maxSingleRepoRegressionShare: 0.4,
      allChronologyValid: true,
      allPairingValid: true,
      allAccountingValid: true,
      allFreshRealProvenance: true,
      firstActionableMedianSpeedup: {
        point: 12,
        lower95: 10.5,
        upper95: 14,
        method: "bootstrap-percentile-95",
        sampleSize: 30
      },
      firstActionableP95Speedup: {
        point: 6,
        lower95: 5.2,
        upper95: 7,
        method: "bootstrap-percentile-95",
        sampleSize: 30
      },
      actualRegressionRecall: { point: 1.0, lower95: null, upper95: null, method: "wilson-95", sampleSize: 50 },
      criticalRegressionRecall: wilsonInterval95(5, 5),
      criticalSkips: 0,
      netComputeReduction: {
        point: 0.8,
        lower95: 0.75,
        upper95: 0.85,
        method: "bootstrap-percentile-95",
        sampleSize: 50
      },
      scoringLatency: summarizeLatency(Array.from({ length: 25 }, () => 5)),
      graphExtractionLatency: summarizeLatency(Array.from({ length: 25 }, () => 50)),
      greenMedianSpeedup: { point: 6, lower95: 5.5, upper95: 7, method: "bootstrap-percentile-95", sampleSize: 30 }
    })
    const recallGate = nullLowerGates.find((g) => g.id === "actual_regression_recall")!
    expect(recallGate.status).toBe("underpowered")
    expect(recallGate.gap).toBeNull()
    expect(recallGate.reason).toContain("unmeasured")
  })
})
