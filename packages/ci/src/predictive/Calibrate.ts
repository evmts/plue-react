/**
 * Strictly chronological 3-way model training (fit / calibrate / validate),
 * stage calibration and honest evidence gating.
 *
 * Never fits calibrators, selects thresholds and grants eligibility on the
 * same slice, never uses realized run duration as a pre-execution feature and
 * never counts historical training span as prospective shadow operation.
 *
 * @throws {never}
 * @since 1.0.0
 */

import { groupChronologically, ingestCompletedBefore, toPendingChange } from "./Chronology.ts"
import {
  type DatasetProvenance,
  type DriftState,
  type EvidenceVerdict,
  FEATURE_VERSION,
  type FrozenPolicyCutoffs,
  type PredictiveConfig,
  type PredictiveObservation,
  type ReproducibilityReceipt,
  SCHEMA_VERSION,
  type Stage,
  type StageCalibration
} from "./Contract.ts"
import {
  type CalibrationSample,
  evaluateCutoffs,
  freezePolicyCutoffs,
  groupSamplesByRun,
  searchCutoffs,
  wilsonLower95
} from "./Cutoffs.ts"
import { HistoryIndex } from "./Features.ts"
import {
  type DecisionTree,
  defaultTrainOptions,
  evaluateEnsemble,
  modelDigestOf,
  type PredictiveModel,
  trainGbdt,
  type TrainOptions
} from "./Gbdt.ts"
import {
  brierScore,
  fitPlattCalibrator,
  gbdtBlendWeight,
  logit,
  scoreHistogram,
  sigmoid,
  structuralPrior
} from "./Prior.ts"
import { canonicalDigest, defaultPredictiveConfig, isMandatoryTarget, paperBars, stagePolicies } from "./Rules.ts"
import { markTrustedModel } from "./Validate.ts"

const STAGES: ReadonlyArray<Stage> = ["agent", "local", "draft", "pr", "merge", "release"]

/**
 * Calibrate cutoffs for one `stage` strictly on `calSamples`, then evaluate
 * those frozen cutoffs on disjoint `valSamples`.
 *
 * @category calibration
 * @since 1.0.0
 * @throws {never}
 */
export const calibrateStage = (
  stage: Stage,
  calSamples: ReadonlyArray<CalibrationSample>,
  valSamples: ReadonlyArray<CalibrationSample> = calSamples
): StageCalibration => {
  const policy = stagePolicies[stage]
  const calByRun = groupSamplesByRun(calSamples)
  const valByRun = groupSamplesByRun(valSamples)

  if (!policy.allowSkipping) {
    const valFull = evaluateCutoffs(valByRun, 0, 0, 0, 0)
    return {
      stage,
      scoreCutoff: 0,
      densityCutoff: 0,
      countCutoff: 0,
      densityExponent: 0,
      calibrationChangeRecall: valFull.changeRecall,
      calibrationTestRecall: valFull.testRecall,
      calibrationSelectionRate: 1,
      calibrationComputeFraction: 1,
      calibrationFailedChanges: valFull.failedChanges,
      calibrationFailures: valFull.failures,
      wilsonChangeRecallLower95: wilsonLower95(valFull.caughtChanges, valFull.failedChanges),
      meetsStageBar: true
    }
  }

  const chosen = searchCutoffs(
    calByRun,
    calSamples,
    policy.targetChangeRecall,
    policy.targetTestRecall,
    policy.densityExponent
  )
  const evalScore = chosen.densityCutoff > 0 ? 1.01 : chosen.scoreCutoff
  const verified = evaluateCutoffs(
    valByRun,
    evalScore,
    chosen.densityCutoff,
    chosen.countCutoff,
    policy.densityExponent
  )

  return {
    stage,
    scoreCutoff: chosen.scoreCutoff,
    densityCutoff: chosen.densityCutoff,
    countCutoff: chosen.countCutoff,
    densityExponent: policy.densityExponent,
    calibrationChangeRecall: verified.changeRecall,
    calibrationTestRecall: verified.testRecall,
    calibrationSelectionRate: verified.selectionRate,
    calibrationComputeFraction: verified.computeFraction,
    calibrationFailedChanges: verified.failedChanges,
    calibrationFailures: verified.failures,
    wilsonChangeRecallLower95: wilsonLower95(verified.caughtChanges, verified.failedChanges),
    meetsStageBar: verified.failures > 0 &&
      verified.changeRecall >= policy.targetChangeRecall &&
      verified.testRecall >= policy.targetTestRecall &&
      verified.failedChanges >= policy.minGenuineFailingChanges
  }
}

/**
 * Evaluate frozen weekly and parity bars on the held-out validation slice.
 *
 * Historical training never counts as prospective shadow operation and never
 * grants production skip eligibility (`eligibleStages` is always `[]`).
 *
 * @category calibration
 * @since 1.0.0
 * @throws {never}
 */
export const evaluateEvidenceGate = (
  valSamples: ReadonlyArray<CalibrationSample>,
  frozenCutoffs: FrozenPolicyCutoffs,
  provenance: DatasetProvenance
): EvidenceVerdict => {
  const byRun = groupSamplesByRun(valSamples)
  const weeklyStats = evaluateCutoffs(byRun, frozenCutoffs.weeklyScoreCutoff, 0, 0, 0)
  const hasValFailures = weeklyStats.failures > 0
  const weeklyPointEstimateWithinTarget = hasValFailures &&
    weeklyStats.testRecall >= paperBars.weeklyTestRecall &&
    weeklyStats.selectionRate < paperBars.weeklyMaxSelectionRate

  const fbStats = evaluateCutoffs(
    byRun,
    frozenCutoffs.facebookScoreCutoff,
    0,
    frozenCutoffs.facebookCountCutoff,
    0
  )
  const facebookPointEstimateWithinTarget = hasValFailures &&
    fbStats.testRecall > paperBars.facebookTestRecall &&
    fbStats.changeRecall > paperBars.facebookChangeRecall &&
    fbStats.selectionRate < paperBars.facebookMaxSelectionRate

  const blockers: Array<string> = [
    "Production skipping is disabled until prospective full-verification shadow runs and independent multi-repository evidence audit pass."
  ]
  if (provenance !== "real-production-ci") {
    blockers.push(`Model provenance "${provenance}" cannot authorize production skipping.`)
  }
  if (!weeklyPointEstimateWithinTarget) {
    blockers.push(
      !hasValFailures
        ? "Frozen weekly check not passed: no recorded failures in held-out validation slice."
        : `Frozen weekly check not passed: validation selection rate ${
          (weeklyStats.selectionRate * 100).toFixed(1)
        }% at ${(weeklyStats.testRecall * 100).toFixed(1)}% recall (requires <30.0% at >=90.0%).`
    )
  }

  return {
    weeklyPointEstimateWithinTarget,
    ...(hasValFailures
      ? { weeklyTestRecall: weeklyStats.testRecall, weeklySelectionRate: weeklyStats.selectionRate }
      : {}),
    facebookPointEstimateWithinTarget,
    shadowDaysObserved: 0,
    eligibleStages: [],
    blockers
  }
}

/**
 * Train a full calibrated `PredictiveModel` using a strict chronological 3-way
 * split (60% fit / 20% calibrate / 20% validate), completion-time ingestion
 * barriers and causal prior durations.
 *
 * @category training
 * @since 1.0.0
 * @throws {never}
 */
export const trainPredictiveModel = (
  observations: ReadonlyArray<PredictiveObservation>,
  config: PredictiveConfig = defaultPredictiveConfig,
  trainOverrides: Partial<TrainOptions> = {},
  provenance: DatasetProvenance = "real-local-workspace"
): PredictiveModel => {
  const options: TrainOptions = { ...defaultTrainOptions, ...trainOverrides }
  const buckets = groupChronologically(observations)

  const index = new HistoryIndex()
  const pending: Array<(typeof buckets)[number]> = []
  const vectors: Array<Float64Array> = []
  const labelsList: Array<number> = []
  const metaList: Array<{
    readonly bucket: (typeof buckets)[number]
    readonly obs: PredictiveObservation
    readonly estMs: number
  }> = []
  let totalGenuineFailures = 0
  let totalFlaky = 0
  let totalFailingChanges = 0

  for (const bucket of buckets) {
    ingestCompletedBefore(index, pending, bucket.startedAt)
    const change = toPendingChange(bucket)
    let bucketFailed = false
    for (let i = 0; i < bucket.items.length; i++) {
      const obs = bucket.items[i]!
      const estMs = index.expectedDurationMs(obs.target, 1000)
      vectors.push(index.extract(change, change.candidates[i]!))
      labelsList.push(obs.failed ? 1 : 0)
      metaList.push({ bucket, obs, estMs })
      if (obs.failed) {
        totalGenuineFailures += 1
        bucketFailed = true
      }
      if (obs.flaky) totalFlaky += 1
    }
    if (bucketFailed) totalFailingChanges += 1
    pending.push(bucket)
  }
  for (const bucket of pending) for (const obs of bucket.items) index.observe(obs)

  const nBuckets = buckets.length
  const fitBucketCount = nBuckets >= 6 ? Math.max(2, Math.floor(nBuckets * 0.6)) : 0
  const calBucketCount = nBuckets >= 6 ? Math.max(2, Math.floor(nBuckets * 0.2)) : 0

  let fitObsCount = 0
  for (let i = 0; i < fitBucketCount; i++) fitObsCount += buckets[i]!.items.length
  let calObsCount = 0
  for (let i = fitBucketCount; i < fitBucketCount + calBucketCount; i++) calObsCount += buckets[i]!.items.length

  // Keep feature, outcome and metadata rows aligned at observation completion
  // boundaries so one slow passing job straddling a partition does not discard
  // earlier completed failures from the same run.
  const obsCompletedAt = (obs: PredictiveObservation): number => Math.max(obs.at, obs.completedAt ?? obs.at)
  const completed = (start: number, end: number) => {
    const cutoff = metaList[end]?.bucket.startedAt ?? Infinity
    const indices: Array<number> = []
    for (let i = start; i < end; i++) {
      if (obsCompletedAt(metaList[i]!.obs) < cutoff) indices.push(i)
    }
    return indices
  }
  const fit = completed(0, fitObsCount)
  const fitVectors = fit.map((i) => vectors[i]!)
  const fitLabels = Uint8Array.from(fit, (i) => labelsList[i]!)
  const fitFailsByRun = new Map<string, number>()
  let fitPositives = 0
  for (let idx = 0; idx < fit.length; idx++) {
    if (fitLabels[idx] === 1) {
      fitPositives += 1
      const rk = metaList[fit[idx]!]!.bucket.runKey
      fitFailsByRun.set(rk, (fitFailsByRun.get(rk) ?? 0) + 1)
    }
  }
  const fitFailingChanges = fitFailsByRun.size
  const fitSampleWeights = Float64Array.from(fit, (i) => {
    const item = metaList[i]!
    if (!item.obs.failed) return 1
    const count = fitFailsByRun.get(item.bucket.runKey)!
    return 1 / Math.sqrt(Math.max(1, count))
  })

  const fitted = fitFailingChanges < 5
    ? {
      baseLogOdds: fitVectors.length === 0 ? -4 : logit((fitPositives + 0.5) / (fitVectors.length + 1)),
      trees: [] as ReadonlyArray<DecisionTree>
    }
    : trainGbdt(
      fitVectors,
      fitLabels,
      {
        ...options,
        maxDepth: fitFailingChanges < 12
          ? Math.min(options.maxDepth, 2)
          : fitFailingChanges < 30
          ? Math.min(options.maxDepth, 3)
          : options.maxDepth,
        numTrees: fitFailingChanges < 12 ? Math.min(options.numTrees, 24) : options.numTrees
      },
      fitSampleWeights
    )
  const weight = gbdtBlendWeight(fitFailingChanges, fitted.trees.length)

  const calibration = completed(fitObsCount, fitObsCount + calObsCount)
    .filter((i) => metaList[i]!.obs.diffUnknown !== true)
  const calVectors = calibration.map((i) => vectors[i]!)
  const calLabels = Uint8Array.from(calibration, (i) => labelsList[i]!)
  const calMeta = calibration.map((i) => metaList[i]!)
  const calRawMargins = calVectors.map((vec) =>
    evaluateEnsemble(fitted.baseLogOdds, fitted.trees, weight, vec).rawLogOdds
  )
  const calibrator = calVectors.length > 0 ? fitPlattCalibrator(calRawMargins, calLabels) : { slope: 1, intercept: 0 }
  const calProbs = calRawMargins.map((margin) => sigmoid(calibrator.slope * margin + calibrator.intercept))

  const valVectors = vectors.slice(fitObsCount + calObsCount)
  const valLabels = Uint8Array.from(labelsList.slice(fitObsCount + calObsCount))
  const valMeta = metaList.slice(fitObsCount + calObsCount)
  const valProbs = valVectors.map((vec) => {
    const raw = evaluateEnsemble(fitted.baseLogOdds, fitted.trees, weight, vec).rawLogOdds
    return sigmoid(calibrator.slope * raw + calibrator.intercept)
  })

  const toSamples = (
    meta: typeof calMeta,
    probs: ReadonlyArray<number>
  ): ReadonlyArray<CalibrationSample> =>
    meta.map((item, i) => ({
      runKey: item.bucket.runKey,
      commit: item.obs.commit,
      target: item.obs.target,
      probability: probs[i]!,
      estimatedDurationMs: item.estMs,
      actualDurationMs: item.obs.durationMs,
      failed: item.obs.failed,
      flaky: item.obs.flaky,
      mandatory: isMandatoryTarget(item.obs, config.mandatory)
    }))

  const rawCalSamples = toSamples(calMeta, calProbs)
  const hasCalFailures = rawCalSamples.some((sample) => sample.failed)
  // When the chronological calibration slice has zero failures, fall back to
  // strictly causal pre-holdout structural-prior (parameter-free OOF) samples
  // from the fit slice so cutoff calibration does not starve while still being
  // verified on the disjoint validation slice.
  const calSamples: ReadonlyArray<CalibrationSample> = hasCalFailures || fitFailingChanges === 0
    ? rawCalSamples
    : (() => {
      const oofIndices = fit.filter((i) => metaList[i]!.obs.diffUnknown !== true)
      const oofMeta = oofIndices.map((i) => metaList[i]!)
      const oofProbs = oofIndices.map((i) =>
        sigmoid(calibrator.slope * structuralPrior(vectors[i]!).logOdds + calibrator.intercept)
      )
      return toSamples(oofMeta, oofProbs)
    })()
  const valSamples = toSamples(valMeta, valProbs)
  const frozenCutoffs = freezePolicyCutoffs(calSamples)

  const calFailedChangeSet = new Set<string>()
  const calFailedTargetSet = new Set<string>()
  const calAllTargetSet = new Set<string>()
  for (const sample of calSamples) {
    calAllTargetSet.add(sample.target)
    if (sample.failed) {
      calFailedChangeSet.add(sample.runKey)
      calFailedTargetSet.add(sample.target)
    }
  }
  const calFailedChangesCount = calFailedChangeSet.size
  const calFailedTargetsCount = calFailedTargetSet.size
  const calUniqueTargetsCount = calAllTargetSet.size

  const stageCalibrations = Object.fromEntries(
    STAGES.map((stage) => {
      const raw = calibrateStage(stage, calSamples, valSamples)
      const policy = stagePolicies[stage]
      const failedValidation = raw.calibrationFailures > 0 && raw.calibrationChangeRecall < policy.targetChangeRecall
      const lowCalDiversity = policy.targetChangeRecall >= 0.99 && (
        calFailedChangesCount < 3 || (calUniqueTargetsCount > 1 && calFailedTargetsCount < 2)
      )
      const safe = policy.allowSkipping && (failedValidation || lowCalDiversity)
        ? { ...raw, scoreCutoff: 0, densityCutoff: 0, countCutoff: 0, meetsStageBar: false }
        : raw
      return [stage, safe]
    })
  ) as Readonly<Record<Stage, StageCalibration>>
  const evidence = evaluateEvidenceGate(valSamples, frozenCutoffs, provenance)

  const baselineBrier = brierScore(valProbs, valLabels)
  const calibrationHistogram = scoreHistogram(valProbs)
  const history = index.toSummary()
  const latestAt = buckets.reduce((max, bucket) => Math.max(max, bucket.completedAt), 0)

  const modelDigest = modelDigestOf({
    provenance,
    seed: options.seed,
    baseLogOdds: fitted.baseLogOdds,
    trees: fitted.trees,
    gbdtWeight: weight,
    calibrator,
    history,
    stageCalibrations,
    frozenCutoffs,
    evidence,
    baselineBrier,
    calibrationHistogram
  })

  const receipt: ReproducibilityReceipt = {
    schemaVersion: SCHEMA_VERSION,
    featureVersion: FEATURE_VERSION,
    provenance,
    modelDigest,
    configDigest: canonicalDigest(config),
    seed: options.seed,
    trainingCutoffAt: latestAt,
    trainingChanges: nBuckets,
    trainingObservations: observations.length,
    trainingGenuineFailures: totalGenuineFailures,
    trainingGenuineFailingChanges: totalFailingChanges,
    trainingFlakyObservations: totalFlaky
  }

  const drift: DriftState = {
    status: "insufficient-data",
    windowHours: config.driftWindowHours,
    evaluatedAt: latestAt,
    observedChanges: 0,
    observedFailedChanges: 0,
    missedFailedChanges: 0,
    scorePsi: 0,
    brierScore: baselineBrier,
    baselineBrierScore: baselineBrier,
    reason: "Fresh model has no prospective full-verification runs yet; shadow mode active."
  }

  return markTrustedModel({
    schemaVersion: SCHEMA_VERSION,
    featureVersion: FEATURE_VERSION,
    provenance,
    seed: options.seed,
    baseLogOdds: fitted.baseLogOdds,
    gbdtWeight: weight,
    trees: fitted.trees,
    calibrator,
    history,
    stageCalibrations,
    frozenCutoffs,
    evidence,
    baselineBrier,
    calibrationHistogram,
    drift,
    receipt
  })
}
