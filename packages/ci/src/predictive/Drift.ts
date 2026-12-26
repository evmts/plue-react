/**
 * Online drift and staleness detection for Smithers Predictive CI.
 *
 * Monitors rolling verification windows (default 24 hours) for missed genuine
 * failures, Brier calibration degradation, Population Stability Index (PSI)
 * shift and model age so drifting models automatically fail open to full
 * incremental CI.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { DriftState, PredictiveConfig, Stage } from "./Contract.ts"
import type { PredictiveModel } from "./Gbdt.ts"
import { brierScore, scoreHistogram } from "./Prior.ts"
import { defaultPredictiveConfig, stagePolicies } from "./Rules.ts"

import { DAY_MS } from "./Signals.ts"

/**
 * One prospective full-verification outcome logged for continuous drift
 * monitoring, pinned to the exact model digest and stage that produced it.
 *
 * @category models
 * @since 1.0.0
 */
export interface VerificationRecord {
  readonly commit: string
  readonly runId?: string | undefined
  readonly at: number
  readonly stage: Stage
  readonly modelDigest: string
  readonly fullVerification: boolean
  readonly target: string
  readonly probability: number
  readonly shadowDecision: "run" | "skip"
  readonly failed: boolean
  readonly flaky: boolean
}

/**
 * Compute prospective shadow duration in days from full-verification records
 * matching `modelDigest` and `stage`. Historical training span is never counted.
 *
 * @category monitoring
 * @since 1.0.0
 * @throws {never}
 */
export const computeProspectiveShadowDays = (
  verifications: ReadonlyArray<VerificationRecord>,
  modelDigest: string,
  stage: Stage
): number => {
  let minAt = Number.POSITIVE_INFINITY
  let maxAt = Number.NEGATIVE_INFINITY
  let count = 0
  for (const entry of verifications) {
    if (!entry.fullVerification || entry.modelDigest !== modelDigest || entry.stage !== stage) continue
    if (entry.at < minAt) minAt = entry.at
    if (entry.at > maxAt) maxAt = entry.at
    count += 1
  }
  return count < 2 ? 0 : Math.max(0, (maxAt - minAt) / DAY_MS)
}

/**
 * Population Stability Index (PSI) measuring score distribution shift between
 * `expected` (calibration histogram) and `actual` (rolling histogram).
 *
 * @category monitoring
 * @since 1.0.0
 * @throws {never}
 */
export const populationStabilityIndex = (
  expected: ReadonlyArray<number>,
  actual: ReadonlyArray<number>
): number => {
  const eps = 1e-4
  let psi = 0
  const len = Math.min(expected.length, actual.length)
  for (let i = 0; i < len; i++) {
    const e = Math.max(eps, expected[i]!)
    const a = Math.max(eps, actual[i]!)
    psi += (a - e) * Math.log(a / e)
  }
  return Math.max(0, psi)
}

/**
 * Evaluate online model health and drift over the rolling verification window.
 *
 * Detects recall regression, distribution shift (PSI > 0.25), Brier
 * degradation or model staleness and returns a structured `DriftState` that
 * triggers automatic fail-open protection within 24 hours.
 *
 * @category monitoring
 * @since 1.0.0
 * @throws {never}
 */
export const evaluateDrift = (
  model: PredictiveModel,
  verifications: ReadonlyArray<VerificationRecord>,
  stage: Stage,
  nowMs: number,
  config: PredictiveConfig = defaultPredictiveConfig
): DriftState => {
  const windowMs = config.driftWindowHours * 3_600_000
  const ageHours = model.receipt.trainingCutoffAt > 0
    ? Math.max(0, (nowMs - model.receipt.trainingCutoffAt) / 3_600_000)
    : 0
  const recent = verifications.filter((entry) =>
    entry.fullVerification &&
    entry.modelDigest === model.receipt.modelDigest &&
    entry.stage === stage &&
    entry.at >= nowMs - windowMs &&
    entry.at <= nowMs
  )

  const byRun = new Map<string, Array<VerificationRecord>>()
  for (const entry of recent) {
    const key = JSON.stringify([entry.commit, entry.runId ?? entry.at])
    const list = byRun.get(key)
    if (list === undefined) byRun.set(key, [entry])
    else list.push(entry)
  }

  let observedFailedChanges = 0
  let missedFailedChanges = 0
  for (const entries of byRun.values()) {
    const failures = entries.filter((entry) => entry.failed)
    if (failures.length === 0) continue
    observedFailedChanges += 1
    if (failures.every((entry) => entry.shadowDecision === "skip")) missedFailedChanges += 1
  }

  const probs = recent.map((entry) => entry.probability)
  const labels = Uint8Array.from(recent.map((entry) => (entry.failed ? 1 : 0)))
  const recentBrier = brierScore(probs, labels)
  const psi = recent.length >= 20 ? populationStabilityIndex(model.calibrationHistogram, scoreHistogram(probs)) : 0
  const observedChangeRecall = observedFailedChanges === 0
    ? undefined
    : (observedFailedChanges - missedFailedChanges) / observedFailedChanges

  if (model.receipt.trainingCutoffAt > 0 && ageHours > config.maxModelAgeHours) {
    return {
      status: "stale",
      windowHours: config.driftWindowHours,
      evaluatedAt: nowMs,
      observedChanges: byRun.size,
      observedFailedChanges,
      missedFailedChanges,
      ...(observedChangeRecall === undefined ? {} : { observedChangeRecall }),
      scorePsi: psi,
      brierScore: recentBrier,
      baselineBrierScore: model.baselineBrier,
      reason: `Model age ${ageHours.toFixed(1)}h exceeds ${config.maxModelAgeHours}h maximum; retraining required.`
    }
  }

  const policy = stagePolicies[stage]
  const missRate = observedFailedChanges === 0 ? 0 : missedFailedChanges / observedFailedChanges
  if (missedFailedChanges > 0 && missRate > policy.maxMissRateBudget) {
    return {
      status: "drifted",
      windowHours: config.driftWindowHours,
      evaluatedAt: nowMs,
      observedChanges: byRun.size,
      observedFailedChanges,
      missedFailedChanges,
      observedChangeRecall: observedChangeRecall!,
      scorePsi: psi,
      brierScore: recentBrier,
      baselineBrierScore: model.baselineBrier,
      reason:
        `Recall drift detected within ${config.driftWindowHours}h: missed ${missedFailedChanges} of ${observedFailedChanges} failing changes.`
    }
  }

  if (recent.length >= 20 && (psi > 0.25 || recentBrier > Math.max(0.12, model.baselineBrier * 3))) {
    return {
      status: "drifted",
      windowHours: config.driftWindowHours,
      evaluatedAt: nowMs,
      observedChanges: byRun.size,
      observedFailedChanges,
      missedFailedChanges,
      ...(observedChangeRecall === undefined ? {} : { observedChangeRecall }),
      scorePsi: psi,
      brierScore: recentBrier,
      baselineBrierScore: model.baselineBrier,
      reason: `Distribution or calibration drift detected within ${config.driftWindowHours}h (PSI ${
        psi.toFixed(3)
      }, Brier ${recentBrier.toFixed(4)}).`
    }
  }

  if (recent.length === 0) {
    return {
      status: "insufficient-data",
      windowHours: config.driftWindowHours,
      evaluatedAt: nowMs,
      observedChanges: 0,
      observedFailedChanges: 0,
      missedFailedChanges: 0,
      scorePsi: 0,
      brierScore: model.baselineBrier,
      baselineBrierScore: model.baselineBrier,
      reason: "No recent verification runs in the rolling drift window."
    }
  }

  const status = psi > 0.15 ? "warning" : "healthy"
  return {
    status,
    windowHours: config.driftWindowHours,
    evaluatedAt: nowMs,
    observedChanges: byRun.size,
    observedFailedChanges,
    missedFailedChanges,
    ...(observedChangeRecall === undefined ? {} : { observedChangeRecall }),
    scorePsi: psi,
    brierScore: recentBrier,
    baselineBrierScore: model.baselineBrier,
    reason: status === "warning"
      ? `Moderate score shift observed (PSI ${psi.toFixed(3)}); monitor closely.`
      : `Healthy over ${byRun.size} changes in the last ${config.driftWindowHours}h.`
  }
}
