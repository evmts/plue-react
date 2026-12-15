import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { afterEach, describe, expect, it } from "vitest"
import { buildBenchmarkReport } from "../../src/predictive/BenchmarkAggregate.ts"
import {
  compareBenchmarkReportFiles,
  convertGhRunsFile,
  parseArchivedGhRunsJsonl,
  readPinnedRuns,
  runHistoricalCorpusBenchmark
} from "../../src/predictive/BenchmarkCli.ts"
import { blockedRepoBenchmarkBundle, evaluateFreshPairedRepoBenchmark } from "../../src/predictive/BenchmarkFresh.ts"
import { evaluateHistoricalRepoBenchmark } from "../../src/predictive/BenchmarkHistorical.ts"
import { emptyExclusionAccounting } from "../../src/predictive/BenchmarkNormalize.ts"
import {
  compareBenchmarkReports,
  renderBenchmarkComparison,
  renderBenchmarkReport
} from "../../src/predictive/BenchmarkReport.ts"
import {
  type ArchivedGhRun,
  type FreshPairedCommitRecord,
  type PairingResourceProfile,
  type PinnedRepoEntry
} from "../../src/predictive/BenchmarkSchema.ts"
import { predict } from "../../src/predictive/Cli.vibe"
import type { PredictiveObservation } from "../../src/predictive/Contract.ts"
import { defaultPredictiveConfig } from "../../src/predictive/Rules.ts"

const hex40 = (n: number) => n.toString(16).padStart(40, "0")
const tempDirs: Array<string> = []

const makeTempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const makeRepoEntry = (repo: string, runCount = 24): PinnedRepoEntry => ({
  repo,
  commit: hex40(runCount),
  workflowId: 1001,
  runIds: Array.from({ length: runCount }, (_, i) => i + 1),
  ecosystem: "typescript",
  fastSubset: true
})

const makeChronologicalHistory = (repo: string, count = 24): ReadonlyArray<PredictiveObservation> => {
  const start = Date.UTC(2026, 10, 1)
  const out: Array<PredictiveObservation> = []
  for (let i = 0; i < count; i++) {
    const commit = hex40(i + 1)
    const at = start + i * 3_600_000
    const completedAt = at + 30_000
    // Trigger pass-to-fail newly-red regressions, preexisting failures, flakes, critical fails and green runs in holdout.
    const isNewlyRedUnit = i === 18 || i === 20
    const isPreexistingUnit = i === 19
    const isCriticalFail = i === 21
    const isFlaky = i === 22
    const files = isNewlyRedUnit || isPreexistingUnit
      ? ["packages/a/src/core.ts"]
      : isCriticalFail
      ? ["packages/sec/src/auth.ts"]
      : ["docs/README.md"]

    const targets = [
      {
        target: "//packages/a:unit",
        project: "packages/a",
        failed: isNewlyRedUnit || isPreexistingUnit,
        flaky: false,
        dur: 2000,
        mandatory: false
      },
      {
        target: "//packages/b:slow",
        project: "packages/b",
        failed: false,
        flaky: isFlaky,
        dur: 15_000,
        mandatory: false
      },
      {
        target: "//packages/sec:security",
        project: "packages/sec",
        failed: isCriticalFail,
        flaky: false,
        dur: 3000,
        mandatory: true
      }
    ]
    for (const t of targets) {
      out.push({
        commit,
        at,
        completedAt,
        runId: String(i + 1),
        target: t.target,
        project: t.project,
        files,
        attempts: t.failed ? [false] : t.flaky ? [false, true] : [true],
        failed: t.failed,
        flaky: t.flaky,
        durationMs: t.dur,
        graphDistance: t.project === "packages/a" && files[0]!.startsWith("packages/a") ? 0 : -1,
        mandatory: t.mandatory,
        repository: repo,
        ecosystem: "typescript"
      })
    }
  }
  return out
}

describe("BenchmarkHistorical, BenchmarkFresh, BenchmarkAggregate and BenchmarkReport", () => {
  it("evaluates historical replay with causal pass-to-fail attribution and never certifies", () => {
    const entry = makeRepoEntry("Effect-TS/effect", 24)
    const obs = makeChronologicalHistory("Effect-TS/effect", 24)
    // Add one first-seen-failure target only in the last holdout commit to cover firstSeenFailureChanges
    const extended: Array<PredictiveObservation> = [
      ...obs,
      {
        commit: hex40(24),
        at: Date.UTC(2026, 10, 1) + 23 * 3_600_000,
        completedAt: Date.UTC(2026, 10, 1) + 23 * 3_600_000 + 30_000,
        runId: "24",
        target: "//packages/new:first-seen",
        project: "packages/new",
        files: ["packages/new/src/index.ts"],
        attempts: [false],
        failed: true,
        flaky: false,
        durationMs: 1200,
        graphDistance: 0,
        repository: "Effect-TS/effect",
        ecosystem: "typescript"
      }
    ]
    const extractionMap = new Map([[hex40(19), 42], [hex40(20), 55]])
    const bundle = evaluateHistoricalRepoBenchmark(entry, extended, emptyExclusionAccounting(24), {
      stage: "pr",
      holdoutFraction: 0.3,
      seed: 20261215,
      extractionMsByCommit: extractionMap
    })

    expect(bundle.raw.bestPossibleFeedbackMs).toHaveLength(bundle.report.sampleCounts.attributedRegressionChanges)
    expect(bundle.raw.bestPossibleFeedbackMs).toContain(2000)
    expect(bundle.raw.observedFeedbackMs).toEqual([])
    const timed = evaluateHistoricalRepoBenchmark(
      entry,
      extended.map((o) => ({
        ...o,
        jobStartedAt: o.at + 500,
        attempts: o.runId === "19" ? [false, false] : o.attempts
      })),
      emptyExclusionAccounting(24)
    )
    // The unit failure persists across three runs. Only the first is new, and it has two attempts.
    expect(timed.raw.observedFeedbackMs).toEqual([3500])
    expect(timed.raw.bestPossibleFeedbackMs).toEqual([2000, 3000])
    expect(bundle.report.sampleCounts.attributedRegressionChanges).toBeGreaterThanOrEqual(2)
    expect(bundle.report.sampleCounts.criticalRegressionChanges).toBeGreaterThanOrEqual(1)
    expect(bundle.report.sampleCounts.preexistingFailureChanges).toBeGreaterThanOrEqual(1)
    expect(bundle.report.sampleCounts.firstSeenFailureChanges).toBeGreaterThanOrEqual(1)
    expect(bundle.report.sampleCounts.flakyObservations).toBeGreaterThanOrEqual(1)
    expect(bundle.report.sampleCounts.greenChanges).toBeGreaterThanOrEqual(1)
    expect(bundle.report.latency.scoring.sampleSize).toBe(bundle.report.sampleCounts.evaluatedRuns)
    expect(bundle.report.latency.graphExtraction.sampleSize).toBe(2)

    const reportA = buildBenchmarkReport({
      generatedAt: "2026-12-15T00:00:00.000Z",
      smithersCommit: hex40(99),
      mode: "historical-replay",
      scope: "full",
      stage: "pr",
      seed: 20261215,
      holdoutFraction: 0.3,
      corpusDigest: "corpus-digest-1",
      resourceProfile: null,
      bundles: [bundle]
    })
    const reportB = buildBenchmarkReport({
      generatedAt: "2026-12-15T01:00:00.000Z",
      smithersCommit: hex40(99),
      mode: "historical-replay",
      scope: "full",
      stage: "pr",
      seed: 20261215,
      holdoutFraction: 0.3,
      corpusDigest: "corpus-digest-1",
      resourceProfile: null,
      bundles: [bundle]
    })
    expect(reportA.certification.eligible).toBe(false)
    expect(reportA.certification.liveRequiredChecksMandatory).toBe(true)
    expect(reportA.reportDigest).toBe(reportB.reportDigest)

    const md = renderBenchmarkReport(reportA)
    expect(md).toContain("Smithers Predictive CI Benchmark Report")
    expect(md).toContain("Hard Product Gates")
    expect(md).toContain("Effect-TS/effect")
  })

  it("evaluates fresh paired commit records, rejects pairing mismatches & cancelled/outage runs, and diffs reports", () => {
    const entry = makeRepoEntry("wevm/viem", 6)
    const profile: PairingResourceProfile = {
      backend: "container",
      cpus: 4,
      memoryMb: 4096,
      pidsLimit: 512,
      timeoutSec: 600,
      workers: 4,
      cachePolicy: "cold-cold",
      remoteSpendAllowed: false,
      hostExecutionAllowedForThirdParty: false
    }
    const records: ReadonlyArray<FreshPairedCommitRecord> = [
      // 1. Valid attributed regression caught fast in predictive-selected
      {
        repo: "wevm/viem",
        commit: hex40(2),
        baseCommit: hex40(1),
        submittedAt: 2000,
        completedAt: 5000,
        valid: true,
        resourceProfileDigest: "prof-1",
        baselineProfileDigest: "prof-1",
        predictiveProfileDigest: "prof-1",
        conventional: {
          startupMs: 50,
          totalWallMs: 20_000,
          totalComputeMs: 25_000,
          firstAttributedRegressionMs: 18_000,
          firstAnyFailureMs: 18_000,
          targets: [
            {
              target: "//:slow-pass",
              phase: "baseline",
              status: "passed",
              critical: false,
              durationMs: 17_000,
              startedOffsetMs: 50,
              finishedOffsetMs: 17_050,
              attribution: "green"
            },
            {
              target: "//:unit-fail",
              phase: "baseline",
              status: "failed",
              critical: true,
              durationMs: 950,
              startedOffsetMs: 17_050,
              finishedOffsetMs: 18_000,
              attribution: "attributed-regression"
            }
          ]
        },
        predictive: {
          startupMs: 50,
          extractionMs: 120,
          scoringMs: 8,
          amortizedTrainMs: 5,
          selectedWallMs: 1200,
          selectedComputeMs: 950,
          verificationRemainderComputeMs: 17_000,
          firstAttributedRegressionMs: 1128,
          firstAnyFailureMs: 1128,
          criticalSkips: 0,
          targets: [
            {
              target: "//:unit-fail",
              phase: "predictive-selected",
              status: "failed",
              critical: true,
              durationMs: 950,
              startedOffsetMs: 178,
              finishedOffsetMs: 1128,
              attribution: "attributed-regression"
            },
            {
              target: "//:slow-pass",
              phase: "predictive-shadow-verify",
              status: "passed",
              critical: false,
              durationMs: 17_000,
              startedOffsetMs: 1128,
              finishedOffsetMs: 18_128,
              attribution: "green"
            }
          ]
        }
      },
      // 2. Valid attributed regression MISSED in predictive-selected (caught only in shadow-verify -> fallback penalty!)
      {
        repo: "wevm/viem",
        commit: hex40(3),
        baseCommit: hex40(2),
        submittedAt: 1000, // intentional out-of-order to test inversion audit!
        completedAt: 4000,
        valid: true,
        resourceProfileDigest: "prof-1",
        baselineProfileDigest: "prof-1",
        predictiveProfileDigest: "prof-1",
        conventional: {
          startupMs: 50,
          totalWallMs: 10_000,
          totalComputeMs: 10_000,
          firstAttributedRegressionMs: 5000,
          firstAnyFailureMs: 5000,
          targets: [
            {
              target: "//:missed-fail",
              phase: "baseline",
              status: "failed",
              critical: false,
              durationMs: 2000,
              startedOffsetMs: 50,
              finishedOffsetMs: 5000,
              attribution: "attributed-regression"
            },
            {
              target: "//:fast-pass",
              phase: "baseline",
              status: "passed",
              critical: false,
              durationMs: 1000,
              startedOffsetMs: 50,
              finishedOffsetMs: 1050,
              attribution: "green"
            }
          ]
        },
        predictive: {
          startupMs: 50,
          extractionMs: 100,
          scoringMs: 6,
          amortizedTrainMs: 4,
          selectedWallMs: 1200,
          selectedComputeMs: 1000,
          verificationRemainderComputeMs: 2000,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: 3200,
          criticalSkips: 0,
          targets: [
            {
              target: "//:fast-pass",
              phase: "predictive-selected",
              status: "passed",
              critical: false,
              durationMs: 1000,
              startedOffsetMs: 156,
              finishedOffsetMs: 1156,
              attribution: "green"
            },
            {
              target: "//:missed-fail",
              phase: "predictive-shadow-verify",
              status: "failed",
              critical: false,
              durationMs: 2000,
              startedOffsetMs: 1156,
              finishedOffsetMs: 3156,
              attribution: "attributed-regression"
            }
          ]
        }
      },
      // 3. Valid green run
      {
        repo: "wevm/viem",
        commit: hex40(4),
        baseCommit: hex40(3),
        submittedAt: 6000,
        completedAt: 9000,
        valid: true,
        resourceProfileDigest: "prof-1",
        baselineProfileDigest: "prof-1",
        predictiveProfileDigest: "prof-1",
        conventional: {
          startupMs: 50,
          totalWallMs: 10_000,
          totalComputeMs: 10_000,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          targets: [{
            target: "//:ok",
            phase: "baseline",
            status: "passed",
            critical: false,
            durationMs: 9950,
            startedOffsetMs: 50,
            finishedOffsetMs: 10_000,
            attribution: "green"
          }]
        },
        predictive: {
          startupMs: 50,
          extractionMs: 90,
          scoringMs: 5,
          amortizedTrainMs: 5,
          selectedWallMs: 1500,
          selectedComputeMs: 1350,
          verificationRemainderComputeMs: 8600,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          criticalSkips: 0,
          targets: [{
            target: "//:ok",
            phase: "predictive-selected",
            status: "passed",
            critical: false,
            durationMs: 1350,
            startedOffsetMs: 145,
            finishedOffsetMs: 1495,
            attribution: "green"
          }]
        }
      },
      // 4. Preexisting failure + flaky target
      {
        repo: "wevm/viem",
        commit: hex40(5),
        baseCommit: hex40(4),
        submittedAt: 10_000,
        completedAt: 12_000,
        valid: true,
        resourceProfileDigest: "prof-1",
        baselineProfileDigest: "prof-1",
        predictiveProfileDigest: "prof-1",
        conventional: {
          startupMs: 50,
          totalWallMs: 4000,
          totalComputeMs: 4000,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: 2000,
          targets: [
            {
              target: "//:old-fail",
              phase: "baseline",
              status: "failed",
              critical: false,
              durationMs: 1950,
              startedOffsetMs: 50,
              finishedOffsetMs: 2000,
              attribution: "preexisting-failure"
            },
            {
              target: "//:flaky",
              phase: "baseline",
              status: "flaky",
              critical: false,
              durationMs: 1000,
              startedOffsetMs: 50,
              finishedOffsetMs: 1050,
              attribution: "flaky"
            }
          ]
        },
        predictive: {
          startupMs: 50,
          extractionMs: 90,
          scoringMs: 5,
          amortizedTrainMs: 5,
          selectedWallMs: 2150,
          selectedComputeMs: 2000,
          verificationRemainderComputeMs: 1000,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: 2150,
          criticalSkips: 0,
          targets: [{
            target: "//:old-fail",
            phase: "predictive-selected",
            status: "failed",
            critical: false,
            durationMs: 1950,
            startedOffsetMs: 145,
            finishedOffsetMs: 2095,
            attribution: "preexisting-failure"
          }]
        }
      },
      // 5. First-seen failure
      {
        repo: "wevm/viem",
        commit: hex40(6),
        baseCommit: hex40(5),
        submittedAt: 13_000,
        completedAt: 15_000,
        valid: true,
        resourceProfileDigest: "prof-1",
        baselineProfileDigest: "prof-1",
        predictiveProfileDigest: "prof-1",
        conventional: {
          startupMs: 50,
          totalWallMs: 2000,
          totalComputeMs: 2000,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: 2000,
          targets: [{
            target: "//:first",
            phase: "baseline",
            status: "failed",
            critical: false,
            durationMs: 1950,
            startedOffsetMs: 50,
            finishedOffsetMs: 2000,
            attribution: "first-seen-failure"
          }]
        },
        predictive: {
          startupMs: 50,
          extractionMs: 80,
          scoringMs: 5,
          amortizedTrainMs: 5,
          selectedWallMs: 2100,
          selectedComputeMs: 1950,
          verificationRemainderComputeMs: 0,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: 2100,
          criticalSkips: 0,
          targets: [{
            target: "//:first",
            phase: "predictive-selected",
            status: "failed",
            critical: false,
            durationMs: 1950,
            startedOffsetMs: 135,
            finishedOffsetMs: 2085,
            attribution: "first-seen-failure"
          }]
        }
      },
      // 6. Invalid cancelled commit (excluded!)
      {
        repo: "wevm/viem",
        commit: hex40(7),
        baseCommit: hex40(6),
        submittedAt: 16_000,
        completedAt: 17_000,
        valid: false,
        exclusionReason: "cancelled",
        exclusionDetail: "User aborted",
        resourceProfileDigest: "prof-1",
        baselineProfileDigest: "prof-1",
        predictiveProfileDigest: "prof-1",
        conventional: {
          startupMs: 0,
          totalWallMs: 0,
          totalComputeMs: 0,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          targets: []
        },
        predictive: {
          startupMs: 0,
          extractionMs: 0,
          scoringMs: 0,
          amortizedTrainMs: 0,
          selectedWallMs: 0,
          selectedComputeMs: 0,
          verificationRemainderComputeMs: 0,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          criticalSkips: 0,
          targets: []
        }
      },
      // 7. Pairing mismatch commit (excluded!)
      {
        repo: "wevm/viem",
        commit: hex40(8),
        baseCommit: hex40(7),
        submittedAt: 18_000,
        completedAt: 19_000,
        valid: true,
        resourceProfileDigest: "prof-1",
        baselineProfileDigest: "prof-1",
        predictiveProfileDigest: "prof-DIFFERENT",
        conventional: {
          startupMs: 0,
          totalWallMs: 0,
          totalComputeMs: 0,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          targets: []
        },
        predictive: {
          startupMs: 0,
          extractionMs: 0,
          scoringMs: 0,
          amortizedTrainMs: 0,
          selectedWallMs: 0,
          selectedComputeMs: 0,
          verificationRemainderComputeMs: 0,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          criticalSkips: 0,
          targets: []
        }
      },
      // 8. Target outage inside commit (excluded!)
      {
        repo: "wevm/viem",
        commit: hex40(9),
        baseCommit: hex40(8),
        submittedAt: 20_000,
        completedAt: 21_000,
        valid: true,
        resourceProfileDigest: "prof-1",
        baselineProfileDigest: "prof-1",
        predictiveProfileDigest: "prof-1",
        conventional: {
          startupMs: 10,
          totalWallMs: 100,
          totalComputeMs: 100,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          targets: [{
            target: "//:boom",
            phase: "baseline",
            status: "outage",
            critical: false,
            durationMs: 90,
            startedOffsetMs: 10,
            finishedOffsetMs: 100,
            attribution: "excluded"
          }]
        },
        predictive: {
          startupMs: 10,
          extractionMs: 10,
          scoringMs: 5,
          amortizedTrainMs: 0,
          selectedWallMs: 25,
          selectedComputeMs: 0,
          verificationRemainderComputeMs: 0,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          criticalSkips: 0,
          targets: []
        }
      }
    ]

    const freshBundle = evaluateFreshPairedRepoBenchmark(entry, records, {
      stage: "pr",
      seed: 20261215,
      priorExclusions: emptyExclusionAccounting(0)
    })
    expect(freshBundle.report.sampleCounts.evaluatedRuns).toBe(4)
    expect(freshBundle.report.sampleCounts.attributedRegressionChanges).toBe(2)
    expect(freshBundle.report.recall.missedAttributedRegressionChanges).toBe(1)
    expect(freshBundle.report.compute.missedRegressionFallbackComputeMs).toBe(2000)
    expect(freshBundle.report.pairingIntegrityValid).toBe(false)
    expect(freshBundle.report.exclusions.excludedByReason.cancelled).toBe(1)
    expect(freshBundle.report.exclusions.excludedByReason.pairing_mismatch).toBe(2)
    expect(freshBundle.report.exclusions.excludedByReason.outage).toBe(1)
    expect(freshBundle.report.chronology.inversionsDetected).toBe(1)

    const blocked = blockedRepoBenchmarkBundle(
      makeRepoEntry("evmts/tevm-monorepo", 4),
      "fresh-paired",
      "pr",
      "Docker daemon unavailable"
    )
    expect(blocked.report.externalConstraints).toContain("Docker daemon unavailable")

    const report1 = buildBenchmarkReport({
      generatedAt: "2026-12-15T00:00:00.000Z",
      smithersCommit: hex40(10),
      mode: "fresh-paired",
      scope: "full",
      stage: "pr",
      seed: 20261215,
      holdoutFraction: 0.3,
      corpusDigest: "dig-1",
      resourceProfile: profile,
      bundles: [freshBundle, blocked],
      externalConstraints: ["Remote spend disabled by default"]
    })
    const report2 = buildBenchmarkReport({
      generatedAt: "2026-12-15T01:00:00.000Z",
      smithersCommit: hex40(11),
      mode: "historical-replay",
      scope: "fast",
      stage: "draft",
      seed: 20261215,
      holdoutFraction: 0.3,
      corpusDigest: "dig-2",
      resourceProfile: null,
      bundles: [freshBundle]
    })

    const comparison = compareBenchmarkReports(report1, report2)
    expect(comparison.comparable).toBe(false)
    expect(comparison.comparabilityNotes.length).toBeGreaterThanOrEqual(4)
    expect(comparison.repos).toHaveLength(1)
    const cmpMd = renderBenchmarkComparison(comparison)
    expect(cmpMd).toContain("Smithers Predictive CI Benchmark Comparison")
    expect(renderBenchmarkReport(report1)).toContain("External Constraints")
  })
})

describe("BenchmarkCli and smithers-ci predict benchmark/convert-gh/compare-reports", () => {
  it("runs convert-gh, benchmark and compare-reports end-to-end via CLI", async () => {
    const dir = makeTempDir("smthrs-bench-cli-")
    const storeDir = join(dir, "store")
    mkdirSync(join(dir, "gh-runs"), { recursive: true })
    mkdirSync(join(dir, "observations"), { recursive: true })

    // Create raw archived GH runs JSONL for repo 1
    const baseAt = Date.UTC(2026, 10, 1)
    const ghRuns: Array<ArchivedGhRun> = Array.from({ length: 12 }, (_, i) => ({
      repo: "Effect-TS/effect",
      workflowId: 500,
      runId: i + 1,
      runAttempt: 1,
      commit: hex40(i + 1),
      baseCommit: hex40(i),
      status: "completed",
      conclusion: i === 10 ? "failure" : "success",
      createdAt: baseAt + i * 3_600_000,
      updatedAt: baseAt + i * 3_600_000 + 20_000,
      changedFiles: ["packages/effect/src/index.ts"],
      changedLines: 10,
      jobs: [
        {
          jobId: i * 10 + 1,
          name: "unit",
          status: "completed",
          conclusion: i === 10 ? "failure" : "success",
          durationMs: 2000,
          project: "packages/effect"
        },
        {
          jobId: i * 10 + 2,
          name: "slow",
          status: "completed",
          conclusion: "success",
          durationMs: 15_000,
          project: "packages/slow"
        }
      ]
    }))
    const ghPath = join(dir, "gh-runs", "Effect-TS__effect.jsonl")
    writeFileSync(ghPath, `${ghRuns.map((r) => JSON.stringify(r)).join("\n")}\n`)

    // Invalid JSONL error checks
    expect(() => parseArchivedGhRunsJsonl("{bad json")).toThrow(/Invalid JSON/)

    // 1. convert-gh direct + CLI
    const conv = convertGhRunsFile({ inputPath: ghPath, ecosystem: "typescript" })
    expect(conv.observationsCount).toBe(24)

    const outObs = join(dir, "observations", "converted.jsonl")
    const outExcl = join(dir, "observations", "converted.exclusions.json")
    const codeConv = await predict(
      ["convert-gh", "--dir", storeDir, "--data", ghPath, "--out", outObs, "--exclusions-out", outExcl, "--json"],
      dir,
      {}
    )
    expect(codeConv).toBe(0)
    expect(readFileSync(outObs, "utf8").trim().split("\n")).toHaveLength(24)
    expect(JSON.parse(readFileSync(outExcl, "utf8")).includedRuns).toBe(12)

    // Also test plain-text output of convert-gh
    const outObs2 = join(dir, "observations", "converted2.jsonl")
    expect(await predict(["convert-gh", "--dir", storeDir, "--data", ghPath, "--out", outObs2], dir, {})).toBe(0)

    // Create pre-converted observations for repo 2 (without exclusions file to exercise constraint path) and missing data repo 3
    const obsRepo2 = makeChronologicalHistory("wevm/viem", 10)
    writeFileSync(
      join(dir, "observations", "wevm__viem.jsonl"),
      `${obsRepo2.map((o) => JSON.stringify(o)).join("\n")}\n`
    )

    const corpusPath = join(dir, "predictive-repos.json")
    writeFileSync(
      corpusPath,
      JSON.stringify([
        {
          repo: "Effect-TS/effect",
          commit: hex40(12),
          workflowId: 500,
          runIds: Array.from({ length: 12 }, (_, i) => i + 1),
          fastSubset: true
        },
        {
          repo: "wevm/viem",
          commit: hex40(10),
          workflowId: 501,
          runIds: Array.from({ length: 10 }, (_, i) => i + 1),
          fastSubset: true
        },
        { repo: "evmts/tevm-monorepo", commit: hex40(4), workflowId: 502, runIds: [1, 2, 3, 4] }
      ])
    )

    // 2. Run benchmark via function & CLI
    expect(() => runHistoricalCorpusBenchmark({ corpusPath, repoRoot: dir, holdoutFraction: 0.9 })).toThrow(/holdout/)
    const direct = runHistoricalCorpusBenchmark({ corpusPath, repoRoot: dir, scope: "full" })
    expect(direct.report.repos).toHaveLength(3)
    expect(direct.report.certification.eligible).toBe(false)

    const report1Path = join(dir, "report1.json")
    const report2Path = join(dir, "report2.json")
    expect(
      await predict(
        ["benchmark", "--dir", storeDir, "--corpus", corpusPath, "--scope", "fast", "--out", report1Path, "--json"],
        dir,
        {}
      )
    ).toBe(0)
    expect(
      await predict(
        ["benchmark", "--dir", storeDir, "--corpus", corpusPath, "--scope", "fast", "--out", report2Path],
        dir,
        {}
      )
    ).toBe(0)

    expect(await predict(["benchmark", "--dir", storeDir, "--corpus", corpusPath], dir, {})).toBe(0)
    const cmpDirect = compareBenchmarkReportFiles(report1Path, report2Path)
    expect(cmpDirect.comparison.comparable).toBe(true)
    expect(
      await predict(
        ["compare-reports", "--dir", storeDir, "--baseline", report1Path, "--candidate", report2Path, "--json"],
        dir,
        {}
      )
    ).toBe(0)
    expect(
      await predict(
        ["compare-reports", "--dir", storeDir, "--baseline", report1Path, "--candidate", report2Path],
        dir,
        {}
      )
    ).toBe(0)

    // Error paths on missing required flags and malformed files
    expect(await predict(["convert-gh", "--dir", storeDir], dir, {})).toBe(2)
    expect(await predict(["benchmark", "--dir", storeDir], dir, {})).toBe(2)
    expect(await predict(["compare-reports", "--dir", storeDir], dir, {})).toBe(2)
    const badCorpus = join(dir, "bad.json")
    writeFileSync(badCorpus, "{not-json")
    expect(() => runHistoricalCorpusBenchmark({ corpusPath: badCorpus, repoRoot: dir })).toThrow(/Invalid corpus JSON/)
    expect(await predict(["benchmark", "--dir", storeDir, "--corpus", badCorpus], dir, {})).toBe(2)
    expect(
      await predict(
        ["compare-reports", "--dir", storeDir, "--baseline", badCorpus, "--candidate", report2Path],
        dir,
        {}
      )
    ).toBe(2)

    // Gzipped archive + SHA-256 verification + fail-closed mismatch checks
    const gzText = `${ghRuns.map((r) => JSON.stringify(r)).join("\n")}\n`
    const gzSha = createHash("sha256").update(Buffer.from(gzText, "utf8")).digest("hex")
    const gzPath = join(dir, "gh-runs", "Effect-TS__effect.jsonl.gz")
    writeFileSync(gzPath, gzipSync(Buffer.from(gzText, "utf8")))
    const pinnedEntry: PinnedRepoEntry = {
      repo: "Effect-TS/effect",
      commit: hex40(12),
      workflowId: 500,
      runIds: Array.from({ length: 12 }, (_, i) => i + 1),
      archiveSha256: gzSha
    }
    expect(readPinnedRuns(gzPath, pinnedEntry)).toHaveLength(12)
    expect(() => readPinnedRuns(gzPath, { ...pinnedEntry, archiveSha256: "0".repeat(64) })).toThrow(
      /Archive checksum mismatch/
    )
    expect(() => readPinnedRuns(gzPath, { ...pinnedEntry, workflowId: 999 })).toThrow(
      /Repository or workflow mismatch/
    )

    // Empty / invalid observations lines, missing pinned runIds, explicit exclusionsFile and kill-switch / skip historical replay
    const emptyGhPath = join(dir, "gh-runs", "empty.jsonl")
    writeFileSync(emptyGhPath, "\n   \n")
    expect(convertGhRunsFile({ inputPath: emptyGhPath }).jsonl).toBe("")

    const badObsPath = join(dir, "observations", "bad.jsonl")
    writeFileSync(badObsPath, "\n{not-json\n")
    const badObsCorpus = join(dir, "bad-obs-corpus.json")
    writeFileSync(
      badObsCorpus,
      JSON.stringify([
        {
          repo: "wevm/viem",
          commit: hex40(1),
          workflowId: 1,
          runIds: [1],
          observationsFile: "observations/bad.jsonl"
        }
      ])
    )
    expect(() => runHistoricalCorpusBenchmark({ corpusPath: badObsCorpus, repoRoot: dir })).toThrow(/Invalid JSON/)

    const explicitExclPath = join(dir, "observations", "viem.excl.json")
    writeFileSync(explicitExclPath, JSON.stringify(emptyExclusionAccounting(10)))
    const partialCorpus = join(dir, "partial-corpus.json")
    writeFileSync(
      partialCorpus,
      JSON.stringify([
        {
          repo: "Effect-TS/effect",
          commit: hex40(12),
          workflowId: 500,
          archivedRunsFile: "gh-runs/Effect-TS__effect.jsonl.gz",
          runIds: [...Array.from({ length: 12 }, (_, i) => i + 1), 999999]
        },
        {
          repo: "wevm/viem",
          commit: hex40(10),
          workflowId: 501,
          runIds: Array.from({ length: 10 }, (_, i) => i + 1),
          observationsFile: "observations/wevm__viem.jsonl",
          exclusionsFile: "observations/viem.excl.json"
        }
      ])
    )
    const unpinned = makeChronologicalHistory("wevm/viem", 10).map(({ runId: _, ...obs }) => obs)
    writeFileSync(join(dir, "observations", "wevm__viem.jsonl"), unpinned.map((x) => JSON.stringify(x)).join("\n"))
    const partialRes = runHistoricalCorpusBenchmark({
      corpusPath: partialCorpus,
      repoRoot: process.cwd(),
      scope: "full"
    })
    expect(partialRes.report.externalConstraints.some((c) => c.includes("Missing 1 pinned runIds"))).toBe(true)

    const unbound = partialRes.report.repos.find((r) => r.repo === "wevm/viem")!
    expect(unbound.sampleCounts.evaluatedRuns).toBe(0)
    expect(unbound.exclusions.totalRawRuns).toBe(0)
    writeFileSync(join(dir, "observations", "wevm__viem.jsonl"), obsRepo2.map((o) => JSON.stringify(o)).join("\n"))
    const restored = runHistoricalCorpusBenchmark({ corpusPath: partialCorpus, repoRoot: dir, scope: "full" })
    expect(restored.report.repos.find((r) => r.repo === "wevm/viem")!.exclusions.includedRuns).toBe(10)
    // Kill-switch (effectiveMode === "off") + aggressive skip threshold (missed regression fallback penalty)
    const single = evaluateHistoricalRepoBenchmark(
      makeRepoEntry("wevm/viem", 1),
      makeChronologicalHistory("wevm/viem", 1),
      emptyExclusionAccounting(1)
    )
    expect(single.report.sampleCounts.evaluatedRuns).toBe(0)
    expect(single.report.feedbackTiming.firstActionableMedianSpeedup.point).toBeNull()
    const emptyTiming = buildBenchmarkReport({
      generatedAt: "2026-12-15T00:00:00.000Z",
      smithersCommit: hex40(1),
      mode: "historical-replay",
      scope: "fast",
      stage: "pr",
      seed: 1,
      holdoutFraction: 0.3,
      corpusDigest: "one",
      resourceProfile: null,
      bundles: [single]
    })
    expect(emptyTiming.aggregate.allChecks.map((row) => row.workers)).toEqual([1, 4, 16])
    expect(renderBenchmarkReport(emptyTiming)).toContain("| 4 | — | — | unmeasured")
    const histEntry = makeRepoEntry("Effect-TS/effect", 30)
    const histObs = makeChronologicalHistory("Effect-TS/effect", 30)
    const offBundle = evaluateHistoricalRepoBenchmark(histEntry, histObs, emptyExclusionAccounting(30), {
      config: { ...defaultPredictiveConfig, enabled: false }
    })
    expect(offBundle.report.sampleCounts.evaluatedRuns).toBeGreaterThan(0)

    const skipBundle = evaluateHistoricalRepoBenchmark(histEntry, histObs, emptyExclusionAccounting(30), {
      stage: "agent",
      config: { ...defaultPredictiveConfig, mode: "select" }
    })
    expect(skipBundle.report.sampleCounts.evaluatedRuns).toBeGreaterThan(0)

    // Empty/all-blocked aggregation, package-build rendering & all compareBenchmarkReports directions
    const emptyReport = buildBenchmarkReport({
      generatedAt: "2026-12-15T00:00:00.000Z",
      smithersCommit: hex40(1),
      mode: "fresh-paired",
      scope: "full",
      stage: "pr",
      seed: 20261215,
      holdoutFraction: 0.3,
      corpusDigest: "empty-dig",
      resourceProfile: null,
      bundles: [
        blockedRepoBenchmarkBundle(makeRepoEntry("wevm/abitype", 2), "fresh-paired", "pr", "Docker unavailable")
      ]
    })
    expect(emptyReport.aggregate.macroAverages.actualRegressionRecall).toBeNull()
    expect(renderBenchmarkReport(emptyReport)).toContain("Cold package builds only")

    // Fresh-paired tie + loss + null extraction + critical skip + fresh-verified-real markdown + latency comparison
    const tieRecord: FreshPairedCommitRecord = {
      repo: "wevm/viem",
      commit: hex40(50),
      baseCommit: hex40(49),
      submittedAt: 1000,
      completedAt: 2000,
      valid: true,
      resourceProfileDigest: "p",
      baselineProfileDigest: "p",
      predictiveProfileDigest: "p",
      conventional: {
        startupMs: 10,
        totalWallMs: 5000,
        totalComputeMs: 5000,
        firstAttributedRegressionMs: null,
        firstAnyFailureMs: 5000,
        targets: [
          {
            target: "//:a",
            phase: "baseline",
            status: "failed",
            critical: true,
            durationMs: 1000,
            startedOffsetMs: 10,
            finishedOffsetMs: 1010,
            attribution: "attributed-regression"
          },
          {
            target: "//:b",
            phase: "baseline",
            status: "passed",
            critical: false,
            durationMs: 1000,
            startedOffsetMs: 10,
            finishedOffsetMs: 1010,
            attribution: "green"
          }
        ]
      },
      predictive: {
        startupMs: 10,
        extractionMs: null,
        scoringMs: 5,
        amortizedTrainMs: 2,
        selectedWallMs: 1020,
        selectedComputeMs: 1000,
        verificationRemainderComputeMs: 0,
        firstAttributedRegressionMs: 1017,
        firstAnyFailureMs: 1017,
        criticalSkips: 1,
        targets: [
          {
            target: "//:a",
            phase: "predictive-selected",
            status: "failed",
            critical: true,
            durationMs: 1000,
            startedOffsetMs: 17,
            finishedOffsetMs: 1017,
            attribution: "attributed-regression"
          }
        ]
      }
    }
    const complete = {
      ...tieRecord,
      predictive: {
        ...tieRecord.predictive,
        targets: [...tieRecord.predictive.targets, {
          ...tieRecord.conventional.targets[1]!,
          phase: "predictive-shadow-verify" as const
        }]
      }
    }
    const fastScoringRecords: Array<FreshPairedCommitRecord> = [
      complete,
      ...Array.from({ length: 24 }, (_, idx) => ({
        ...complete,
        commit: hex40(51 + idx),
        baseCommit: hex40(50 + idx),
        submittedAt: 2000 + idx * 1000,
        completedAt: 2500 + idx * 1000,
        predictive: { ...complete.predictive, extractionMs: 20, scoringMs: 4, criticalSkips: 0 }
      }))
    ]
    const slowScoringRecords = fastScoringRecords.map((r) => ({
      ...r,
      predictive: { ...r.predictive, extractionMs: 40, scoringMs: 12 }
    }))
    // Distinguish a caught change from complete target coverage. One failing
    // job was selected and another only discovered by shadow verification.
    const both = {
      ...complete,
      conventional: {
        ...complete.conventional,
        targets: complete.conventional.targets.map((t) => ({
          ...t,
          status: "failed" as const,
          attribution: "attributed-regression" as const
        }))
      },
      predictive: {
        ...complete.predictive,
        targets: complete.predictive.targets.map((t) => ({
          ...t,
          status: "failed" as const,
          attribution: "attributed-regression" as const
        }))
      }
    }
    const minimal = { repo: "wevm/viem", commit: complete.commit, workflowId: 1, runIds: [1] }
    const invalid = { ...complete, valid: false, exclusionDetail: "not complete", commit: hex40(1) }
    const partial = evaluateFreshPairedRepoBenchmark(minimal, [both, invalid, both])
    expect(partial.report.recall.actualRegressionChangeRecall.point).toBe(1)
    expect(partial.report.recall.actualRegressionTargetRecall.point).toBe(0.5)
    expect(partial.report.exclusions.excludedByReason.incomplete).toBe(1)
    expect(partial.report.exclusions.excludedByReason.pairing_mismatch).toBe(1)
    const isolated = evaluateFreshPairedRepoBenchmark(minimal, [tieRecord])
    expect(isolated.report.sampleCounts.evaluatedRuns).toBe(0)
    expect(isolated.report.pairingIntegrityValid).toBe(false)
    const noFailure = {
      ...complete,
      conventional: {
        ...complete.conventional,
        targets: complete.conventional.targets.map((t) => ({
          ...t,
          status: "flaky" as const,
          attribution: "flaky" as const
        }))
      }
    }
    expect(evaluateFreshPairedRepoBenchmark(minimal, [noFailure]).report.sampleCounts.greenChanges).toBe(0)
    const partialReport = buildBenchmarkReport({ ...emptyReport, stage: "pr", bundles: [partial] })
    expect(partialReport.hardGates.find((g) => g.id === "actual_regression_recall")?.observed).toBe(0.5)
    expect(partialReport.certification.liveRequiredChecksMandatory).toBe(true)
    const bFast = evaluateFreshPairedRepoBenchmark(makeRepoEntry("wevm/viem", 25), fastScoringRecords, {
      provenance: "imported-pairs"
    })
    const bSlow = evaluateFreshPairedRepoBenchmark(makeRepoEntry("wevm/viem", 25), slowScoringRecords, {
      provenance: "imported-pairs"
    })
    const rFast = buildBenchmarkReport({
      generatedAt: "2026-12-15T00:00:00.000Z",
      smithersCommit: hex40(1),
      mode: "fresh-paired",
      scope: "full",
      stage: "pr",
      seed: 1,
      holdoutFraction: 0.3,
      corpusDigest: "d",
      resourceProfile: null,
      bundles: [bFast]
    })
    const rSlow = buildBenchmarkReport({
      generatedAt: "2026-12-15T00:00:00.000Z",
      smithersCommit: hex40(2),
      mode: "fresh-paired",
      scope: "full",
      stage: "pr",
      seed: 1,
      holdoutFraction: 0.3,
      corpusDigest: "d",
      resourceProfile: null,
      bundles: [bSlow]
    })
    expect(renderBenchmarkReport(rFast)).toContain("Imported paired records")
    const unmeasured = renderBenchmarkReport({
      ...rFast,
      ambitiousGoals: rFast.ambitiousGoals.map((g) => ({ ...g, uncertainty: null })),
      certification: { ...rFast.certification, blockers: [] },
      hardGates: rFast.hardGates.map((g) => ({ ...g, observed: null, uncertainty: null }))
    })
    expect(unmeasured).not.toContain("## Certification Blockers")
    expect(unmeasured).toContain("unmeasured (n=")
    const prior = {
      ...complete,
      conventional: {
        ...complete.conventional,
        targets: complete.conventional.targets.map((t) => ({ ...t, attribution: "preexisting-failure" as const }))
      }
    }
    expect(evaluateFreshPairedRepoBenchmark(minimal, [prior]).report.sampleCounts.preexistingFailureChanges).toBe(1)
    const incompatible = compareBenchmarkReports(rFast, {
      ...rSlow,
      workers: 42,
      seed: 663,
      holdoutFraction: 0.4,
      hardGates: []
    })
    expect(incompatible.gates.every((g) => g.direction === "incomparable")).toBe(true)
    expect(compareBenchmarkReports(rFast, { ...rFast, configDigest: "another" }).comparable).toBe(false)
    const cmpReg = compareBenchmarkReports(rFast, rSlow)
    expect(cmpReg.regressedGates).toBeGreaterThanOrEqual(2)
    const cmpImp = compareBenchmarkReports(rSlow, rFast)
    expect(cmpImp.improvedGates).toBeGreaterThanOrEqual(2)
    expect(renderBenchmarkComparison(cmpImp)).toContain("improved")

    // Cover convert-gh error catch, implicit .jsonl.gz lookup, runId-less observations, partial target catch, fresh edge branches & historical skip fallback
    expect(await predict(["convert-gh", "--dir", storeDir, "--data", badObsPath, "--out", outObs], dir, {})).toBe(2)

    const noRunIdObsPath = join(dir, "observations", "norunid.jsonl")
    const noRunIdObs = obsRepo2.map(({ runId: _drop, ...rest }) => rest)
    writeFileSync(noRunIdObsPath, `${noRunIdObs.map((o) => JSON.stringify(o)).join("\n")}\n`)
    const gzFallbackCorpus = join(dir, "gz-fallback.json")
    writeFileSync(
      gzFallbackCorpus,
      JSON.stringify([
        {
          repo: "Effect-TS/effect",
          commit: hex40(12),
          workflowId: 500,
          runIds: Array.from({ length: 12 }, (_, i) => i + 1)
        },
        {
          repo: "wevm/viem",
          commit: hex40(10),
          workflowId: 501,
          runIds: [1, 2],
          observationsFile: "observations/norunid.jsonl"
        }
      ])
    )
    expect(runHistoricalCorpusBenchmark({ corpusPath: gzFallbackCorpus, repoRoot: dir, scope: "full" }).report.repos)
      .toHaveLength(2)

    const explicitGzCorpus = join(dir, "explicit-gz.json")
    writeFileSync(
      explicitGzCorpus,
      JSON.stringify([
        {
          repo: "Effect-TS/effect",
          commit: hex40(12),
          workflowId: 500,
          runIds: Array.from({ length: 12 }, (_, i) => i + 1),
          archivedRunsFile: "gh-runs/Effect-TS__effect.jsonl.gz",
          archiveSha256: gzSha
        }
      ])
    )
    expect(runHistoricalCorpusBenchmark({ corpusPath: explicitGzCorpus, repoRoot: dir, scope: "full" }).report.repos)
      .toHaveLength(1)

    // Multi-target partial catch (1/2 targets caught -> target recall lower95 < change recall lower95), newlyRedLoss, missed critical, flaky-only & tied submittedAt
    const partialRecords: ReadonlyArray<FreshPairedCommitRecord> = [
      {
        repo: "wevm/ox",
        commit: hex40(71),
        baseCommit: hex40(70),
        submittedAt: 5000,
        completedAt: 9000,
        valid: true,
        resourceProfileDigest: "p",
        baselineProfileDigest: "p",
        predictiveProfileDigest: "p",
        conventional: {
          startupMs: 10,
          totalWallMs: 3000,
          totalComputeMs: 3000,
          firstAttributedRegressionMs: 1000,
          firstAnyFailureMs: 1000,
          targets: [
            {
              target: "//:c1",
              phase: "baseline",
              status: "failed",
              critical: true,
              durationMs: 1000,
              startedOffsetMs: 10,
              finishedOffsetMs: 1010,
              attribution: "attributed-regression"
            },
            {
              target: "//:c2",
              phase: "baseline",
              status: "failed",
              critical: true,
              durationMs: 1000,
              startedOffsetMs: 1010,
              finishedOffsetMs: 2010,
              attribution: "attributed-regression"
            },
            {
              target: "//:g1",
              phase: "baseline",
              status: "passed",
              critical: false,
              durationMs: 990,
              startedOffsetMs: 2010,
              finishedOffsetMs: 3000,
              attribution: "green"
            }
          ]
        },
        predictive: {
          startupMs: 10,
          extractionMs: 15,
          scoringMs: 3,
          amortizedTrainMs: 1,
          selectedWallMs: 2000,
          selectedComputeMs: 1990,
          verificationRemainderComputeMs: 1000,
          firstAttributedRegressionMs: 2000,
          firstAnyFailureMs: 2000,
          criticalSkips: 0,
          targets: [
            {
              target: "//:g1",
              phase: "predictive-selected",
              status: "passed",
              critical: false,
              durationMs: 990,
              startedOffsetMs: 29,
              finishedOffsetMs: 1019,
              attribution: "green"
            },
            {
              target: "//:c1",
              phase: "predictive-selected",
              status: "failed",
              critical: true,
              durationMs: 1000,
              startedOffsetMs: 1019,
              finishedOffsetMs: 2019,
              attribution: "attributed-regression"
            },
            {
              target: "//:c2",
              phase: "predictive-shadow-verify",
              status: "failed",
              critical: true,
              durationMs: 1000,
              startedOffsetMs: 2019,
              finishedOffsetMs: 3019,
              attribution: "attributed-regression"
            }
          ]
        }
      },
      {
        repo: "wevm/ox",
        commit: hex40(70),
        baseCommit: hex40(69),
        submittedAt: 5000,
        completedAt: 6000,
        valid: true,
        resourceProfileDigest: "p",
        baselineProfileDigest: "p",
        predictiveProfileDigest: "p",
        conventional: {
          startupMs: 10,
          totalWallMs: 500,
          totalComputeMs: 500,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          targets: [
            {
              target: "//:flk",
              phase: "baseline",
              status: "flaky",
              critical: false,
              durationMs: 490,
              startedOffsetMs: 10,
              finishedOffsetMs: 500,
              attribution: "flaky"
            }
          ]
        },
        predictive: {
          startupMs: 10,
          extractionMs: 10,
          scoringMs: 2,
          amortizedTrainMs: 0,
          selectedWallMs: 512,
          selectedComputeMs: 490,
          verificationRemainderComputeMs: 0,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          criticalSkips: 0,
          targets: [
            {
              target: "//:flk",
              phase: "predictive-selected",
              status: "flaky",
              critical: false,
              durationMs: 490,
              startedOffsetMs: 22,
              finishedOffsetMs: 512,
              attribution: "flaky"
            }
          ]
        }
      },
      {
        repo: "wevm/ox",
        commit: hex40(72),
        baseCommit: hex40(71),
        submittedAt: 9500,
        completedAt: 9600,
        valid: false,
        resourceProfileDigest: "p",
        baselineProfileDigest: "p",
        predictiveProfileDigest: "p",
        conventional: {
          startupMs: 0,
          totalWallMs: 0,
          totalComputeMs: 0,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          targets: []
        },
        predictive: {
          startupMs: 0,
          extractionMs: null,
          scoringMs: 0,
          amortizedTrainMs: 0,
          selectedWallMs: 0,
          selectedComputeMs: 0,
          verificationRemainderComputeMs: 0,
          firstAttributedRegressionMs: null,
          firstAnyFailureMs: null,
          criticalSkips: 0,
          targets: []
        }
      }
    ]
    const bPartial = evaluateFreshPairedRepoBenchmark(makeRepoEntry("wevm/ox", 3), partialRecords, {
      provenance: "imported-pairs",
      trainMs: 12
    })
    expect(bPartial.report.rankingDiagnostics.newlyRedLosses).toBe(1)
    expect(bPartial.report.recall.missedCriticalRegressionChanges).toBe(1)
    expect(bPartial.report.exclusions.excludedByReason.incomplete).toBe(1)
    const rPartial = buildBenchmarkReport({
      generatedAt: "2026-12-15T00:00:00.000Z",
      smithersCommit: hex40(3),
      mode: "fresh-paired",
      scope: "full",
      stage: "pr",
      seed: 1,
      holdoutFraction: 0.3,
      corpusDigest: "d-partial",
      resourceProfile: null,
      bundles: [bPartial]
    })
    expect(rPartial.hardGates.find((g) => g.id === "actual_regression_recall")?.observed).toBeCloseTo(0.5, 4)

    // 50-commit 17-day agent-stage history where an always-passing target is skipped and fails on the final holdout commit
    const dayStart = Date.UTC(2026, 9, 1)
    const longObs: Array<PredictiveObservation> = []
    for (let i = 0; i < 50; i++) {
      const at = dayStart + i * 8 * 3_600_000
      const completedAt = at + 30_000
      const commit = hex40(200 + i)
      const failA = i < 48 && i % 2 === 1
      const failSilent = i === 49
      longObs.push(
        {
          commit,
          at,
          completedAt,
          runId: String(i + 1),
          target: "//packages/hot:test",
          project: "packages/hot",
          files: ["packages/hot/src/index.ts"],
          attempts: [failA ? false : true],
          failed: failA,
          flaky: false,
          durationMs: 2000,
          graphDistance: 0,
          repository: "wevm/ox",
          ecosystem: "typescript"
        },
        {
          commit,
          at,
          completedAt,
          runId: String(i + 1),
          target: "//packages/quiet:test",
          project: "packages/quiet",
          files: ["packages/hot/src/index.ts"],
          attempts: [failSilent ? false : true],
          failed: failSilent,
          flaky: false,
          durationMs: 12_000,
          graphDistance: -1,
          repository: "wevm/ox",
          ecosystem: "typescript"
        }
      )
    }
    const longBundle = evaluateHistoricalRepoBenchmark(
      makeRepoEntry("wevm/ox", 50),
      longObs,
      emptyExclusionAccounting(50),
      { stage: "agent", holdoutFraction: 0.2, seed: 20261215 }
    )
    expect(longBundle.report.sampleCounts.evaluatedRuns).toBeGreaterThan(0)
    expect(longBundle.report.compute.baselineComputeMs).toBeGreaterThan(0)
  })
})

it("charges a complete fallback for a newly failing long-tail target and preserves unknown diffs", () => {
  const pin = makeRepoEntry("owner/demo", 36)
  const data: Array<PredictiveObservation> = []
  for (let i = 0; i < 36; i++) {
    for (let j = 0; j < 18; j++) {
      const failed = (i % 9 === 0 && j === 1) || (i === 35 && j === 17) || (i === 33 && j < 2)
      data.push({
        commit: String(i),
        at: 1_000_000 * i,
        runId: String(i),
        target: "//:suite" + j,
        project: "src",
        files: ["docs/page.md"],
        durationMs: j === 0 ? 85000 : 20000 + j,
        graphDistance: -1,
        failed,
        flaky: false,
        attempts: [!failed],
        mandatory: false,
        repository: pin.repo
      })
    }
  }
  const evaluate = (input: ReadonlyArray<PredictiveObservation>) =>
    evaluateHistoricalRepoBenchmark(pin, input, emptyExclusionAccounting(36), { stage: "agent" }).report
  const disabled = evaluateHistoricalRepoBenchmark(pin, data, emptyExclusionAccounting(36), {
    stage: "agent",
    config: { ...defaultPredictiveConfig, enabled: false }
  })
  // Two newly red jobs launch together and the second completes first.
  expect(disabled.raw.baselineFirstActionableMs).toContain(20001)
  const normal = evaluate(data)
  expect(normal.recall.missedAttributedRegressionChanges).toBe(1)
  expect(normal.compute.missedRegressionFallbackComputeMs).toBe(
    data.slice(-18).reduce((sum, t) => sum + t.durationMs, 0)
  )
  const unknown = evaluate(data.map((t) => ({ ...t, files: [], diffUnknown: true })))
  expect(unknown.recall.missedAttributedRegressionChanges).toBe(0)
  expect(unknown.compute.predictiveComputeMs).toBeGreaterThanOrEqual(unknown.compute.baselineComputeMs)
})
