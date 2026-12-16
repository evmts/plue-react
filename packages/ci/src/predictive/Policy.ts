/**
 * Change planning, mandatory-check enforcement, kill-switch handling,
 * grounded per-target explanations and 100% fail-open fallback.
 *
 * Live predictive skipping is disabled in this release until independent
 * multi-repository production evidence is earned. Every live plan executes
 * 100% of required checks (`decision: "run"`) while supplying risk-density
 * prioritization and shadow counterfactual telemetry (`shadowDecision`).
 *
 * @throws {never}
 * @since 1.0.0
 */

import type {
  DecisionReasonCode,
  DriftState,
  FeatureContribution,
  PendingChange,
  PredictiveConfig,
  PredictiveMode,
  Stage,
  TargetDecision
} from "./Contract.ts"
import { riskDensityOf } from "./Cutoffs.ts"
import { HistoryIndex } from "./Features.ts"
import { type PredictiveModel, predictVector } from "./Gbdt.ts"
import {
  compareText,
  defaultPredictiveConfig,
  hasCriticalFileChange,
  isMandatoryTarget,
  killSwitchActive,
  stagePolicies
} from "./Rules.ts"
import { FI } from "./Signals.ts"
import { validatePredictiveModel } from "./Validate.ts"

/**
 * Options controlling live or simulated change planning.
 *
 * @category models
 * @since 1.0.0
 */
export interface PlanOptions {
  readonly stage: Stage
  readonly mode: PredictiveMode
  readonly config?: PredictiveConfig | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  readonly drift?: DriftState | undefined
  readonly index?: HistoryIndex | undefined
}

/**
 * Full deterministic decision plan for one pending change.
 *
 * Live execution always runs all required checks (`skippedTargets` is always
 * empty); `shadowWouldSkipTargets` records counterfactual shadow telemetry.
 *
 * @category models
 * @since 1.0.0
 */
export interface ChangePlan {
  readonly commit: string
  readonly stage: Stage
  readonly requestedMode: PredictiveMode
  readonly effectiveMode: PredictiveMode
  readonly fallback: boolean
  readonly fallbackReason: string | undefined
  readonly criticalFileEscalation: boolean
  readonly diffUnavailable: boolean
  readonly decisions: ReadonlyArray<TargetDecision>
  readonly selectedTargets: ReadonlyArray<string>
  readonly skippedTargets: ReadonlyArray<string>
  readonly shadowWouldSkipTargets: ReadonlyArray<string>
  readonly priorityOrder: ReadonlyArray<string>
  readonly estimatedComputeSavedFraction: number
  readonly simulatedShadowComputeFraction: number
  readonly predictionLatencyMs: number
  readonly modelDigest: string
}

const signalLabel = (signal: FeatureContribution | undefined): string =>
  signal === undefined
    ? "combined structural and historical signals"
    : `${signal.feature.replaceAll("_", " ")} (${signal.value})`

/**
 * Format a grounded plain-English explanation for any `DecisionReasonCode`.
 *
 * @category explainability
 * @since 1.0.0
 * @throws {never}
 */
export const explainDecision = (
  reasonCode: DecisionReasonCode,
  probability: number,
  topSignals: ReadonlyArray<FeatureContribution>
): string => {
  const pct = `${(probability * 100).toFixed(2)}%`
  const primary = signalLabel(topSignals[0])
  switch (reasonCode) {
    case "mandatory":
      return "Mandatory critical check; never skipped."
    case "stage-release":
      return "Release stage requires deterministic full coverage."
    case "kill-switch":
      return "Predictive CI disabled by kill switch; running full incremental set."
    case "skipping-disabled":
      return `Live skipping disabled pending independent multi-repo evidence; running in shadow mode (${pct} risk).`
    case "diff-unavailable-fallback":
      return "Changed-file diff could not be determined; running full incremental set."
    case "uncalibrated-fallback":
      return `Evidence gate not yet met; running in shadow mode (estimated failure risk ${pct}).`
    case "drift-fallback":
      return `Drift protection active or unverified; running full incremental set (estimated failure risk ${pct}).`
    case "model-fallback":
      return "Valid predictive model unavailable; falling back to full incremental CI."
    case "critical-file-change":
      return "Change modifies critical build, workflow or security files; running full set."
    case "new-target-protection":
      return `New target with minimal history; running for coverage (estimated failure risk ${pct}).`
    case "recent-failure-protection":
      return "Run because this check failed within the past 56 days."
    case "above-score-cutoff":
      return `Selected: failure risk ${pct} meets cutoff, driven by ${primary}.`
    case "above-density-cutoff":
      return `Selected: risk density meets compute-weighted cutoff, driven by ${primary}.`
    case "top-k-floor":
      return `Selected in top-K safety floor for change recall (failure risk ${pct}).`
    case "shadow-would-skip":
      return `Shadow mode: counterfactual skip at ${pct} failure risk (${primary}); running full check.`
    case "prioritize-only":
      return `Prioritize-only mode: ordered by recent results, risk, cost and dependencies (${pct} failure risk, ${primary}).`
    case "predicted-safe":
      return `Counterfactual predicted safe at ${pct} failure risk; lowest risk signal ${primary}.`
  }
}

/**
 * Produce a complete, deterministic, 100%-explained execution and shadow plan
 * for `change`.
 *
 * Enforces zero live skipping, deep model validation, mandatory-check
 * protection, diff-failure escalation, kill-switch handling and strict drift
 * checks (`insufficient-data`, `drifted` and `stale` all trigger drift fallback).
 *
 * @category planning
 * @since 1.0.0
 * @throws {never}
 */
export const planChange = (
  change: PendingChange,
  model: PredictiveModel | undefined,
  options: PlanOptions
): ChangePlan => {
  const started = performance.now()
  const config = options.config ?? defaultPredictiveConfig
  const env = options.env ?? {}
  const policy = stagePolicies[options.stage]
  const diffUnavailable = change.diffUnknown === true
  const criticalEscalation = config.mandatory.escalateAllOnCriticalFile &&
    hasCriticalFileChange(change.files, config.mandatory)
  const validModel = model !== undefined && validatePredictiveModel(model)
  const history = options.index ?? (validModel ? HistoryIndex.fromSummary(model.history) : new HistoryIndex())
  const activeDrift = validModel ? (options.drift ?? model.drift) : undefined

  let effectiveMode: PredictiveMode = options.mode
  let fallback = false
  let fallbackReason: string | undefined
  let skipBlockReason: DecisionReasonCode = "shadow-would-skip"

  if (killSwitchActive(env, config) || options.mode === "off") {
    effectiveMode = "off"
    if (options.mode !== "off") {
      fallback = true
      fallbackReason = "Predictive CI disabled by configuration or environment."
    }
  } else if (!policy.allowSkipping) {
    effectiveMode = "prioritize"
  } else if (diffUnavailable) {
    effectiveMode = "shadow"
    fallback = true
    fallbackReason = "Changed-file diff unavailable; running full incremental CI."
    skipBlockReason = "diff-unavailable-fallback"
  } else if (!validModel) {
    effectiveMode = "shadow"
    if (options.mode === "select") {
      fallback = true
      fallbackReason = "No valid calibrated local model available; running full checks in shadow mode."
      skipBlockReason = "model-fallback"
    }
  } else if (
    activeDrift!.status === "drifted" ||
    activeDrift!.status === "stale" ||
    activeDrift!.status === "insufficient-data"
  ) {
    effectiveMode = "shadow"
    if (options.mode === "select") {
      fallback = true
      fallbackReason = activeDrift!.reason
      skipBlockReason = "drift-fallback"
    }
  } else if (options.mode === "select") {
    effectiveMode = "shadow"
    fallback = true
    if (!model.evidence.eligibleStages.includes(options.stage)) {
      fallbackReason = model.evidence.blockers[0] ??
        `Stage "${options.stage}" has not passed independent shadow evidence gate; running full checks in shadow mode.`
      skipBlockReason = "uncalibrated-fallback"
    } else {
      fallbackReason =
        "Live predictive skipping is disabled until independent multi-repository production authorization exists; running full checks in shadow mode."
      skipBlockReason = "skipping-disabled"
    }
  }

  const stageCal = validModel ? model.stageCalibrations[options.stage] : undefined
  const scoreCutoff = stageCal !== undefined ? stageCal.scoreCutoff : 0.03
  const densityCutoff = stageCal !== undefined ? stageCal.densityCutoff : 0
  const countCutoff = stageCal !== undefined ? stageCal.countCutoff : 5
  const densityExponent = policy.densityExponent
  // Cap the duration discount at half the most latency-sensitive stage.
  // Keep short checks competitive in large queues, without increasing
  // the duration penalty beyond a stage's own calibrated exponent.
  const dispatchExponent = Math.min(densityExponent, 0.275)
  const activeModel = validModel
    ? model
    : { baseLogOdds: -3.4, trees: [], gbdtWeight: 0, calibrator: { slope: 1, intercept: 0 } }

  const evaluated = change.candidates.map((candidate) => {
    const vector = history.extract(change, candidate)
    const detail = predictVector(activeModel, vector)
    const mandatory = isMandatoryTarget(candidate, config.mandatory)
    const durationMs = Math.max(1, candidate.expectedDurationMs ?? history.expectedDurationMs(candidate.target, 1000))
    const density = riskDensityOf(detail.probability, durationMs, densityExponent)
    const isNewTarget = validModel && model.receipt.trainingObservations > 0 && vector[FI.targetNovelty]! >= 0.99
    const historicalRisk = history.schedulingRisk(candidate.target, change.at, detail.probability)
    // Passing runs on unrelated changes say little about a test which
    // imports the very export edited now. Retain that model signal.
    const confirmedOverlap = vector[FI.directInputMatch]! * vector[FI.importReachable]! * vector[FI.symbolOverlapRatio]!
    const schedulingRisk = Math.max(historicalRisk, confirmedOverlap * detail.probability)
    // Blend recent outcomes with the model instead of letting a long
    // passing streak suppress change-specific risk. The 10:1 weight was
    // tuned on historical replay and only affects dispatch order.
    const dispatchRisk = (10 * detail.probability + schedulingRisk) / 11
    const schedulingDensity = riskDensityOf(dispatchRisk, durationMs, dispatchExponent)
    return {
      candidate,
      detail,
      mandatory,
      durationMs,
      density,
      schedulingDensity,
      dagDensity: schedulingDensity,
      recentlyFailed: history.failedRecently(candidate.target, change.at),
      isNewTarget
    }
  })

  // The calibrated safety floor uses each target's own density. Scheduling
  // feedback and prerequisite promotion must never displace that floor.
  const protectedTargets = new Set(
    evaluated.filter((item) => !item.mandatory).sort((a, b) =>
      b.density - a.density || b.detail.probability - a.detail.probability ||
      compareText(a.candidate.target, b.candidate.target)
    ).slice(0, countCutoff).map((item) => item.candidate.target)
  )

  // Matrix variants often exercise the same code. Discount each additional
  // sibling to get independent feedback earlier. Rank within each family
  // before propagating priority so prerequisites can still move ahead.
  if (effectiveMode !== "off") {
    const seen = new Map<string, number>()
    evaluated.sort((a, b) =>
      b.schedulingDensity - a.schedulingDensity || compareText(a.candidate.target, b.candidate.target)
    )
    for (const item of evaluated) {
      if (item.mandatory) continue
      const family = item.candidate.target.replace(/-(?:node-(?:latest|\d+)|\d+\/\d+)(?:-.*)?$/, "")
      const rank = (seen.get(family) ?? 0) + 1
      seen.set(family, rank)
      item.dagDensity /= rank
    }
  }

  // A blocked task's signal is shared between itself and its immediate
  // prerequisites. Never duplicate its entire risk across the transitive
  // closure. One pass over immutable scores makes cycles and fan-out cheap.
  const byLabel = new Map(evaluated.map((item) => [item.candidate.target, item]))
  for (const item of evaluated) {
    const deps = item.candidate.dependencies
    if (deps === undefined) continue
    const share = item.schedulingDensity / (1 + deps.length)
    for (const dep of deps) {
      const depItem = byLabel.get(dep)
      if (depItem !== undefined) depItem.dagDensity = Math.max(depItem.dagDensity, share)
    }
  }

  if (effectiveMode !== "off") {
    evaluated.sort((a, b) =>
      Number(b.mandatory) - Number(a.mandatory) ||
      b.dagDensity - a.dagDensity ||
      b.schedulingDensity - a.schedulingDensity ||
      b.density - a.density ||
      b.detail.probability - a.detail.probability ||
      compareText(a.candidate.target, b.candidate.target)
    )
  }

  const decisions: Array<TargetDecision> = []
  const selectedTargets: Array<string> = []
  const shadowWouldSkipTargets: Array<string> = []
  const priorityOrder: Array<string> = []
  let totalDuration = 0
  let shadowSkippedDuration = 0

  for (let i = 0; i < evaluated.length; i++) {
    const item = evaluated[i]!
    const target = item.candidate.target
    if (effectiveMode !== "off") priorityOrder.push(target)
    selectedTargets.push(target)
    totalDuration += item.durationMs

    let shadowDecision: "run" | "skip" = "run"
    let shadowReason: DecisionReasonCode = "predicted-safe"

    if (effectiveMode === "off") {
      shadowReason = "kill-switch"
    } else if (item.mandatory) {
      shadowDecision = "run"
      shadowReason = "mandatory"
    } else if (!policy.allowSkipping) {
      shadowDecision = "run"
      shadowReason = "stage-release"
    } else if (diffUnavailable) {
      shadowDecision = "run"
      shadowReason = "diff-unavailable-fallback"
    } else if (criticalEscalation) {
      shadowDecision = "run"
      shadowReason = "critical-file-change"
    } else if (item.isNewTarget) {
      shadowDecision = "run"
      shadowReason = "new-target-protection"
    } else if (densityCutoff > 0 && item.density >= densityCutoff) {
      shadowDecision = "run"
      shadowReason = "above-density-cutoff"
    } else if (densityCutoff === 0 && item.detail.probability >= scoreCutoff) {
      shadowDecision = "run"
      shadowReason = "above-score-cutoff"
    } else if (protectedTargets.has(target)) {
      shadowDecision = "run"
      shadowReason = "top-k-floor"
    } else if (item.recentlyFailed) {
      shadowReason = "recent-failure-protection"
    } else {
      shadowDecision = "skip"
      shadowReason = "predicted-safe"
    }

    if (shadowDecision === "skip") {
      shadowWouldSkipTargets.push(target)
      shadowSkippedDuration += item.durationMs
    }

    let reasonCode: DecisionReasonCode = shadowReason
    if (effectiveMode === "off") {
      reasonCode = "kill-switch"
    } else if (effectiveMode === "prioritize") {
      reasonCode = shadowReason === "mandatory" || shadowReason === "stage-release" ? shadowReason : "prioritize-only"
    } else if (shadowDecision === "skip") {
      reasonCode = skipBlockReason
    }

    decisions.push({
      target,
      decision: "run",
      shadowDecision,
      mandatory: item.mandatory,
      probability: item.detail.probability,
      riskDensity: item.density,
      schedulingPriority: item.dagDensity,
      expectedDurationMs: item.durationMs,
      priorityRank: i + 1,
      reasonCode,
      summary: explainDecision(reasonCode, item.detail.probability, item.detail.topSignals),
      topSignals: item.detail.topSignals,
      ...(item.candidate.affectedTestPaths !== undefined && item.candidate.affectedTestPaths.length > 0
        ? { affectedTestPaths: item.candidate.affectedTestPaths }
        : {})
    })
  }

  return {
    commit: change.commit,
    stage: options.stage,
    requestedMode: options.mode,
    effectiveMode,
    fallback,
    fallbackReason,
    criticalFileEscalation: criticalEscalation,
    diffUnavailable,
    decisions,
    selectedTargets,
    skippedTargets: [],
    shadowWouldSkipTargets,
    priorityOrder,
    estimatedComputeSavedFraction: 0,
    simulatedShadowComputeFraction: totalDuration === 0 ? 0 : shadowSkippedDuration / totalDuration,
    predictionLatencyMs: Math.max(0, performance.now() - started),
    modelDigest: validModel ? model.receipt.modelDigest : "cold-start-structural"
  }
}

/**
 * 100% fail-open wrapper around `planChange`: on any unexpected runtime error
 * returns a safe full-run plan covering every candidate target.
 *
 * @category safety
 * @since 1.0.0
 * @throws {never}
 */
export const planChangeFailOpen = (
  change: PendingChange,
  model: PredictiveModel | undefined,
  options: PlanOptions,
  planner: typeof planChange = planChange
): ChangePlan => {
  const started = performance.now()
  try {
    return planner(change, model, options)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const decisions: Array<TargetDecision> = change.candidates.map((candidate, index) => ({
      target: candidate.target,
      decision: "run",
      shadowDecision: "run",
      mandatory: isMandatoryTarget(candidate, options.config?.mandatory),
      probability: 1,
      riskDensity: 1,
      expectedDurationMs: candidate.expectedDurationMs ?? 1000,
      priorityRank: index + 1,
      reasonCode: "model-fallback",
      summary: "Valid predictive model unavailable; falling back to full incremental CI.",
      topSignals: []
    }))
    const all = change.candidates.map((candidate) => candidate.target)
    return {
      commit: change.commit,
      stage: options.stage,
      requestedMode: options.mode,
      effectiveMode: "off",
      fallback: true,
      fallbackReason: `Fail-open fallback after planner error: ${message}`,
      criticalFileEscalation: false,
      diffUnavailable: change.diffUnknown === true,
      decisions,
      selectedTargets: all,
      skippedTargets: [],
      shadowWouldSkipTargets: [],
      priorityOrder: [],
      estimatedComputeSavedFraction: 0,
      simulatedShadowComputeFraction: 0,
      predictionLatencyMs: Math.max(0, performance.now() - started),
      modelDigest: "fallback"
    }
  }
}
