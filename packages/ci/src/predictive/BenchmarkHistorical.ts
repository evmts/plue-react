/**
 * Historical GitHub Actions job replay evaluator for Smithers Predictive CI.
 *
 * Uses the real existing trainer, feature extractor and planner with strict
 * chronological splits, completion-time barriers, causal pass-to-fail
 * regression attribution and honest missed-regression fallback penalties.
 *
 * Pure and portable across Node, Bun, browsers and Cloudflare Workers.
 *
 * @throws {never}
 * @since 1.0.0
 */

import { auditChronology } from "./BenchmarkNormalize.ts"
import type { RepoBenchmarkReport } from "./BenchmarkReportSchema.ts"
import {
  type ExclusionAccounting,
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
import { trainPredictiveModel } from "./Calibrate.ts"
import {
  type CommitBucket,
  completionOrder,
  groupChronologically,
  ingestCompletedBefore,
  toPendingChange
} from "./Chronology.ts"
import type { PredictiveConfig, PredictiveObservation, Stage } from "./Contract.ts"
import { HistoryIndex } from "./Features.ts"
import { planChange } from "./Policy.ts"
import { compareText, defaultPredictiveConfig, isMandatoryTarget } from "./Rules.ts"

/**
 * Raw paired per-commit series retained alongside each `RepoBenchmarkReport`
 * so multi-repository aggregation computes exact pooled confidence intervals
 * and empirical percentiles rather than averaging per-repo summary statistics.
 *
 * @category models
 * @since 1.0.0
 */
export interface RepoRawBenchmarkSeries {
  readonly bestPossibleFeedbackMs?: ReadonlyArray<number>
  readonly observedFeedbackMs?: ReadonlyArray<number>
  readonly allChecks?: ReadonlyArray<{
    readonly workers: number
    readonly controlMs: ReadonlyArray<number>
    readonly priorityMs: ReadonlyArray<number>
  }>
  readonly baselineFirstActionableMs: ReadonlyArray<number>
  readonly predictiveFirstActionableMs: ReadonlyArray<number>
  readonly baselineGreenMs: ReadonlyArray<number>
  readonly predictiveGreenMs: ReadonlyArray<number>
  readonly baselineComputeMs: ReadonlyArray<number>
  readonly predictiveComputeMs: ReadonlyArray<number>
  readonly scoringLatenciesMs: ReadonlyArray<number>
  readonly extractionLatenciesMs: ReadonlyArray<number>
  readonly caughtAttributedChanges: number
  readonly totalAttributedChanges: number
  readonly caughtCriticalChanges: number
  readonly totalCriticalChanges: number
  readonly criticalSkips: number
}

/**
 * Paired per-repository report and exact raw series for aggregation.
 *
 * @category models
 * @since 1.0.0
 */
export interface RepoBenchmarkBundle {
  readonly report: RepoBenchmarkReport
  readonly raw: RepoRawBenchmarkSeries
}

/**
 * Options for historical GitHub Actions job replay evaluation.
 *
 * @category models
 * @since 1.0.0
 */
export interface HistoricalBenchmarkOptions {
  readonly stage?: Stage | undefined
  readonly holdoutFraction?: number | undefined
  readonly seed?: number | undefined
  readonly config?: PredictiveConfig | undefined
  readonly parallelRunners?: number | undefined
  readonly startupOverheadMs?: number | undefined
  readonly extractionMsByCommit?: ReadonlyMap<string, number> | undefined
  readonly extractionLatenciesMs?: ReadonlyArray<number> | undefined
  readonly externalConstraints?: ReadonlyArray<string> | undefined
}

const simulateAttributedTiming = (
  ordered: ReadonlyArray<{ readonly durationMs: number; readonly attributed: boolean }>,
  parallelRunners: number,
  overheadMs: number
): { readonly wallMs: number; readonly runnerMs: number; readonly firstAttributedMs: number | undefined } => {
  const workers = Math.max(1, parallelRunners)
  const slots = new Float64Array(workers)
  let runnerMs = overheadMs
  let firstAttributedMs: number | undefined
  for (const task of ordered) {
    let best = 0
    for (let w = 1; w < workers; w++) if (slots[w]! < slots[best]!) best = w
    const dur = Math.max(0, task.durationMs)
    const finish = slots[best]! + dur
    slots[best] = finish
    runnerMs += dur
    if (task.attributed && (firstAttributedMs === undefined || finish < firstAttributedMs)) {
      firstAttributedMs = finish
    }
  }
  let maxSlot = 0
  for (let w = 0; w < workers; w++) if (slots[w]! > maxSlot) maxSlot = slots[w]!
  return {
    wallMs: overheadMs + maxSlot,
    runnerMs,
    firstAttributedMs: firstAttributedMs === undefined ? undefined : overheadMs + firstAttributedMs
  }
}

const meanOrNull = (values: ReadonlyArray<number>): number | null =>
  values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length

/**
 * Evaluate one pinned repository in `historical-replay` mode as a quick
 * optimization signal using strictly chronological train/holdout splits,
 * causal pass-to-fail regression attribution and real predictor scoring.
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {never}
 */
export const evaluateHistoricalRepoBenchmark = (
  entry: PinnedRepoEntry,
  observations: ReadonlyArray<PredictiveObservation>,
  accounting: ExclusionAccounting,
  options: HistoricalBenchmarkOptions = {}
): RepoBenchmarkBundle => {
  const stage: Stage = options.stage ?? "pr"
  const holdoutFraction = Math.max(0.05, Math.min(0.5, options.holdoutFraction ?? 0.3))
  const seed = options.seed ?? 20261215
  const config = options.config ?? defaultPredictiveConfig
  const parallelRunners = Math.max(1, options.parallelRunners ?? config.economics.parallelRunners)
  const startupOverheadMs = Math.max(0, options.startupOverheadMs ?? config.economics.fixedOverheadMs)

  const chronology = auditChronology(observations, true, false)
  const buckets = groupChronologically(observations)
  const splitIndex = buckets.length >= 2
    ? Math.max(1, Math.min(buckets.length - 1, Math.floor(buckets.length * (1 - holdoutFraction))))
    : buckets.length

  const holdoutBuckets = buckets.slice(splitIndex)
  const cutoff = holdoutBuckets[0]?.startedAt ?? Infinity
  const prefix = buckets.slice(0, splitIndex)
  const historyBuckets = prefix.filter((bucket) => bucket.completedAt < cutoff)
  const inFlight = prefix.filter((bucket) => bucket.completedAt >= cutoff)
  const historyObs = historyBuckets.flatMap((bucket) => bucket.items)

  const trainStart = performance.now()
  const model = trainPredictiveModel(historyObs, config, { seed }, "imported-external")
  const trainMs = Math.max(0, performance.now() - trainStart)
  const amortizedTrainMs = holdoutBuckets.length > 0 ? trainMs / holdoutBuckets.length : 0

  // Live policy always runs every job. Keep this history independent of
  // hypothetical selection so skipped labels never disappear from this arm.
  const liveIndex = HistoryIndex.fromSummary(model.history)
  const livePending: Array<CommitBucket> = [...inFlight]
  const bestPossibleFeedbackMs: Array<number> = []
  const observedFeedbackMs: Array<number> = []
  const allChecks = [...new Set([1, parallelRunners, 16])].sort((a, b) => a - b).map((workers) => ({
    workers,
    controlMs: [] as Array<number>,
    priorityMs: [] as Array<number>
  }))
  const stageIndex = HistoryIndex.fromSummary(model.history)
  const stagePending: Array<CommitBucket> = [...inFlight]

  const completionOrdered = [...buckets].sort(completionOrder)
  const lastTargetState = new Map<string, "pass" | "fail" | "flaky">()
  let released = 0

  const baseFirstActionableMs: Array<number> = []
  const predFirstActionableMs: Array<number> = []
  const baseGreenMs: Array<number> = []
  const predGreenMs: Array<number> = []
  const baseComputeSeries: Array<number> = []
  const predComputeSeries: Array<number> = []
  const scoringLatencies: Array<number> = []
  const extractionLatencies: Array<number> = [...(options.extractionLatenciesMs ?? [])]
  const baseRanks: Array<number> = []
  const predRanks: Array<number> = []
  const workFracs: Array<number> = []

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

  for (const bucket of holdoutBuckets) {
    while (released < completionOrdered.length && completionOrdered[released]!.completedAt < bucket.startedAt) {
      for (const item of completionOrdered[released++]!.items) {
        lastTargetState.set(item.target, item.failed ? "fail" : item.flaky ? "flaky" : "pass")
      }
    }
    ingestCompletedBefore(stageIndex, stagePending, bucket.startedAt)

    const change = toPendingChange(bucket)
    const outcomeByTarget = new Map(bucket.items.map((obs) => [obs.target, obs]))
    evaluatedObservations += bucket.items.length

    const attributedTargets = new Set<string>()
    const criticalAttributedTargets = new Set<string>()
    let hasPreexisting = false
    let hasFirstSeen = false
    let hasAnyFailure = false
    let hasAnyFlake = false

    for (const obs of bucket.items) {
      if (obs.flaky) {
        flakyObservations += 1
        hasAnyFlake = true
        continue
      }
      if (!obs.failed) continue
      hasAnyFailure = true
      const prev = lastTargetState.get(obs.target)
      if (prev === "pass") {
        attributedTargets.add(obs.target)
        if (isMandatoryTarget(obs, config.mandatory)) criticalAttributedTargets.add(obs.target)
      } else if (prev === "fail") {
        hasPreexisting = true
      } else {
        hasFirstSeen = true
      }
    }

    const extractMs = options.extractionMsByCommit?.get(bucket.commit)
    if (extractMs !== undefined) extractionLatencies.push(extractMs)

    ingestCompletedBefore(liveIndex, livePending, bucket.startedAt)
    const priorityStart = performance.now()
    const live = planChange(change, model, { stage, mode: "prioritize", config, index: liveIndex, parallelRunners })
    const priorityOverhead = startupOverheadMs + (extractMs ?? 0) + amortizedTrainMs +
      (performance.now() - priorityStart)
    livePending.push(bucket)

    const scoreStart = performance.now()
    const plan = planChange(change, model, { stage, mode: "shadow", config, index: stageIndex, parallelRunners })
    const scoreMs = Math.max(plan.predictionLatencyMs, performance.now() - scoreStart)
    scoringLatencies.push(scoreMs)

    const selectedSet = new Set<string>()
    for (const decision of plan.decisions) {
      const wouldSkip = plan.effectiveMode !== "off" && decision.shadowDecision === "skip"
      if (wouldSkip) {
        criticalSkips += Number(decision.mandatory)
      } else {
        selectedSet.add(decision.target)
      }
    }

    // Preserve observed dispatch order for the control. This field is
    // deliberately outside the pending change used to compute the scores.
    const baseOrdered = [...bucket.items].sort((a, b) =>
      (a.jobStartedAt ?? a.at) - (b.jobStartedAt ?? b.at) || compareText(a.target, b.target)
    )
    const baseTiming = simulateAttributedTiming(
      baseOrdered.map((obs) => ({ durationMs: obs.durationMs, attributed: attributedTargets.has(obs.target) })),
      parallelRunners,
      startupOverheadMs
    )

    const predOrder = plan.effectiveMode === "off"
      ? baseOrdered.map((obs) => obs.target)
      : plan.priorityOrder
    const predSelectedItems = predOrder
      .filter((label) => selectedSet.has(label))
      .map((label) => {
        const obs = outcomeByTarget.get(label)!
        return { durationMs: obs.durationMs, attributed: attributedTargets.has(label) }
      })

    const changeOverheadMs = startupOverheadMs + (extractMs ?? 0) + scoreMs + amortizedTrainMs
    const predTiming = simulateAttributedTiming(predSelectedItems, parallelRunners, changeOverheadMs)

    let commitPredCompute = predTiming.runnerMs
    totalOverheadMs += changeOverheadMs

    if (attributedTargets.size > 0) {
      // Post-score diagnostic only. With perfect foreknowledge a scheduler
      // can start the shortest newly failing job at time zero.
      bestPossibleFeedbackMs.push(
        Math.min(...[...attributedTargets].map((target) => outcomeByTarget.get(target)!.durationMs))
      )
      // Compare schedules at equal concurrency. The archive's elapsed time
      // includes real queues and dependencies, so it is descriptive only.
      const times = bucket.items.filter((o) =>
        attributedTargets.has(o.target) && o.jobStartedAt !== undefined && o.attempts.length === 1
      )
        .map((o) => Math.max(0, o.jobStartedAt! + o.durationMs - bucket.startedAt))
      if (times.length === attributedTargets.size) observedFeedbackMs.push(Math.min(...times))
      const liveOrder = live.effectiveMode === "off"
        ? baseOrdered
        : live.priorityOrder.map((label) => outcomeByTarget.get(label)!)
      const task = (o: PredictiveObservation) => ({
        durationMs: o.durationMs,
        attributed: attributedTargets.has(o.target)
      })
      for (const series of allChecks) {
        series.controlMs.push(
          simulateAttributedTiming(baseOrdered.map(task), series.workers, startupOverheadMs).firstAttributedMs!
        )
        series.priorityMs.push(
          simulateAttributedTiming(liveOrder.map(task), series.workers, priorityOverhead).firstAttributedMs!
        )
      }
      attributedRegressionChanges += 1
      attributedRegressionTargets += attributedTargets.size
      let caughtAnyAttributed = false
      for (const target of attributedTargets) {
        if (selectedSet.has(target)) {
          caughtAttributedTargets += 1
          caughtAnyAttributed = true
        }
      }

      const baseRank = baseOrdered.findIndex((obs) => attributedTargets.has(obs.target)) + 1
      const predRank = predOrder.findIndex((label) => attributedTargets.has(label)) + 1
      {
        baseRanks.push(baseRank)
        predRanks.push(predRank)
        if (predRank < baseRank) newlyRedWins += 1
        else if (predRank > baseRank) newlyRedLosses += 1
        else newlyRedTies += 1
      }

      const totalWork = baseOrdered.reduce((acc, obs) => acc + Math.max(1, obs.durationMs), 0)
      let cumWork = 0
      for (const label of predOrder) {
        const obs = outcomeByTarget.get(label)!
        cumWork += Math.max(1, obs.durationMs)
        if (attributedTargets.has(label)) {
          workFracs.push(cumWork / Math.max(1, totalWork))
          break
        }
      }

      baseFirstActionableMs.push(baseTiming.firstAttributedMs!)
      if (caughtAnyAttributed) {
        caughtAttributedChanges += 1
        predFirstActionableMs.push(predTiming.firstAttributedMs!)
      } else {
        predFirstActionableMs.push(predTiming.wallMs + baseTiming.firstAttributedMs!)
        commitPredCompute += baseTiming.runnerMs
        totalFallbackComputeMs += baseTiming.runnerMs
      }

      if (criticalAttributedTargets.size > 0) {
        criticalRegressionChanges += 1
        criticalRegressionTargets += criticalAttributedTargets.size
        const allCriticalCaught = [...criticalAttributedTargets].every((target) => selectedSet.has(target))
        caughtCriticalChanges += Number(allCriticalCaught)
      }
    } else if (hasPreexisting) {
      preexistingFailureChanges += 1
    } else if (hasFirstSeen) {
      firstSeenFailureChanges += 1
    } else if (!hasAnyFailure && !hasAnyFlake) {
      greenChanges += 1
      baseGreenMs.push(baseTiming.wallMs)
      predGreenMs.push(predTiming.wallMs)
    }

    totalBaseCompute += baseTiming.runnerMs
    totalPredCompute += commitPredCompute
    baseComputeSeries.push(baseTiming.runnerMs)
    predComputeSeries.push(commitPredCompute)

    const observedItems = bucket.items.filter((obs) => selectedSet.has(obs.target))
    stagePending.push({ ...bucket, items: observedItems })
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
    mode: "historical-replay",
    stage,
    provenance: "historical-gh-replay",
    sampleCounts: {
      pinnedRunIds: entry.runIds.length,
      historyRuns: historyBuckets.length,
      evaluatedRuns: holdoutBuckets.length,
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
    exclusions: accounting,
    chronology,
    pairingIntegrityValid: true,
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
      trainMs
    },
    externalConstraints: [...(options.externalConstraints ?? [])]
  }

  return {
    report,
    raw: {
      bestPossibleFeedbackMs,
      observedFeedbackMs,
      allChecks,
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
