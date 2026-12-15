/**
 * Predictive CI data schemas and type contracts.
 *
 * All schemas are pure and portable across Node, Bun, browsers and
 * Cloudflare Workers.
 *
 * @throws {never}
 * @since 1.0.0
 */

import * as Schema from "effect/Schema"

/**
 * Current schema version for serialized predictive models and receipts.
 *
 * @category constants
 * @since 1.0.0
 */
export const SCHEMA_VERSION = 2

/**
 * Provenance classification distinguishing real production CI history from
 * local workspace runs, external imports and controlled synthetic benchmarks.
 *
 * @category schemas
 * @since 1.0.0
 */
export const DatasetProvenance = Schema.Literals([
  "real-production-ci",
  "real-local-workspace",
  "controlled-synthetic",
  "imported-external"
])

/**
 * A decoded `DatasetProvenance`.
 *
 * @category models
 * @since 1.0.0
 */
export type DatasetProvenance = typeof DatasetProvenance.Type

/**
 * Feature pipeline version embedded in every model digest and receipt so a
 * feature change never silently reuses stale weights.
 *
 * @category constants
 * @since 1.0.0
 */
export const FEATURE_VERSION = "predictive-features-v2"

/**
 * Delivery stages ordered from fastest agent feedback to deterministic release.
 *
 * @category schemas
 * @since 1.0.0
 */
export const Stage = Schema.Literals(["agent", "local", "draft", "pr", "merge", "release"])

/**
 * A decoded `Stage`.
 *
 * @category models
 * @since 1.0.0
 */
export type Stage = typeof Stage.Type

/**
 * Operating mode for Predictive CI.
 *
 * @category schemas
 * @since 1.0.0
 */
export const PredictiveMode = Schema.Literals(["off", "prioritize", "shadow", "select"])

/**
 * A decoded `PredictiveMode`.
 *
 * @category models
 * @since 1.0.0
 */
export type PredictiveMode = typeof PredictiveMode.Type

/**
 * Policy specification for a single delivery stage.
 *
 * @category models
 * @since 1.0.0
 */
export interface StagePolicy {
  readonly stage: Stage
  readonly targetChangeRecall: number
  readonly targetTestRecall: number
  readonly targetComputeSavings: number
  readonly allowSkipping: boolean
  readonly deterministicOnly: boolean
  readonly minGenuineFailingChanges: number
  readonly minShadowDays: number
  readonly densityExponent: number
  readonly maxMissRateBudget: number
}

const nonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const nonNegFinite = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const unitInterval = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1))

/**
 * Pre-dispatch compiler, import-closure, target-graph and test-file impact
 * evidence for one candidate target. All fields are bounded numeric or boolean
 * summaries with no raw source text or credentials.
 *
 * @category schemas
 * @since 1.0.0
 */
export const TargetImpact = Schema.Struct({
  directInputMatch: Schema.Boolean,
  affectedInputRatio: unitInterval,
  conservativeSelection: Schema.Boolean,
  importReachable: Schema.Boolean,
  importDistance: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  symbolOverlapRatio: unitInterval,
  affectedTestFiles: nonNegInt,
  affectedTestFileRatio: unitInterval,
  exportedSignatureChange: Schema.Boolean,
  runtimeBodyChange: Schema.Boolean,
  typeOnlyChange: Schema.Boolean,
  commentOnlyChange: Schema.Boolean,
  hasOpenImport: Schema.Boolean,
  unitGranularity: Schema.Boolean
})

/**
 * A decoded `TargetImpact`.
 *
 * @category models
 * @since 1.0.0
 */
export type TargetImpact = typeof TargetImpact.Type

/**
 * One recorded normal-mode observation of one change and one target.
 *
 * `failed` is true only when every recorded attempt failed; `flaky` is true
 * when attempts disagreed. Flaky observations are never genuine positives.
 *
 * @category schemas
 * @since 1.0.0
 */
export const PredictiveObservation = Schema.Struct({
  commit: Schema.NonEmptyString,
  at: Schema.Finite,
  runId: Schema.optionalKey(Schema.NonEmptyString),
  baseCommit: Schema.optionalKey(Schema.NonEmptyString),
  completedAt: Schema.optionalKey(Schema.Finite),
  /** Evaluation baseline only. Never forwarded to the scoring model in PendingChange. */
  jobStartedAt: Schema.optionalKey(Schema.Finite),
  diffUnknown: Schema.optionalKey(Schema.Boolean),
  target: Schema.NonEmptyString,
  project: Schema.String,
  files: Schema.Array(Schema.String),
  attempts: Schema.Array(Schema.Boolean),
  failed: Schema.Boolean,
  flaky: Schema.Boolean,
  durationMs: nonNegFinite,
  graphDistance: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  testCount: Schema.optionalKey(nonNegInt),
  changedLines: Schema.optionalKey(nonNegInt),
  authorHash: Schema.optionalKey(Schema.String),
  rule: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  mandatory: Schema.optionalKey(Schema.Boolean),
  dependencyCount: Schema.optionalKey(nonNegInt),
  dependentCount: Schema.optionalKey(nonNegInt),
  dependencies: Schema.optionalKey(Schema.Array(Schema.String)),
  impact: Schema.optionalKey(TargetImpact),
  repository: Schema.optionalKey(Schema.String),
  ecosystem: Schema.optionalKey(Schema.String)
}).check(Schema.makeFilter((entry) => {
  const passes = entry.attempts.includes(true)
  const fails = entry.attempts.includes(false)
  return entry.attempts.length > 0 && entry.failed === !passes && entry.flaky === (passes && fails)
}, { expected: "outcome consistent with attempts" }))

/**
 * A decoded `PredictiveObservation`.
 *
 * @category models
 * @since 1.0.0
 */
export type PredictiveObservation = typeof PredictiveObservation.Type

/**
 * Candidate target evaluated for a pending change before execution.
 *
 * @category schemas
 * @since 1.0.0
 */
export const CandidateTarget = Schema.Struct({
  target: Schema.NonEmptyString,
  project: Schema.String,
  graphDistance: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  testCount: Schema.optionalKey(nonNegInt),
  expectedDurationMs: Schema.optionalKey(nonNegFinite),
  rule: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  mandatory: Schema.optionalKey(Schema.Boolean),
  dependencyCount: Schema.optionalKey(nonNegInt),
  dependentCount: Schema.optionalKey(nonNegInt),
  dependencies: Schema.optionalKey(Schema.Array(Schema.String)),
  impact: Schema.optionalKey(TargetImpact),
  affectedTestPaths: Schema.optionalKey(Schema.Array(Schema.String))
})

/**
 * A decoded `CandidateTarget`.
 *
 * @category models
 * @since 1.0.0
 */
export type CandidateTarget = typeof CandidateTarget.Type

/**
 * Pending code change submitted for predictive selection and prioritization.
 *
 * @category schemas
 * @since 1.0.0
 */
export const PendingChange = Schema.Struct({
  commit: Schema.NonEmptyString,
  at: Schema.Finite,
  files: Schema.Array(Schema.String),
  diffUnknown: Schema.optionalKey(Schema.Boolean),
  changedLines: Schema.optionalKey(nonNegInt),
  authorHash: Schema.optionalKey(Schema.String),
  candidates: Schema.Array(CandidateTarget)
})

/**
 * A decoded `PendingChange`.
 *
 * @category models
 * @since 1.0.0
 */
export type PendingChange = typeof PendingChange.Type

/**
 * Mandatory and critical check protection rules. Targets matching these rules
 * are never skipped at any stage.
 *
 * @category schemas
 * @since 1.0.0
 */
export const MandatoryPolicy = Schema.Struct({
  mandatoryPatterns: Schema.Array(Schema.String),
  criticalTags: Schema.Array(Schema.String),
  criticalFilePatterns: Schema.Array(Schema.String),
  escalateAllOnCriticalFile: Schema.Boolean
})

/**
 * A decoded `MandatoryPolicy`.
 *
 * @category models
 * @since 1.0.0
 */
export type MandatoryPolicy = typeof MandatoryPolicy.Type

/**
 * Economic assumptions for net runner-second and dollar savings accounting.
 *
 * @category schemas
 * @since 1.0.0
 */
export const EconomicsConfig = Schema.Struct({
  runnerCostUsdPerSec: nonNegFinite,
  pricePerChangeUsd: nonNegFinite,
  parallelRunners: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  fixedOverheadMs: nonNegFinite
})

/**
 * A decoded `EconomicsConfig`.
 *
 * @category models
 * @since 1.0.0
 */
export type EconomicsConfig = typeof EconomicsConfig.Type

/**
 * Top signed feature contribution explaining why a target got its estimate.
 *
 * @category schemas
 * @since 1.0.0
 */
export const FeatureContribution = Schema.Struct({
  feature: Schema.NonEmptyString,
  value: Schema.Finite,
  contribution: Schema.Finite,
  direction: Schema.Literals(["increases-risk", "decreases-risk", "neutral"])
})

/**
 * A decoded `FeatureContribution`.
 *
 * @category models
 * @since 1.0.0
 */
export type FeatureContribution = typeof FeatureContribution.Type

/**
 * Machine-readable reason code for every run or skip decision.
 *
 * @category schemas
 * @since 1.0.0
 */
export const DecisionReasonCode = Schema.Literals([
  "mandatory",
  "stage-release",
  "kill-switch",
  "skipping-disabled",
  "diff-unavailable-fallback",
  "uncalibrated-fallback",
  "drift-fallback",
  "model-fallback",
  "critical-file-change",
  "new-target-protection",
  "recent-failure-protection",
  "above-score-cutoff",
  "above-density-cutoff",
  "top-k-floor",
  "shadow-would-skip",
  "prioritize-only",
  "predicted-safe"
])

/**
 * A decoded `DecisionReasonCode`.
 *
 * @category models
 * @since 1.0.0
 */
export type DecisionReasonCode = typeof DecisionReasonCode.Type

/**
 * Full decision and grounded explanation for a single candidate target.
 *
 * @category schemas
 * @since 1.0.0
 */
export const TargetDecision = Schema.Struct({
  target: Schema.NonEmptyString,
  decision: Schema.Literals(["run", "skip"]),
  shadowDecision: Schema.Literals(["run", "skip"]),
  mandatory: Schema.Boolean,
  probability: unitInterval,
  riskDensity: nonNegFinite,
  schedulingPriority: Schema.optionalKey(nonNegFinite),
  expectedDurationMs: nonNegFinite,
  priorityRank: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  reasonCode: DecisionReasonCode,
  summary: Schema.NonEmptyString,
  topSignals: Schema.Array(FeatureContribution),
  affectedTestPaths: Schema.optionalKey(Schema.Array(Schema.String))
})

/**
 * A decoded `TargetDecision`.
 *
 * @category models
 * @since 1.0.0
 */
export type TargetDecision = typeof TargetDecision.Type

/**
 * Calibrated cutoffs learned for one stage on a chronological calibration slice.
 *
 * @category schemas
 * @since 1.0.0
 */
export const StageCalibration = Schema.Struct({
  stage: Stage,
  scoreCutoff: unitInterval,
  densityCutoff: nonNegFinite,
  countCutoff: nonNegInt,
  densityExponent: nonNegFinite,
  calibrationChangeRecall: unitInterval,
  calibrationTestRecall: unitInterval,
  calibrationSelectionRate: unitInterval,
  calibrationComputeFraction: unitInterval,
  calibrationFailedChanges: nonNegInt,
  calibrationFailures: nonNegInt,
  wilsonChangeRecallLower95: unitInterval,
  meetsStageBar: Schema.Boolean
})

/**
 * A decoded `StageCalibration`.
 *
 * @category models
 * @since 1.0.0
 */
export type StageCalibration = typeof StageCalibration.Type

/**
 * Single pre-holdout frozen recall-curve operating point.
 *
 * @category schemas
 * @since 1.0.0
 */
export const FrozenCurveCutoff = Schema.Struct({
  targetRecall: unitInterval,
  maxComputeGoal: unitInterval,
  scoreCutoff: unitInterval,
  densityCutoff: nonNegFinite,
  countCutoff: nonNegInt,
  densityExponent: nonNegFinite
})

/**
 * A decoded `FrozenCurveCutoff`.
 *
 * @category models
 * @since 1.0.0
 */
export type FrozenCurveCutoff = typeof FrozenCurveCutoff.Type

/**
 * Complete set of pre-holdout frozen policy cutoffs evaluated without tuning
 * on unseen chronological holdouts.
 *
 * @category schemas
 * @since 1.0.0
 */
export const FrozenPolicyCutoffs = Schema.Struct({
  weeklyScoreCutoff: unitInterval,
  facebookScoreCutoff: unitInterval,
  facebookCountCutoff: nonNegInt,
  curveCutoffs: Schema.Array(FrozenCurveCutoff)
})

/**
 * A decoded `FrozenPolicyCutoffs`.
 *
 * @category models
 * @since 1.0.0
 */
export type FrozenPolicyCutoffs = typeof FrozenPolicyCutoffs.Type

/**
 * Reproducibility receipt pinned to every trained model and decision output.
 *
 * @category schemas
 * @since 1.0.0
 */
export const ReproducibilityReceipt = Schema.Struct({
  schemaVersion: Schema.Int,
  featureVersion: Schema.NonEmptyString,
  provenance: DatasetProvenance,
  modelDigest: Schema.NonEmptyString,
  configDigest: Schema.NonEmptyString,
  seed: Schema.Int,
  trainingCutoffAt: Schema.Finite,
  trainingChanges: nonNegInt,
  trainingObservations: nonNegInt,
  trainingGenuineFailures: nonNegInt,
  trainingGenuineFailingChanges: nonNegInt,
  trainingFlakyObservations: nonNegInt
})

/**
 * A decoded `ReproducibilityReceipt`.
 *
 * @category models
 * @since 1.0.0
 */
export type ReproducibilityReceipt = typeof ReproducibilityReceipt.Type

/**
 * Health and drift verdict evaluated continuously over rolling verification runs.
 *
 * @category schemas
 * @since 1.0.0
 */
export const DriftState = Schema.Struct({
  status: Schema.Literals(["healthy", "warning", "drifted", "stale", "insufficient-data"]),
  windowHours: nonNegFinite,
  evaluatedAt: Schema.Finite,
  observedChanges: nonNegInt,
  observedFailedChanges: nonNegInt,
  missedFailedChanges: nonNegInt,
  observedChangeRecall: Schema.optionalKey(unitInterval),
  scorePsi: nonNegFinite,
  brierScore: nonNegFinite,
  baselineBrierScore: nonNegFinite,
  reason: Schema.NonEmptyString
})

/**
 * A decoded `DriftState`.
 *
 * @category models
 * @since 1.0.0
 */
export type DriftState = typeof DriftState.Type

/**
 * Evidence gate verdict determining whether a stage is eligible to skip targets.
 *
 * @category schemas
 * @since 1.0.0
 */
export const EvidenceVerdict = Schema.Struct({
  weeklyPointEstimateWithinTarget: Schema.Boolean,
  weeklyTestRecall: Schema.optionalKey(unitInterval),
  weeklySelectionRate: Schema.optionalKey(unitInterval),
  facebookPointEstimateWithinTarget: Schema.Boolean,
  shadowDaysObserved: nonNegFinite,
  eligibleStages: Schema.Array(Stage),
  blockers: Schema.Array(Schema.String)
})

/**
 * A decoded `EvidenceVerdict`.
 *
 * @category models
 * @since 1.0.0
 */
export type EvidenceVerdict = typeof EvidenceVerdict.Type

/**
 * Repository-local configuration stored privately for Predictive CI.
 *
 * @category schemas
 * @since 1.0.0
 */
export const PredictiveConfig = Schema.Struct({
  enabled: Schema.Boolean,
  defaultStage: Stage,
  mode: PredictiveMode,
  mandatory: MandatoryPolicy,
  economics: EconomicsConfig,
  maxModelAgeHours: nonNegFinite,
  driftWindowHours: nonNegFinite
})

/**
 * A decoded `PredictiveConfig`.
 *
 * @category models
 * @since 1.0.0
 */
export type PredictiveConfig = typeof PredictiveConfig.Type
