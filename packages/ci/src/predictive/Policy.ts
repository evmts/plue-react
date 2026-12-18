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
import { FI, matrixFamilyOf } from "./Signals.ts"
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
  readonly parallelRunners?: number | undefined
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
  const stageCalFailedVal = stageCal !== undefined &&
    stageCal.calibrationFailures > 0 &&
    stageCal.calibrationChangeRecall < policy.targetChangeRecall
  const scoreCutoff = stageCal === undefined ? 0.03 : stageCalFailedVal ? 0 : stageCal.scoreCutoff
  const densityCutoff = stageCal === undefined ? 0 : stageCalFailedVal ? 0 : stageCal.densityCutoff
  const countCutoff = stageCal === undefined ? 5 : stageCalFailedVal ? 0 : stageCal.countCutoff
  const densityExponent = policy.densityExponent
  // Cap the duration discount at half the most latency-sensitive stage.
  // Keep short checks competitive in large queues, without increasing
  // the duration penalty beyond a stage's own calibrated exponent.
  const dispatchExponent = Math.min(densityExponent, 0.275)
  const parallelRunners = Math.max(1, options.parallelRunners ?? config.economics.parallelRunners)
  const activeModel = validModel
    ? model
    : { baseLogOdds: -3.4, trees: [], gbdtWeight: 0, calibrator: { slope: 1, intercept: 0 } }

  const evaluated = change.candidates.map((candidate) => {
    const vector = history.extract(change, candidate)
    const detail = predictVector(activeModel, vector)
    const mandatory = isMandatoryTarget(candidate, config.mandatory)
    const durationMs = Math.max(1, candidate.expectedDurationMs ?? history.expectedDurationMs(candidate.target, 1000))
    const durationMadMs = candidate.expectedDurationMs !== undefined
      ? 0
      : history.expectedDurationMadMs(candidate.target)
    const guardDurationMs = durationMs + 0.5 * durationMadMs
    const density = riskDensityOf(detail.probability, durationMs, densityExponent)
    const isNewTarget = validModel && model.receipt.trainingObservations > 0 && vector[FI.targetNovelty]! >= 0.99
    const historicalRisk = history.schedulingRisk(candidate.target, change.at, detail.probability)
    // Passing runs on unrelated changes say little about a test which
    // imports the very export edited now. Retain that model signal.
    const confirmedOverlap = vector[FI.directInputMatch]! * vector[FI.importReachable]! * vector[FI.symbolOverlapRatio]!
    const schedulingRisk = Math.max(historicalRisk, confirmedOverlap * detail.probability)
    // Blend recent outcomes with the model instead of letting a long
    // passing streak suppress change-specific risk.
    const baseDispatchRisk = (10 * detail.probability + schedulingRisk) / 11
    // Demote chronic preexisting-red targets in dispatch order (never skipping!)
    // so already-known-red monoliths do not starve newly-red regression discovery.
    const priorStreak = history.priorFailStreak(candidate.target)
    const dispatchRisk = priorStreak > 0 ? baseDispatchRisk * (0.04 / priorStreak) : baseDispatchRisk
    const schedulingDensity = riskDensityOf(dispatchRisk, durationMs, dispatchExponent)
    return {
      candidate,
      detail,
      mandatory,
      durationMs,
      guardDurationMs,
      density,
      dispatchRisk,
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

  // Matrix variants and historically co-failing targets often report redundant
  // failures. Normalize sibling families (including trailing numeric shards
  // when multiple siblings share a prefix) and greedily apply family + causal
  // co-failure submodular discounting to maximize early independent coverage.
  if (effectiveMode !== "off") {
    const baseFamilies = evaluated.map((item) => matrixFamilyOf(item.candidate.target))
    const numericPrefixCounts = new Map<string, number>()
    for (const fam of baseFamilies) {
      const stripped = fam.replace(/-\d+$/, "")
      if (stripped !== fam) {
        numericPrefixCounts.set(stripped, (numericPrefixCounts.get(stripped) ?? 0) + 1)
      }
    }
    const families = baseFamilies.map((fam) => {
      const stripped = fam.replace(/-\d+$/, "")
      return stripped !== fam && numericPrefixCounts.get(stripped)! >= 2 ? stripped : fam
    })

    const nonMandatoryIndices: Array<number> = []
    const maxCoFailAlpha = new Float64Array(evaluated.length)
    for (let i = 0; i < evaluated.length; i++) {
      if (!evaluated[i]!.mandatory) nonMandatoryIndices.push(i)
    }

    const familySeen = new Map<string, number>()
    const picked = new Uint8Array(evaluated.length)
    const maxSubmodularPicks = Math.min(nonMandatoryIndices.length, 64)

    for (let step = 0; step < nonMandatoryIndices.length; step++) {
      let bestIdx = -1
      let bestScore = -1
      for (let k = 0; k < nonMandatoryIndices.length; k++) {
        const idx = nonMandatoryIndices[k]!
        if (picked[idx] === 1) continue
        const famRank = (familySeen.get(families[idx]!) ?? 0) + 1
        const score = (evaluated[idx]!.schedulingDensity / famRank) * (1 - maxCoFailAlpha[idx]!)
        if (
          bestIdx === -1 ||
          score > bestScore ||
          (score === bestScore &&
            compareText(evaluated[idx]!.candidate.target, evaluated[bestIdx]!.candidate.target) < 0)
        ) {
          bestIdx = idx
          bestScore = score
        }
      }
      picked[bestIdx] = 1
      evaluated[bestIdx]!.dagDensity = bestScore

      const fam = families[bestIdx]!
      familySeen.set(fam, (familySeen.get(fam) ?? 0) + 1)

      if (step < maxSubmodularPicks) {
        const pickedTarget = evaluated[bestIdx]!.candidate.target
        for (let k = 0; k < nonMandatoryIndices.length; k++) {
          const otherIdx = nonMandatoryIndices[k]!
          if (picked[otherIdx] === 1 || families[otherIdx] === fam) continue
          const alpha = history.coFailureDiscount(pickedTarget, evaluated[otherIdx]!.candidate.target)
          if (alpha > maxCoFailAlpha[otherIdx]!) maxCoFailAlpha[otherIdx] = alpha
        }
      }
    }
  }

  // Multi-hop bounded DAG prerequisite promotion: share priority upward across
  // dependency chains with sqrt fan-in damping while terminating safely on cycles.
  const byLabel = new Map(evaluated.map((item) => [item.candidate.target, item]))
  const maxDagPasses = Math.min(8, evaluated.length)
  for (let pass = 0; pass < maxDagPasses; pass++) {
    let changed = false
    for (const item of evaluated) {
      const deps = item.candidate.dependencies
      if (deps === undefined || deps.length === 0) continue
      const share = item.dagDensity / Math.sqrt(1 + deps.length)
      for (const dep of deps) {
        const depItem = byLabel.get(dep)
        if (depItem !== undefined && share > depItem.dagDensity + 1e-12) {
          depItem.dagDensity = share
          changed = true
        }
      }
    }
    if (!changed) break
  }

  const compareWspt = (a: (typeof evaluated)[number], b: (typeof evaluated)[number]): number =>
    Number(b.mandatory) - Number(a.mandatory) ||
    b.dagDensity - a.dagDensity ||
    b.schedulingDensity - a.schedulingDensity ||
    b.density - a.density ||
    b.detail.probability - a.detail.probability ||
    compareText(a.candidate.target, b.candidate.target)

  if (effectiveMode !== "off") {
    evaluated.sort(compareWspt)

    // Slack-Guarded Risk-Density (SGRD) parallel scheduling: preserve WSPT
    // fast-fail ordering while promoting urgent long stragglers whenever
    // delaying them would stretch parallel makespan on W >= 2 runners (without
    // displacing genuinely elevated-risk fast checks). Within the t=0 Wave-1
    // batch (all starting simultaneously on W workers), preserve WSPT order so
    // rank #1 remains optimal for W=1 as well.
    if (parallelRunners >= 2 && evaluated.length > parallelRunners) {
      let totalGuard = 0
      let maxGuard = 0
      const optDags: Array<number> = []
      for (const item of evaluated) {
        totalGuard += item.guardDurationMs
        if (item.guardDurationMs > maxGuard) maxGuard = item.guardDurationMs
        if (!item.mandatory) optDags.push(item.dagDensity)
      }
      optDags.sort((a, b) => a - b)
      const medDag = optDags.length === 0 ? 0 : optDags[Math.floor(optDags.length / 2)]!

      const makespanBound = Math.max(totalGuard / parallelRunners, maxGuard) * 0.90
      const maxWave1Urgent = Math.max(1, Math.floor(parallelRunners / 2))
      const slots = new Float64Array(parallelRunners)
      const used = new Uint8Array(evaluated.length)
      const wave1: Array<(typeof evaluated)[number]> = []
      const later: Array<(typeof evaluated)[number]> = []
      let wave1UrgentCount = 0

      for (let step = 0; step < evaluated.length; step++) {
        let bestWorker = 0
        for (let w = 1; w < parallelRunners; w++) {
          if (slots[w]! < slots[bestWorker]!) bestWorker = w
        }
        const t = slots[bestWorker]!

        // Mandatory checks always dispatch ahead of optional checks.
        let chosenIdx = -1
        for (let i = 0; i < evaluated.length; i++) {
          if (used[i] === 0 && evaluated[i]!.mandatory) {
            chosenIdx = i
            break
          }
        }

        if (chosenIdx === -1) {
          let wsptIdx = -1
          for (let i = 0; i < evaluated.length; i++) {
            if (used[i] === 0) {
              wsptIdx = i
              break
            }
          }
          const wsptItem = evaluated[wsptIdx]!
          const inWave1 = t === 0 && wave1.length < parallelRunners
          const wsptElevated = wsptItem.dagDensity >= Math.max(1e-9, medDag * 1.5)

          // Promote urgent stragglers whose guarded completion reaches the makespan bound.
          let urgentIdx = -1
          let urgentGuard = -1
          const canPromoteUrgent = !inWave1 || wave1UrgentCount < maxWave1Urgent
          if (canPromoteUrgent) {
            for (let i = 0; i < evaluated.length; i++) {
              if (used[i] === 1) continue
              const g = evaluated[i]!.guardDurationMs
              if (t + g >= makespanBound && g > urgentGuard) {
                urgentGuard = g
                urgentIdx = i
              }
            }
          }

          // Do not let a low-risk urgent straggler displace a genuinely high-risk fast check.
          if (
            urgentIdx !== -1 &&
            wsptElevated &&
            wsptItem.dagDensity > evaluated[urgentIdx]!.dagDensity * 1.5 &&
            wsptItem.guardDurationMs <= 0.25 * makespanBound
          ) {
            chosenIdx = wsptIdx
          } else if (urgentIdx !== -1) {
            chosenIdx = urgentIdx
            if (inWave1) wave1UrgentCount += 1
          } else {
            chosenIdx = wsptIdx
          }
        }

        used[chosenIdx] = 1
        const chosen = evaluated[chosenIdx]!
        slots[bestWorker] = t + chosen.guardDurationMs
        if (t === 0 && wave1.length < parallelRunners) wave1.push(chosen)
        else later.push(chosen)
      }

      wave1.sort(compareWspt)
      const scheduled = [...wave1, ...later]
      for (let i = 0; i < scheduled.length; i++) evaluated[i] = scheduled[i]!
    }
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
