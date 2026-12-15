/**
 * Multi-repository aggregator assembling repeatable, canonical-digested
 * `PredictiveBenchmarkReport` artifacts with pooled uncertainty intervals,
 * macro-averages, hard product gates, ambitious goals and release
 * certification verdicts.
 *
 * Pure and portable across Node, Bun, browsers and Cloudflare Workers.
 *
 * @throws {never}
 * @since 1.0.0
 */

import { buildCertificationVerdict, evaluateAmbitiousGoals, evaluateHardGates } from "./BenchmarkGates.ts"
import type { RepoBenchmarkBundle } from "./BenchmarkHistorical.ts"
import type { AggregateBenchmarkReport, PredictiveBenchmarkReport } from "./BenchmarkReportSchema.ts"
import {
  BENCHMARK_SCHEMA_VERSION,
  type BenchmarkMode,
  type BenchmarkScope,
  HARD_GATE_THRESHOLDS,
  type PairingResourceProfile
} from "./BenchmarkSchema.ts"
import {
  bootstrapComputeReduction95,
  bootstrapSpeedupInterval95,
  summarizeLatency,
  wilsonInterval95
} from "./BenchmarkStats.ts"
import { FEATURE_VERSION, type Stage } from "./Contract.ts"
import { canonicalDigest, compareText } from "./Rules.ts"

/**
 * Input parameters to assemble a complete versioned `PredictiveBenchmarkReport`.
 *
 * @category models
 * @since 1.0.0
 */
export interface BuildBenchmarkReportParams {
  readonly generatedAt: string
  readonly smithersCommit: string
  readonly mode: BenchmarkMode
  readonly scope: BenchmarkScope
  readonly stage: Stage
  readonly seed: number
  readonly configDigest?: string | undefined
  readonly workers?: number | undefined
  readonly holdoutFraction: number
  readonly corpusDigest: string
  readonly resourceProfile: PairingResourceProfile | null
  readonly bundles: ReadonlyArray<RepoBenchmarkBundle>
  readonly externalConstraints?: ReadonlyArray<string> | undefined
}

const meanOrNull = (values: ReadonlyArray<number>): number | null =>
  values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length

/**
 * Aggregate per-repository benchmark bundles into a complete, repeatable,
 * versioned `PredictiveBenchmarkReport` with pooled + macro metrics, hard
 * product gates, ambitious goals and release certification verdict.
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {never}
 */
export const buildBenchmarkReport = (params: BuildBenchmarkReportParams): PredictiveBenchmarkReport => {
  const orderedBundles = [...params.bundles].sort((a, b) => compareText(a.report.repo, b.report.repo))
  const repos = orderedBundles.map((bundle) => bundle.report)

  const pooledBaseFirst: Array<number> = []
  const pooledPredFirst: Array<number> = []
  const pooledBaseGreen: Array<number> = []
  const pooledPredGreen: Array<number> = []
  const pooledBaseCompute: Array<number> = []
  const pooledPredCompute: Array<number> = []
  const pooledScoring: Array<number> = []
  const pooledExtraction: Array<number> = []

  let caughtAttributed = 0
  let totalAttributed = 0
  let caughtCritical = 0
  let totalCritical = 0
  let criticalSkips = 0
  let totalBaseComputeMs = 0
  let totalPredComputeMs = 0
  let totalOverheadMs = 0
  let totalRawRuns = 0
  let totalIncludedRuns = 0
  let totalExcludedRuns = 0
  let totalEvaluatedHoldoutRuns = 0
  let totalGreenChanges = 0

  for (const bundle of orderedBundles) {
    for (const v of bundle.raw.baselineFirstActionableMs) pooledBaseFirst.push(v)
    for (const v of bundle.raw.predictiveFirstActionableMs) pooledPredFirst.push(v)
    for (const v of bundle.raw.baselineGreenMs) pooledBaseGreen.push(v)
    for (const v of bundle.raw.predictiveGreenMs) pooledPredGreen.push(v)
    for (const v of bundle.raw.baselineComputeMs) pooledBaseCompute.push(v)
    for (const v of bundle.raw.predictiveComputeMs) pooledPredCompute.push(v)
    for (const v of bundle.raw.scoringLatenciesMs) pooledScoring.push(v)
    for (const v of bundle.raw.extractionLatenciesMs) pooledExtraction.push(v)
    caughtAttributed += bundle.raw.caughtAttributedChanges
    totalAttributed += bundle.raw.totalAttributedChanges
    caughtCritical += bundle.raw.caughtCriticalChanges
    totalCritical += bundle.raw.totalCriticalChanges
    criticalSkips += bundle.raw.criticalSkips
    totalBaseComputeMs += bundle.report.compute.baselineComputeMs
    totalPredComputeMs += bundle.report.compute.predictiveComputeMs
    totalOverheadMs += bundle.report.compute.overheadMs
    totalRawRuns += bundle.report.exclusions.totalRawRuns
    totalIncludedRuns += bundle.report.exclusions.includedRuns
    totalExcludedRuns += bundle.report.exclusions.excludedRuns.length
    totalEvaluatedHoldoutRuns += bundle.report.sampleCounts.evaluatedRuns
    totalGreenChanges += bundle.report.sampleCounts.greenChanges
  }

  const reposWithRegressions = repos.filter((r) => r.sampleCounts.attributedRegressionChanges > 0)
  const maxRepoRegressions = reposWithRegressions.reduce(
    (max, r) => Math.max(max, r.sampleCounts.attributedRegressionChanges),
    0
  )
  const maxSingleRepoRegressionShare = totalAttributed === 0 ? null : maxRepoRegressions / totalAttributed

  const pooledActualRecall = wilsonInterval95(caughtAttributed, totalAttributed)
  const totalTargets = repos.reduce((sum, repo) => sum + repo.sampleCounts.attributedRegressionTargets, 0)
  const caughtTargets = repos.reduce(
    (sum, repo) =>
      sum +
      Math.round((repo.recall.actualRegressionTargetRecall.point ?? 0) * repo.sampleCounts.attributedRegressionTargets),
    0
  )
  const pooledTargetRecall = wilsonInterval95(caughtTargets, totalTargets)
  const pooledCriticalRecall = wilsonInterval95(caughtCritical, totalCritical)
  const pooledFirstMedian = bootstrapSpeedupInterval95(pooledBaseFirst, pooledPredFirst, 0.5, params.seed + 101, 1)
  const pooledFirstP95 = bootstrapSpeedupInterval95(
    pooledBaseFirst,
    pooledPredFirst,
    0.95,
    params.seed + 102,
    HARD_GATE_THRESHOLDS.minPercentileP95Samples
  )
  const pooledGreenMedian = bootstrapSpeedupInterval95(pooledBaseGreen, pooledPredGreen, 0.5, params.seed + 103, 1)
  const pooledNetCompute = bootstrapComputeReduction95(pooledBaseCompute, pooledPredCompute, params.seed + 104)
  const pooledScoringSummary = summarizeLatency(pooledScoring)
  const pooledExtractionSummary = summarizeLatency(pooledExtraction)

  const macroRecalls = repos
    .map((r) => r.recall.actualRegressionChangeRecall.point)
    .filter((v): v is number => v !== null)
  const macroComputes = repos
    .map((r) => r.compute.netComputeReduction.point)
    .filter((v): v is number => v !== null)
  const macroSpeedups = repos
    .map((r) => r.feedbackTiming.firstActionableMedianSpeedup.point)
    .filter((v): v is number => v !== null)

  const measured = repos.filter((repo) => repo.sampleCounts.evaluatedRuns > 0)
  const repositoriesEvaluated = new Set(measured.map((repo) => repo.repo.toLowerCase())).size
  const aggregate: AggregateBenchmarkReport = {
    repositoriesEvaluated,
    repositoriesWithAttributedRegressions: reposWithRegressions.length,
    maxSingleRepoRegressionShare,
    totalRawRuns,
    totalIncludedRuns,
    totalExcludedRuns,
    totalEvaluatedHoldoutRuns,
    totalAttributedRegressionChanges: totalAttributed,
    totalCriticalRegressionChanges: totalCritical,
    totalGreenChanges,
    pooledRecall: {
      actualRegressionChangeRecall: pooledActualRecall,
      actualRegressionTargetRecall: pooledTargetRecall,
      criticalRegressionRecall: pooledCriticalRecall,
      criticalSkips
    },
    pooledFeedbackTiming: {
      firstActionableMedianSpeedup: pooledFirstMedian,
      firstActionableP95Speedup: pooledFirstP95,
      greenMedianSpeedup: pooledGreenMedian
    },
    pooledCompute: {
      baselineComputeMs: totalBaseComputeMs,
      predictiveComputeMs: totalPredComputeMs,
      overheadMs: totalOverheadMs,
      netComputeReduction: pooledNetCompute
    },
    macroAverages: {
      actualRegressionRecall: meanOrNull(macroRecalls),
      netComputeReduction: meanOrNull(macroComputes),
      firstActionableMedianSpeedup: meanOrNull(macroSpeedups)
    },
    bestPossibleFeedback: summarizeLatency(orderedBundles.flatMap((b) => b.raw.bestPossibleFeedbackMs ?? [])),
    observedFeedback: summarizeLatency(orderedBundles.flatMap((b) => b.raw.observedFeedbackMs ?? [])),
    allChecks: [...new Set(orderedBundles.flatMap((b) => b.raw.allChecks?.map((row) => row.workers) ?? []))].map(
      (workers) => {
        const rows = orderedBundles.flatMap((b) => b.raw.allChecks ?? []).filter((row) => row.workers === workers)
        const control = rows.flatMap((row) => row.controlMs)
        const prioritized = rows.flatMap((row) => row.priorityMs)
        return {
          workers,
          control: summarizeLatency(control),
          prioritized: summarizeLatency(prioritized),
          medianSpeedup: bootstrapSpeedupInterval95(control, prioritized, 0.5, params.seed + 101, 1),
          p95Speedup: bootstrapSpeedupInterval95(
            control,
            prioritized,
            0.95,
            params.seed + 102,
            HARD_GATE_THRESHOLDS.minPercentileP95Samples
          )
        }
      }
    ),
    pooledLatency: {
      scoring: pooledScoringSummary,
      graphExtraction: pooledExtractionSummary
    }
  }

  const allConstraints = [
    ...(params.externalConstraints ?? []),
    ...repos.flatMap((r) => r.externalConstraints.map((msg) => `${r.repo}: ${msg}`))
  ]

  const gateInput = {
    mode: params.mode,
    scope: params.scope,
    repositoriesEvaluated,
    repositoriesWithAttributedRegressions: reposWithRegressions.length,
    maxSingleRepoRegressionShare,
    allChronologyValid: repos.length > 0 &&
      repos.every((r) =>
        r.chronology.strictlyMonotonic && r.chronology.preHoldoutCutoffFrozen && r.chronology.noFinalTestTuning
      ),
    allPairingValid: repos.length > 0 && repos.every((r) => r.pairingIntegrityValid),
    allAccountingValid: repos.length > 0 && repos.every((r) => r.exclusions.accountingValid),
    // The built-in runner only measures package builds. No caller-provided
    // string or matching digest proves independent verification.
    allFreshRealProvenance: false,
    firstActionableMedianSpeedup: pooledFirstMedian,
    firstActionableP95Speedup: pooledFirstP95,
    // Catching one failure on a change cannot conceal skipped failing jobs.
    actualRegressionRecall: (pooledTargetRecall.lower95 ?? 0) < (pooledActualRecall.lower95 ?? 0)
      ? pooledTargetRecall
      : pooledActualRecall,
    criticalRegressionRecall: pooledCriticalRecall,
    criticalSkips,
    netComputeReduction: pooledNetCompute,
    scoringLatency: pooledScoringSummary,
    graphExtractionLatency: pooledExtractionSummary,
    greenMedianSpeedup: pooledGreenMedian
  }

  const hardGates = evaluateHardGates(gateInput)
  const ambitiousGoals = evaluateAmbitiousGoals(gateInput)
  const certification = buildCertificationVerdict(params.mode, params.scope, hardGates, allConstraints)

  const deterministicCore = {
    schemaVersion: BENCHMARK_SCHEMA_VERSION,
    smithersCommit: params.smithersCommit,
    predictorFeatureVersion: FEATURE_VERSION,
    configDigest: params.configDigest ?? "unspecified",
    mode: params.mode,
    scope: params.scope,
    stage: params.stage,
    seed: params.seed,
    holdoutFraction: params.holdoutFraction,
    workers: params.workers ?? params.resourceProfile?.workers ?? 4,
    corpusDigest: params.corpusDigest,
    resourceProfile: params.resourceProfile,
    repos,
    aggregate,
    hardGates,
    ambitiousGoals,
    certification,
    externalConstraints: allConstraints
  }

  return {
    ...deterministicCore,
    generatedAt: params.generatedAt,
    reportDigest: canonicalDigest(deterministicCore)
  }
}
