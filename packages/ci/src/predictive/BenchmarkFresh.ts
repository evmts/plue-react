/**
 * Fresh paired build/execution evaluator for Smithers Predictive CI benchmarks.
 *
 * Audits pairing integrity, rejects cancelled/incomplete/outage runs without
 * hidden exclusions, verifies ground-truth regression recall against real
 * execution of shadow-skipped targets and applies honest fallback penalties.
 *
 * Pure and portable across Node, Bun, browsers and Cloudflare Workers.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { RepoBenchmarkBundle } from "./BenchmarkHistorical.ts"
import { emptyExclusionAccounting, emptyExclusionCounts, mergeExclusionAccounting } from "./BenchmarkNormalize.ts"
import type { RepoBenchmarkReport } from "./BenchmarkReportSchema.ts"
import {
  type BenchmarkMode,
  type ExclusionAccounting,
  type ExclusionReason,
  type FreshPairedCommitRecord,
  HARD_GATE_THRESHOLDS,
  type PinnedRepoEntry,
  resolveRepoSlug
} from "./BenchmarkSchema.ts"
import {
  bootstrapComputeReduction95,
  bootstrapSpeedupInterval95,
  empiricalPercentile,
  summarizeLatency,
  wilsonInterval95
} from "./BenchmarkStats.ts"
import type { Stage } from "./Contract.ts"
import { compareText } from "./Rules.ts"

/**
 * Options for evaluating actual fresh paired build/execution measurements.
 *
 * @category models
 * @since 1.0.0
 */
export interface FreshPairedBenchmarkOptions {
  readonly stage?: Stage | undefined
  readonly seed?: number | undefined
  readonly provenance?: "imported-pairs" | "package-build" | undefined
  readonly historyRuns?: number | undefined
  readonly trainMs?: number | null | undefined
  readonly priorExclusions?: ExclusionAccounting | undefined
  readonly externalConstraints?: ReadonlyArray<string> | undefined
}

const INVALID_TARGET_STATUSES = new Set<string>(["cancelled", "timed_out", "outage", "incomplete"])

const meanOrNull = (values: ReadonlyArray<number>): number | null =>
  values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length

/**
 * Evaluate real measured fresh paired commit records (Arm A conventional full
 * CI vs Arm B Smithers Predictive CI under verified equivalent resource/cache
 * settings) with honest exclusion accounting and ground-truth verification of
 * shadow-skipped targets.
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {never}
 */
export const evaluateFreshPairedRepoBenchmark = (
  entry: PinnedRepoEntry,
  records: ReadonlyArray<FreshPairedCommitRecord>,
  options: FreshPairedBenchmarkOptions = {}
): RepoBenchmarkBundle => {
  const stage: Stage = options.stage ?? "pr"
  const seed = options.seed ?? 20261215
  const provenance = options.provenance ?? "package-build"

  const excludedRuns: Array<{
    readonly runId: string
    readonly commit: string
    readonly reason: ExclusionReason
    readonly detail?: string
  }> = []
  const excludedByReason = emptyExclusionCounts()
  const excludedJobsByReason = emptyExclusionCounts()

  const ordered = [...records].sort((a, b) => a.submittedAt - b.submittedAt || compareText(a.commit, b.commit))
  let inversions = 0
  let overlapping = 0
  let maxCompleted = -Infinity
  for (let i = 1; i < records.length; i++) {
    if (records[i]!.submittedAt < records[i - 1]!.submittedAt) inversions += 1
  }

  const seen = new Set<string>()
  let pairingIntegrityValid = true
  let includedRuns = 0
  let evaluatedObservations = 0
  let attributedRegressionChanges = 0
  let attributedRegressionTargets = 0
  let caughtAttributedChanges = 0
  let caughtAttributedTargets = 0
  let criticalRegressionChanges = 0
  let criticalRegressionTargets = 0
  let caughtCriticalChanges = 0
  let criticalSkips = 0
  let preexistingFailureChanges = 0
  let firstSeenFailureChanges = 0
  let flakyObservations = 0
  let greenChanges = 0
  let newlyRedWins = 0
  let newlyRedLosses = 0
  let newlyRedTies = 0
  let totalBaseCompute = 0
  let totalPredCompute = 0
  let totalOverheadMs = 0
  let totalFallbackComputeMs = 0

  const baseFirstActionableMs: Array<number> = []
  const predFirstActionableMs: Array<number> = []
  const baseGreenMs: Array<number> = []
  const predGreenMs: Array<number> = []
  const baseComputeSeries: Array<number> = []
  const predComputeSeries: Array<number> = []
  const scoringLatencies: Array<number> = []
  const extractionLatencies: Array<number> = []
  const baseRanks: Array<number> = []
  const predRanks: Array<number> = []
  const workFracs: Array<number> = []

  for (const rec of ordered) {
    if (rec.submittedAt < maxCompleted) overlapping += 1
    maxCompleted = Math.max(maxCompleted, rec.completedAt)

    if (!rec.valid) {
      const reason = rec.exclusionReason ?? "incomplete"
      excludedRuns.push({
        runId: rec.commit,
        commit: rec.commit,
        reason,
        ...(rec.exclusionDetail === undefined ? {} : { detail: rec.exclusionDetail })
      })
      excludedByReason[reason] += 1
      continue
    }

    if (
      rec.baselineProfileDigest !== rec.resourceProfileDigest ||
      rec.predictiveProfileDigest !== rec.resourceProfileDigest
    ) {
      pairingIntegrityValid = false
      excludedRuns.push({
        runId: rec.commit,
        commit: rec.commit,
        reason: "pairing_mismatch",
        detail: "Baseline and predictive resource/cache profiles did not match."
      })
      excludedByReason.pairing_mismatch += 1
      continue
    }

    const badTarget = [...rec.conventional.targets, ...rec.predictive.targets].find((t) =>
      INVALID_TARGET_STATUSES.has(t.status)
    )
    if (badTarget !== undefined) {
      const reason = badTarget.status as ExclusionReason
      excludedRuns.push({
        runId: rec.commit,
        commit: rec.commit,
        reason,
        detail: `Target ${badTarget.target} ended with non-valid status ${badTarget.status}`
      })
      excludedByReason[reason] += 1
      excludedJobsByReason[reason] += 1
      continue
    }

    const expected = new Set(rec.conventional.targets.map((t) => t.target))
    const actual = new Set(rec.predictive.targets.map((t) => t.target))
    if (
      rec.repo !== entry.repo || seen.has(rec.commit) || rec.completedAt < rec.submittedAt ||
      expected.size === 0 || expected.size !== rec.conventional.targets.length ||
      actual.size !== rec.predictive.targets.length || expected.size !== actual.size ||
      rec.conventional.targets.some((t) => t.phase !== "baseline" || !actual.has(t.target)) ||
      rec.predictive.targets.some((t) => t.phase === "baseline")
    ) {
      pairingIntegrityValid = false
      excludedRuns.push({
        runId: rec.commit,
        commit: rec.commit,
        reason: "pairing_mismatch",
        detail: "Expected one complete, unique pair with the same repository and targets."
      })
      excludedByReason.pairing_mismatch += 1
      continue
    }
    seen.add(rec.commit)
    includedRuns += 1
    evaluatedObservations += rec.conventional.targets.length
    scoringLatencies.push(rec.predictive.scoringMs)
    if (rec.predictive.extractionMs !== null) extractionLatencies.push(rec.predictive.extractionMs)
    const selected = new Set(
      rec.predictive.targets.filter((t) => t.phase === "predictive-selected").map((t) => t.target)
    )
    criticalSkips += Math.max(
      rec.predictive.criticalSkips,
      rec.conventional.targets.filter((t) => t.critical && !selected.has(t.target)).length
    )

    const attributedInBase = rec.conventional.targets.filter(
      (t) => t.status === "failed" && t.attribution === "attributed-regression"
    )
    const attributedNames = new Set(attributedInBase.map((t) => t.target))
    const criticalAttributed = new Set(attributedInBase.filter((t) => t.critical).map((t) => t.target))
    const selectedPred = rec.predictive.targets.filter((t) =>
      t.phase === "predictive-selected" && t.status === "failed" && t.attribution === "attributed-regression"
    )
    const selectedNames = new Set(selectedPred.map((t) => t.target))

    const overhead = rec.predictive.startupMs + (rec.predictive.extractionMs ?? 0) + rec.predictive.scoringMs +
      rec.predictive.amortizedTrainMs
    totalOverheadMs += overhead
    let commitPredCompute = rec.predictive.selectedComputeMs + overhead

    const hasFlake = rec.conventional.targets.some((t) => t.status === "flaky")
    const hasPreexisting = rec.conventional.targets.some((t) => t.attribution === "preexisting-failure")
    const hasFirstSeen = rec.conventional.targets.some((t) => t.attribution === "first-seen-failure")
    for (const t of rec.conventional.targets) if (t.status === "flaky") flakyObservations += 1

    if (attributedNames.size > 0) {
      attributedRegressionChanges += 1
      attributedRegressionTargets += attributedNames.size
      let caughtAny = false
      for (const name of attributedNames) {
        if (selectedNames.has(name)) {
          caughtAttributedTargets += 1
          caughtAny = true
        }
      }

      const baseRank = rec.conventional.targets.findIndex((t) => attributedNames.has(t.target)) + 1
      const predRank = rec.predictive.targets.findIndex((t) => attributedNames.has(t.target)) + 1
      {
        baseRanks.push(baseRank)
        predRanks.push(predRank)
        if (predRank < baseRank) newlyRedWins += 1
        else if (predRank > baseRank) newlyRedLosses += 1
        else newlyRedTies += 1
      }

      const totalWork = rec.conventional.targets.reduce((acc, t) => acc + Math.max(1, t.durationMs), 0)
      let cumWork = 0
      for (const t of rec.predictive.targets) {
        cumWork += Math.max(1, t.durationMs)
        if (attributedNames.has(t.target)) {
          workFracs.push(cumWork / Math.max(1, totalWork))
          break
        }
      }

      const baseFirst = rec.conventional.firstAttributedRegressionMs ?? rec.conventional.totalWallMs
      baseFirstActionableMs.push(baseFirst)
      if (caughtAny && rec.predictive.firstAttributedRegressionMs !== null) {
        caughtAttributedChanges += 1
        predFirstActionableMs.push(rec.predictive.firstAttributedRegressionMs)
      } else {
        predFirstActionableMs.push(rec.predictive.selectedWallMs + baseFirst)
        commitPredCompute += rec.predictive.verificationRemainderComputeMs
        totalFallbackComputeMs += rec.predictive.verificationRemainderComputeMs
      }

      if (criticalAttributed.size > 0) {
        criticalRegressionChanges += 1
        criticalRegressionTargets += criticalAttributed.size
        caughtCriticalChanges += Number([...criticalAttributed].every((name) => selectedNames.has(name)))
      }
    } else if (hasPreexisting) {
      preexistingFailureChanges += 1
    } else if (hasFirstSeen) {
      firstSeenFailureChanges += 1
    } else if (!hasFlake && rec.conventional.targets.every((t) => t.status === "passed")) {
      greenChanges += 1
      baseGreenMs.push(rec.conventional.totalWallMs)
      predGreenMs.push(rec.predictive.selectedWallMs)
    }

    totalBaseCompute += rec.conventional.totalComputeMs
    totalPredCompute += commitPredCompute
    baseComputeSeries.push(rec.conventional.totalComputeMs)
    predComputeSeries.push(commitPredCompute)
  }

  const freshAccounting: ExclusionAccounting = {
    totalRawRuns: includedRuns + excludedRuns.length,
    includedRuns,
    excludedRuns,
    excludedByReason,
    excludedJobsByReason,
    accountingValid: true
  }
  const exclusions = options.priorExclusions === undefined
    ? freshAccounting
    : mergeExclusionAccounting([options.priorExclusions, freshAccounting])

  // Package recipes do not reproduce CI. Keep exact wall times in receipts,
  // without crediting installation variance to the predictor.
  if (provenance === "package-build") {
    baseGreenMs.length =
      predGreenMs.length =
      baseComputeSeries.length =
      predComputeSeries.length =
        0
  }
  const firstMedian = bootstrapSpeedupInterval95(baseFirstActionableMs, predFirstActionableMs, 0.5, seed + 1, 1)
  const firstP95 = bootstrapSpeedupInterval95(
    baseFirstActionableMs,
    predFirstActionableMs,
    0.95,
    seed + 2,
    HARD_GATE_THRESHOLDS.minPercentileP95Samples
  )
  const greenMedian = bootstrapSpeedupInterval95(baseGreenMs, predGreenMs, 0.5, seed + 3, 1)
  const netCompute = bootstrapComputeReduction95(baseComputeSeries, predComputeSeries, seed + 4)

  const report: RepoBenchmarkReport = {
    repo: entry.repo,
    slug: resolveRepoSlug(entry),
    commit: entry.commit,
    workflowId: entry.workflowId,
    ecosystem: entry.ecosystem ?? "typescript",
    mode: "fresh-paired",
    stage,
    provenance,
    sampleCounts: {
      pinnedRunIds: entry.runIds.length,
      historyRuns: options.historyRuns ?? 0,
      evaluatedRuns: includedRuns,
      evaluatedObservations,
      attributedRegressionChanges,
      attributedRegressionTargets,
      criticalRegressionChanges,
      criticalRegressionTargets,
      preexistingFailureChanges,
      firstSeenFailureChanges,
      flakyObservations,
      greenChanges
    },
    exclusions,
    chronology: {
      strictlyMonotonic: inversions === 0,
      overlappingRunsBuffered: overlapping,
      inversionsDetected: inversions,
      preHoldoutCutoffFrozen: false,
      noFinalTestTuning: false
    },
    pairingIntegrityValid,
    recall: {
      actualRegressionChangeRecall: wilsonInterval95(caughtAttributedChanges, attributedRegressionChanges),
      actualRegressionTargetRecall: wilsonInterval95(caughtAttributedTargets, attributedRegressionTargets),
      criticalRegressionRecall: wilsonInterval95(caughtCriticalChanges, criticalRegressionChanges),
      criticalSkips,
      missedAttributedRegressionChanges: attributedRegressionChanges - caughtAttributedChanges,
      missedCriticalRegressionChanges: criticalRegressionChanges - caughtCriticalChanges
    },
    feedbackTiming: {
      firstActionableMedianSpeedup: firstMedian,
      firstActionableP95Speedup: firstP95,
      baselineFirstActionableP50Ms: empiricalPercentile(baseFirstActionableMs, 0.5, 1),
      predictiveFirstActionableP50Ms: empiricalPercentile(predFirstActionableMs, 0.5, 1),
      baselineFirstActionableP95Ms: empiricalPercentile(
        baseFirstActionableMs,
        0.95,
        HARD_GATE_THRESHOLDS.minPercentileP95Samples
      ),
      predictiveFirstActionableP95Ms: empiricalPercentile(
        predFirstActionableMs,
        0.95,
        HARD_GATE_THRESHOLDS.minPercentileP95Samples
      ),
      greenMedianSpeedup: greenMedian,
      baselineGreenP50Ms: empiricalPercentile(baseGreenMs, 0.5, 1),
      predictiveGreenP50Ms: empiricalPercentile(predGreenMs, 0.5, 1)
    },
    rankingDiagnostics: {
      baselineFirstAttributedRankMean: meanOrNull(baseRanks),
      predictiveFirstAttributedRankMean: meanOrNull(predRanks),
      newlyRedWins,
      newlyRedLosses,
      newlyRedTies,
      workFractionToFirstAttributedP50: empiricalPercentile(workFracs, 0.5, 1),
      workFractionToFirstAttributedP90: empiricalPercentile(workFracs, 0.9, 1)
    },
    compute: {
      baselineComputeMs: totalBaseCompute,
      predictiveComputeMs: totalPredCompute,
      overheadMs: totalOverheadMs,
      missedRegressionFallbackComputeMs: totalFallbackComputeMs,
      netComputeReduction: netCompute
    },
    latency: {
      scoring: summarizeLatency(scoringLatencies),
      graphExtraction: summarizeLatency(extractionLatencies),
      trainMs: options.trainMs ?? null
    },
    externalConstraints: [...(options.externalConstraints ?? [])]
  }

  return {
    report,
    raw: {
      baselineFirstActionableMs: baseFirstActionableMs,
      predictiveFirstActionableMs: predFirstActionableMs,
      baselineGreenMs: baseGreenMs,
      predictiveGreenMs: predGreenMs,
      baselineComputeMs: baseComputeSeries,
      predictiveComputeMs: predComputeSeries,
      scoringLatenciesMs: scoringLatencies,
      extractionLatenciesMs: extractionLatencies,
      caughtAttributedChanges,
      totalAttributedChanges: attributedRegressionChanges,
      caughtCriticalChanges,
      totalCriticalChanges: criticalRegressionChanges,
      criticalSkips
    }
  }
}

/**
 * Produce an empty repository benchmark bundle recording an explicit external
 * constraint when isolated execution could not proceed.
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {never}
 */
export const blockedRepoBenchmarkBundle = (
  entry: PinnedRepoEntry,
  mode: BenchmarkMode,
  stage: Stage,
  constraint: string
): RepoBenchmarkBundle => ({
  report: {
    repo: entry.repo,
    slug: resolveRepoSlug(entry),
    commit: entry.commit,
    workflowId: entry.workflowId,
    ecosystem: entry.ecosystem ?? "typescript",
    mode,
    stage,
    provenance: mode === "fresh-paired" ? "package-build" : "historical-gh-replay",
    sampleCounts: {
      pinnedRunIds: entry.runIds.length,
      historyRuns: 0,
      evaluatedRuns: 0,
      evaluatedObservations: 0,
      attributedRegressionChanges: 0,
      attributedRegressionTargets: 0,
      criticalRegressionChanges: 0,
      criticalRegressionTargets: 0,
      preexistingFailureChanges: 0,
      firstSeenFailureChanges: 0,
      flakyObservations: 0,
      greenChanges: 0
    },
    exclusions: emptyExclusionAccounting(0),
    chronology: {
      strictlyMonotonic: true,
      overlappingRunsBuffered: 0,
      inversionsDetected: 0,
      preHoldoutCutoffFrozen: false,
      noFinalTestTuning: false
    },
    pairingIntegrityValid: false,
    recall: {
      actualRegressionChangeRecall: wilsonInterval95(0, 0),
      actualRegressionTargetRecall: wilsonInterval95(0, 0),
      criticalRegressionRecall: wilsonInterval95(0, 0),
      criticalSkips: 0,
      missedAttributedRegressionChanges: 0,
      missedCriticalRegressionChanges: 0
    },
    feedbackTiming: {
      firstActionableMedianSpeedup: bootstrapSpeedupInterval95([], [], 0.5, 1, 1),
      firstActionableP95Speedup: bootstrapSpeedupInterval95(
        [],
        [],
        0.95,
        2,
        HARD_GATE_THRESHOLDS.minPercentileP95Samples
      ),
      baselineFirstActionableP50Ms: null,
      predictiveFirstActionableP50Ms: null,
      baselineFirstActionableP95Ms: null,
      predictiveFirstActionableP95Ms: null,
      greenMedianSpeedup: bootstrapSpeedupInterval95([], [], 0.5, 3, 1),
      baselineGreenP50Ms: null,
      predictiveGreenP50Ms: null
    },
    rankingDiagnostics: {
      baselineFirstAttributedRankMean: null,
      predictiveFirstAttributedRankMean: null,
      newlyRedWins: 0,
      newlyRedLosses: 0,
      newlyRedTies: 0,
      workFractionToFirstAttributedP50: null,
      workFractionToFirstAttributedP90: null
    },
    compute: {
      baselineComputeMs: 0,
      predictiveComputeMs: 0,
      overheadMs: 0,
      missedRegressionFallbackComputeMs: 0,
      netComputeReduction: bootstrapComputeReduction95([], [], 4)
    },
    latency: {
      scoring: summarizeLatency([]),
      graphExtraction: summarizeLatency([]),
      trainMs: null
    },
    externalConstraints: [constraint]
  },
  raw: {
    baselineFirstActionableMs: [],
    predictiveFirstActionableMs: [],
    baselineGreenMs: [],
    predictiveGreenMs: [],
    baselineComputeMs: [],
    predictiveComputeMs: [],
    scoringLatenciesMs: [],
    extractionLatenciesMs: [],
    caughtAttributedChanges: 0,
    totalAttributedChanges: 0,
    caughtCriticalChanges: 0,
    totalCriticalChanges: 0,
    criticalSkips: 0
  }
})
