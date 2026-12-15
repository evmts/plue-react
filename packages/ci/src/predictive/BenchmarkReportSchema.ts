/**
 * Output schemas for versioned Smithers Predictive CI benchmark reports,
 * uncertainty intervals, latency summaries, hard product gates, per-repository
 * and aggregate metrics, and release certification verdicts.
 *
 * Pure and portable across Node, Bun, browsers and Cloudflare Workers.
 *
 * @throws {never}
 * @since 1.0.0
 */

import * as Schema from "effect/Schema"
import {
  BENCHMARK_SCHEMA_VERSION,
  BenchmarkMode,
  BenchmarkScope,
  ExclusionAccounting,
  PairingResourceProfile
} from "./BenchmarkSchema.ts"

const COMMIT_HEX_40 = /^[0-9a-f]{40}$/
const OWNER_REPO = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/

const posInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const nonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const nonNegFinite = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const unitInterval = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1))

/**
 * Point estimate with 95% statistical uncertainty bounds and exact sample size.
 *
 * @category schemas
 * @since 1.0.0
 */
export const UncertaintyInterval = Schema.Struct({
  point: Schema.NullOr(Schema.Finite),
  lower95: Schema.NullOr(Schema.Finite),
  upper95: Schema.NullOr(Schema.Finite),
  method: Schema.Literals(["wilson-95", "bootstrap-percentile-95", "empirical-nearest-rank"]),
  sampleSize: nonNegInt
})

/**
 * A decoded `UncertaintyInterval`.
 *
 * @category models
 * @since 1.0.0
 */
export type UncertaintyInterval = typeof UncertaintyInterval.Type

/**
 * Empirical nearest-rank latency distribution (`p95Ms` is `null` below 20
 * samples; `p99Ms` is `null` below 100 samples).
 *
 * @category schemas
 * @since 1.0.0
 */
export const LatencySummary = Schema.Struct({
  sampleSize: nonNegInt,
  p50Ms: Schema.NullOr(nonNegFinite),
  p95Ms: Schema.NullOr(nonNegFinite),
  p99Ms: Schema.NullOr(nonNegFinite),
  meanMs: Schema.NullOr(nonNegFinite),
  maxMs: Schema.NullOr(nonNegFinite)
})

/**
 * A decoded `LatencySummary`.
 *
 * @category models
 * @since 1.0.0
 */
export type LatencySummary = typeof LatencySummary.Type

/**
 * Gate evaluation status. Only `"pass"` satisfies release certification.
 *
 * @category schemas
 * @since 1.0.0
 */
export const GateStatus = Schema.Literals([
  "pass",
  "fail",
  "underpowered",
  "unmeasured",
  "not-certifying-mode"
])

/**
 * A decoded `GateStatus`.
 *
 * @category models
 * @since 1.0.0
 */
export type GateStatus = typeof GateStatus.Type

/**
 * Canonical identifiers for every binding hard product gate.
 *
 * @category schemas
 * @since 1.0.0
 */
export const HardGateId = Schema.Literals([
  "first_actionable_regression_median_speedup",
  "first_actionable_regression_p95_speedup",
  "actual_regression_recall",
  "critical_regression_recall",
  "net_compute_reduction",
  "scoring_latency_p95_ms",
  "graph_extraction_latency_p95_ms",
  "multi_repo_independent_evidence"
])

/**
 * A decoded `HardGateId`.
 *
 * @category models
 * @since 1.0.0
 */
export type HardGateId = typeof HardGateId.Type

/**
 * Detailed machine-readable verdict for one binding product gate.
 *
 * @category schemas
 * @since 1.0.0
 */
export const HardGateVerdict = Schema.Struct({
  id: HardGateId,
  label: Schema.NonEmptyString,
  status: GateStatus,
  certifiable: Schema.Boolean,
  comparator: Schema.Literals([">=", "<", "==="]),
  threshold: Schema.Finite,
  observed: Schema.NullOr(Schema.Finite),
  uncertainty: Schema.NullOr(UncertaintyInterval),
  sampleSize: nonNegInt,
  minRequiredSamples: nonNegInt,
  gap: Schema.NullOr(Schema.Finite),
  meetsSamplePointEstimate: Schema.Boolean,
  reason: Schema.NonEmptyString
})

/**
 * A decoded `HardGateVerdict`.
 *
 * @category models
 * @since 1.0.0
 */
export type HardGateVerdict = typeof HardGateVerdict.Type

/**
 * Detailed verdict for an ambitious non-blocking optimization goal.
 *
 * @category schemas
 * @since 1.0.0
 */
export const AmbitiousGoalVerdict = Schema.Struct({
  id: Schema.Literals(["median_green_verification_speedup"]),
  label: Schema.NonEmptyString,
  status: GateStatus,
  threshold: Schema.Finite,
  observed: Schema.NullOr(Schema.Finite),
  uncertainty: Schema.NullOr(UncertaintyInterval),
  sampleSize: nonNegInt,
  minRequiredSamples: nonNegInt,
  gap: Schema.NullOr(Schema.Finite),
  reason: Schema.NonEmptyString
})

/**
 * A decoded `AmbitiousGoalVerdict`.
 *
 * @category models
 * @since 1.0.0
 */
export type AmbitiousGoalVerdict = typeof AmbitiousGoalVerdict.Type

/**
 * Chronological isolation and leakage audit summary.
 *
 * @category schemas
 * @since 1.0.0
 */
export const ChronologyAudit = Schema.Struct({
  strictlyMonotonic: Schema.Boolean,
  overlappingRunsBuffered: nonNegInt,
  inversionsDetected: nonNegInt,
  preHoldoutCutoffFrozen: Schema.Boolean,
  noFinalTestTuning: Schema.Boolean
})

/**
 * A decoded `ChronologyAudit`.
 *
 * @category models
 * @since 1.0.0
 */
export type ChronologyAudit = typeof ChronologyAudit.Type

/**
 * Per-repository benchmark summary metrics (used for both historical replay and
 * fresh paired execution reports).
 *
 * @category schemas
 * @since 1.0.0
 */
export const RepoBenchmarkReport = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(OWNER_REPO)),
  slug: Schema.NonEmptyString,
  commit: Schema.String.check(Schema.isPattern(COMMIT_HEX_40)),
  workflowId: posInt,
  ecosystem: Schema.NonEmptyString,
  mode: BenchmarkMode,
  stage: Schema.NonEmptyString,
  provenance: Schema.Literals(["imported-pairs", "historical-gh-replay", "package-build"]),
  sampleCounts: Schema.Struct({
    pinnedRunIds: nonNegInt,
    historyRuns: nonNegInt,
    evaluatedRuns: nonNegInt,
    evaluatedObservations: nonNegInt,
    attributedRegressionChanges: nonNegInt,
    attributedRegressionTargets: nonNegInt,
    criticalRegressionChanges: nonNegInt,
    criticalRegressionTargets: nonNegInt,
    preexistingFailureChanges: nonNegInt,
    firstSeenFailureChanges: nonNegInt,
    flakyObservations: nonNegInt,
    greenChanges: nonNegInt
  }),
  exclusions: ExclusionAccounting,
  chronology: ChronologyAudit,
  pairingIntegrityValid: Schema.Boolean,
  recall: Schema.Struct({
    actualRegressionChangeRecall: UncertaintyInterval,
    actualRegressionTargetRecall: UncertaintyInterval,
    criticalRegressionRecall: UncertaintyInterval,
    criticalSkips: nonNegInt,
    missedAttributedRegressionChanges: nonNegInt,
    missedCriticalRegressionChanges: nonNegInt
  }),
  feedbackTiming: Schema.Struct({
    firstActionableMedianSpeedup: UncertaintyInterval,
    firstActionableP95Speedup: UncertaintyInterval,
    baselineFirstActionableP50Ms: Schema.NullOr(nonNegFinite),
    predictiveFirstActionableP50Ms: Schema.NullOr(nonNegFinite),
    baselineFirstActionableP95Ms: Schema.NullOr(nonNegFinite),
    predictiveFirstActionableP95Ms: Schema.NullOr(nonNegFinite),
    greenMedianSpeedup: UncertaintyInterval,
    baselineGreenP50Ms: Schema.NullOr(nonNegFinite),
    predictiveGreenP50Ms: Schema.NullOr(nonNegFinite)
  }),
  rankingDiagnostics: Schema.Struct({
    baselineFirstAttributedRankMean: Schema.NullOr(nonNegFinite),
    predictiveFirstAttributedRankMean: Schema.NullOr(nonNegFinite),
    newlyRedWins: nonNegInt,
    newlyRedLosses: nonNegInt,
    newlyRedTies: nonNegInt,
    workFractionToFirstAttributedP50: Schema.NullOr(unitInterval),
    workFractionToFirstAttributedP90: Schema.NullOr(unitInterval)
  }),
  compute: Schema.Struct({
    baselineComputeMs: nonNegFinite,
    predictiveComputeMs: nonNegFinite,
    overheadMs: nonNegFinite,
    missedRegressionFallbackComputeMs: nonNegFinite,
    netComputeReduction: UncertaintyInterval
  }),
  latency: Schema.Struct({
    scoring: LatencySummary,
    graphExtraction: LatencySummary,
    trainMs: Schema.NullOr(nonNegFinite)
  }),
  externalConstraints: Schema.Array(Schema.String)
})

/**
 * A decoded `RepoBenchmarkReport`.
 *
 * @category models
 * @since 1.0.0
 */
export type RepoBenchmarkReport = typeof RepoBenchmarkReport.Type

/**
 * Aggregate cross-repository metrics (pooled + macro-averaged).
 *
 * @category schemas
 * @since 1.0.0
 */
export const AggregateBenchmarkReport = Schema.Struct({
  repositoriesEvaluated: nonNegInt,
  repositoriesWithAttributedRegressions: nonNegInt,
  maxSingleRepoRegressionShare: Schema.NullOr(unitInterval),
  totalRawRuns: nonNegInt,
  totalIncludedRuns: nonNegInt,
  totalExcludedRuns: nonNegInt,
  totalEvaluatedHoldoutRuns: nonNegInt,
  totalAttributedRegressionChanges: nonNegInt,
  totalCriticalRegressionChanges: nonNegInt,
  totalGreenChanges: nonNegInt,
  pooledRecall: Schema.Struct({
    actualRegressionTargetRecall: UncertaintyInterval,
    actualRegressionChangeRecall: UncertaintyInterval,
    criticalRegressionRecall: UncertaintyInterval,
    criticalSkips: nonNegInt
  }),
  pooledFeedbackTiming: Schema.Struct({
    firstActionableMedianSpeedup: UncertaintyInterval,
    firstActionableP95Speedup: UncertaintyInterval,
    greenMedianSpeedup: UncertaintyInterval
  }),
  pooledCompute: Schema.Struct({
    baselineComputeMs: nonNegFinite,
    predictiveComputeMs: nonNegFinite,
    overheadMs: nonNegFinite,
    netComputeReduction: UncertaintyInterval
  }),
  macroAverages: Schema.Struct({
    actualRegressionRecall: Schema.NullOr(unitInterval),
    netComputeReduction: Schema.NullOr(Schema.Finite),
    firstActionableMedianSpeedup: Schema.NullOr(nonNegFinite)
  }),
  bestPossibleFeedback: LatencySummary,
  observedFeedback: LatencySummary,
  allChecks: Schema.Array(Schema.Struct({
    workers: nonNegInt,
    control: LatencySummary,
    prioritized: LatencySummary,
    medianSpeedup: UncertaintyInterval,
    p95Speedup: UncertaintyInterval
  })),
  pooledLatency: Schema.Struct({
    scoring: LatencySummary,
    graphExtraction: LatencySummary
  })
})

/**
 * A decoded `AggregateBenchmarkReport`.
 *
 * @category models
 * @since 1.0.0
 */
export type AggregateBenchmarkReport = typeof AggregateBenchmarkReport.Type

/**
 * Product certification verdict enforcing that required checks stay mandatory
 * and claims remain preview-only until every hard product gate passes on fresh
 * verified multi-repo full-corpus runs.
 *
 * @category schemas
 * @since 1.0.0
 */
export const CertificationVerdict = Schema.Struct({
  eligible: Schema.Literal(false),
  status: Schema.Literal("preview-only"),
  liveRequiredChecksMandatory: Schema.Literal(true),
  claimTier: Schema.Literal("preview-only"),
  passedHardGates: nonNegInt,
  totalHardGates: nonNegInt,
  blockers: Schema.Array(Schema.String)
})

/**
 * A decoded `CertificationVerdict`.
 *
 * @category models
 * @since 1.0.0
 */
export type CertificationVerdict = typeof CertificationVerdict.Type

/**
 * Complete versioned, comparable machine report emitted by a Predictive CI
 * benchmark run.
 *
 * @category schemas
 * @since 1.0.0
 */
export const PredictiveBenchmarkReport = Schema.Struct({
  schemaVersion: Schema.Literal(BENCHMARK_SCHEMA_VERSION),
  generatedAt: Schema.NonEmptyString,
  smithersCommit: Schema.NonEmptyString,
  predictorFeatureVersion: Schema.NonEmptyString,
  configDigest: Schema.NonEmptyString,
  mode: BenchmarkMode,
  scope: BenchmarkScope,
  stage: Schema.NonEmptyString,
  seed: Schema.Int,
  holdoutFraction: unitInterval,
  workers: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  corpusDigest: Schema.NonEmptyString,
  reportDigest: Schema.NonEmptyString,
  resourceProfile: Schema.NullOr(PairingResourceProfile),
  repos: Schema.Array(RepoBenchmarkReport),
  aggregate: AggregateBenchmarkReport,
  hardGates: Schema.Array(HardGateVerdict),
  ambitiousGoals: Schema.Array(AmbitiousGoalVerdict),
  certification: CertificationVerdict,
  externalConstraints: Schema.Array(Schema.String)
})

/**
 * A decoded `PredictiveBenchmarkReport`.
 *
 * @category models
 * @since 1.0.0
 */
export type PredictiveBenchmarkReport = typeof PredictiveBenchmarkReport.Type
