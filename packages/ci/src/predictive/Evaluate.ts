/**
 * Strict chronological unseen-holdout simulation using pre-holdout frozen
 * policies, causal prior duration estimates, skipped-target observation
 * blinding, missed-failure latency penalties and honest independent-worker
 * accounting.
 *
 * Never sweeps or tunes cutoffs on holdout outcomes, never leaks realized run
 * durations into pre-execution features or ranking and never learns from
 * targets a simulated stage chose to skip.
 *
 * @throws {never}
 * @since 1.0.0
 */

import { trainPredictiveModel } from "./Calibrate.ts"
import { type CommitBucket, groupChronologically, ingestCompletedBefore, toPendingChange } from "./Chronology.ts"
import type {
  DatasetProvenance,
  EconomicsConfig,
  EvidenceVerdict,
  PredictiveConfig,
  PredictiveObservation,
  ReproducibilityReceipt,
  Stage
} from "./Contract.ts"
import { type CurvePoint, evaluateFrozenCurveAndBars, type HoldoutEstimate } from "./Curve.ts"
import { wilsonLower95 } from "./Cutoffs.ts"
import { HistoryIndex } from "./Features.ts"
import { predictVector, type TrainOptions } from "./Gbdt.ts"
import { planChange } from "./Policy.ts"
import { defaultPredictiveConfig, isMandatoryTarget, stagePolicies } from "./Rules.ts"
import { DAY_MS } from "./Signals.ts"

const STAGES: ReadonlyArray<Stage> = ["agent", "local", "draft", "pr", "merge", "release"]

/**
 * Explicit disclosure of offline simulation assumptions embedded in every report.
 *
 * @category constants
 * @since 1.0.0
 */
export const SIMULATION_ASSUMPTIONS =
  "Offline simulation using pre-holdout frozen policy, causal prior duration estimates, skipped-target observation blinding, missed-failure fallback latency penalty and independent-worker makespan (excludes DAG/cache dependencies; not realized runner billing)."

/**
 * Simulated parallel runner timing summary for one change.
 *
 * @category models
 * @since 1.0.0
 */
export interface ParallelRunTiming {
  readonly wallMs: number
  readonly runnerMs: number
  readonly firstFailureMs: number | undefined
}

/**
 * Simulate execution of ordered independent targets across `parallelRunners`
 * workers, adding `overheadMs` before the first target begins.
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {never}
 */
export const simulateParallelRun = (
  tasks: ReadonlyArray<{ readonly durationMs: number; readonly failed: boolean }>,
  parallelRunners: number,
  overheadMs = 0
): ParallelRunTiming => {
  const workers = Math.max(1, parallelRunners)
  const slots = new Float64Array(workers)
  let runnerMs = overheadMs
  let firstFailureMs: number | undefined

  for (const task of tasks) {
    let bestWorker = 0
    for (let w = 1; w < workers; w++) if (slots[w]! < slots[bestWorker]!) bestWorker = w
    const dur = Math.max(0, task.durationMs)
    const finish = slots[bestWorker]! + dur
    slots[bestWorker] = finish
    runnerMs += dur
    if (task.failed && (firstFailureMs === undefined || finish < firstFailureMs)) firstFailureMs = finish
  }
  let maxSlot = 0
  for (let w = 0; w < workers; w++) if (slots[w]! > maxSlot) maxSlot = slots[w]!
  return {
    wallMs: overheadMs + maxSlot,
    runnerMs,
    firstFailureMs: firstFailureMs === undefined ? undefined : overheadMs + firstFailureMs
  }
}

/**
 * Deterministic percentile over a numeric array.
 *
 * @category statistics
 * @since 1.0.0
 * @throws {never}
 */
export const percentile = (values: ReadonlyArray<number>, p: number): number => {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return sorted[index]!
}

/**
 * Simultaneous unseen-holdout offline simulation scorecard for one delivery stage.
 *
 * @category models
 * @since 1.0.0
 */
export interface StageEvaluation {
  readonly stage: Stage
  readonly changes: number
  readonly observations: number
  readonly failures: number
  readonly failedChanges: number
  readonly caughtFailures: number
  readonly caughtChanges: number
  readonly missedFailedChanges: number
  readonly skippedTargets: number
  readonly criticalSkips: number
  readonly testRecall: number | undefined
  readonly testRecallWilsonLower95: number
  readonly changeRecall: number | undefined
  readonly changeRecallWilsonLower95: number
  readonly skippedFraction: number
  readonly selectionRate: number
  readonly normalRunnerMs: number
  readonly predictiveRunnerMs: number
  readonly overheadMs: number
  readonly netComputeSavedFraction: number
  readonly firstFailureSpeedup: number | undefined
  readonly greenSpeedup: number | undefined
  readonly costPerChangeUsd: number
  readonly netSavedUsdPerChange: number
  readonly savingsVsPriceRatio: number
  readonly meetsRecallGoal: boolean
  readonly simulatedSavingsWithinTarget: boolean
}

/**
 * Complete strict chronological unseen-holdout offline simulation report.
 *
 * @category models
 * @since 1.0.0
 */
export interface ChronologicalReport {
  readonly repository: string
  readonly ecosystem: string
  readonly provenance: DatasetProvenance
  readonly simulationAssumptions: string
  readonly totalChanges: number
  readonly totalObservations: number
  readonly historyChanges: number
  readonly holdoutChanges: number
  readonly holdoutObservations: number
  readonly holdoutGenuineFailures: number
  readonly holdoutGenuineFailingChanges: number
  readonly holdoutFlakyObservations: number
  readonly holdoutDays: number
  readonly stages: Readonly<Record<Stage, StageEvaluation>>
  readonly weeklyCheck: {
    readonly pointEstimateWithinTarget: boolean
    readonly testRecall: number | undefined
    readonly selectionRate: number
  }
  readonly facebookParity: {
    readonly pointEstimateWithinTarget: boolean
    readonly testRecall: number | undefined
    readonly changeRecall: number | undefined
    readonly selectionRate: number
  }
  readonly curve: ReadonlyArray<CurvePoint>
  readonly latency: {
    readonly p50Ms: number
    readonly p95Ms: number
    readonly p99Ms: number
    readonly meanMs: number
    readonly trainMs: number
    readonly totalReportMs: number
  }
  readonly receipt: ReproducibilityReceipt
  readonly evidence: EvidenceVerdict
}

/**
 * Options for running a strict chronological unseen-holdout offline simulation.
 *
 * @category models
 * @since 1.0.0
 */
export interface EvaluateOptions {
  readonly repository?: string | undefined
  readonly ecosystem?: string | undefined
  readonly provenance?: DatasetProvenance | undefined
  readonly holdoutFraction?: number | undefined
  readonly config?: PredictiveConfig | undefined
  readonly trainOptions?: Partial<TrainOptions> | undefined
  readonly planner?: typeof planChange | undefined
}

/**
 * Execute a strict chronological unseen-holdout offline simulation using a
 * model and cutoffs frozen before holdout begins.
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {never}
 */
export const evaluateChronological = (
  observations: ReadonlyArray<PredictiveObservation>,
  options: EvaluateOptions = {}
): ChronologicalReport => {
  const reportStarted = performance.now()
  const config = options.config ?? defaultPredictiveConfig
  const provenance: DatasetProvenance = options.provenance ?? "real-local-workspace"
  const economics: EconomicsConfig = config.economics
  const holdoutFraction = Math.max(0.05, Math.min(0.5, options.holdoutFraction ?? 0.25))
  const buckets = groupChronologically(observations)

  const splitIndex = buckets.length >= 2
    ? Math.max(1, Math.min(buckets.length - 1, Math.floor(buckets.length * (1 - holdoutFraction))))
    : buckets.length
  const holdoutBuckets = buckets.slice(splitIndex)
  const cutoff = holdoutBuckets[0]?.startedAt ?? Infinity
  // Purge entire in-flight runs. Their labels were unknown at prediction time.
  const historyBuckets = buckets.slice(0, splitIndex).filter((bucket) => bucket.completedAt < cutoff)
  const historyObs = historyBuckets.flatMap((bucket) => bucket.items)
  const holdoutObs = holdoutBuckets.flatMap((bucket) => bucket.items)

  const trainStarted = performance.now()
  const model = trainPredictiveModel(historyObs, config, options.trainOptions, provenance)
  const trainMs = Math.max(0, performance.now() - trainStarted)

  const shadowIndex = HistoryIndex.fromSummary(model.history)
  const shadowPending: Array<CommitBucket> = []
  const stageIndices = Object.fromEntries(
    STAGES.map((stage) => [stage, HistoryIndex.fromSummary(model.history)])
  ) as Record<Stage, HistoryIndex>
  const stagePending = Object.fromEntries(
    STAGES.map((stage) => [stage, [] as Array<CommitBucket>])
  ) as Record<Stage, Array<CommitBucket>>

  const latencies: Array<number> = []
  const holdoutEstimates: Array<HoldoutEstimate> = []

  const accumulators = Object.fromEntries(
    STAGES.map((stage) => [
      stage,
      {
        failures: 0,
        failedChanges: 0,
        caughtFailures: 0,
        caughtChanges: 0,
        skippedTargets: 0,
        criticalSkips: 0,
        normalRunnerMs: 0,
        predictiveRunnerMs: 0,
        overheadMs: 0,
        normalFirstFail: [] as Array<number>,
        predFirstFail: [] as Array<number>,
        normalGreenWall: [] as Array<number>,
        predGreenWall: [] as Array<number>
      }
    ])
  )
  const amortizedTrainPerChangeMs = holdoutBuckets.length > 0 ? trainMs / holdoutBuckets.length : 0
  const planner = options.planner ?? planChange

  for (const bucket of holdoutBuckets) {
    ingestCompletedBefore(shadowIndex, shadowPending, bucket.startedAt)
    const change = toPendingChange(bucket)
    const outcomeMap = new Map(bucket.items.map((obs) => [obs.target, obs]))
    const normalTasks = bucket.items.map((obs) => ({ durationMs: obs.durationMs, failed: obs.failed }))
    const normalTiming = simulateParallelRun(normalTasks, economics.parallelRunners, 0)
    const commitHasFailure = bucket.items.some((obs) => obs.failed)

    const scoreStarted = performance.now()
    for (let i = 0; i < change.candidates.length; i++) {
      const candidate = change.candidates[i]!
      const obs = bucket.items[i]!
      const estDurMs = shadowIndex.expectedDurationMs(candidate.target, 1000)
      const detail = predictVector(model, shadowIndex.extract(change, candidate))
      holdoutEstimates.push({
        runKey: bucket.runKey,
        commit: bucket.commit,
        target: candidate.target,
        probability: detail.probability,
        estimatedDurationMs: estDurMs,
        actualDurationMs: obs.durationMs,
        failed: obs.failed,
        mandatory: isMandatoryTarget(candidate, config.mandatory)
      })
    }
    latencies.push(Math.max(0, performance.now() - scoreStarted))
    shadowPending.push(bucket)

    for (const stage of STAGES) {
      const acc = accumulators[stage]!
      const stageIndex = stageIndices[stage]
      const pendingQueue = stagePending[stage]
      ingestCompletedBefore(stageIndex, pendingQueue, bucket.startedAt)

      const plan = planner(change, model, {
        stage,
        mode: stage === "release" ? "prioritize" : "shadow",
        config,
        index: stageIndex
      })
      const stageOverhead = plan.predictionLatencyMs + economics.fixedOverheadMs + amortizedTrainPerChangeMs
      const selectedSet = new Set<string>()
      let stageSkipped = 0
      for (const decision of plan.decisions) {
        const simulated = plan.effectiveMode === "off"
          ? "run"
          : decision.decision === "skip"
          ? "skip"
          : decision.shadowDecision
        if (simulated === "skip") {
          stageSkipped += 1
          if (decision.mandatory) acc.criticalSkips += 1
        } else {
          selectedSet.add(decision.target)
        }
      }
      const order = plan.effectiveMode === "off" ? bucket.items.map((obs) => obs.target) : plan.priorityOrder
      const orderedSelected = order
        .filter((label) => selectedSet.has(label))
        .map((label) => {
          const obs = outcomeMap.get(label)!
          return { durationMs: obs.durationMs, failed: obs.failed }
        })
      const predTiming = simulateParallelRun(orderedSelected, economics.parallelRunners, stageOverhead)

      acc.normalRunnerMs += normalTiming.runnerMs
      acc.predictiveRunnerMs += predTiming.runnerMs
      acc.overheadMs += stageOverhead
      acc.skippedTargets += stageSkipped

      if (commitHasFailure) {
        acc.failedChanges += 1
        let caughtAny = false
        for (const obs of bucket.items) {
          if (!obs.failed) continue
          acc.failures += 1
          if (selectedSet.has(obs.target)) {
            acc.caughtFailures += 1
            caughtAny = true
          }
        }
        acc.normalFirstFail.push(normalTiming.firstFailureMs!)
        if (caughtAny) {
          acc.caughtChanges += 1
          acc.predFirstFail.push(predTiming.firstFailureMs!)
        } else {
          // Honest penalty: missed failing change requires subsequent full verification run.
          acc.predFirstFail.push(predTiming.wallMs + normalTiming.firstFailureMs!)
        }
      } else {
        acc.normalGreenWall.push(normalTiming.wallMs)
        acc.predGreenWall.push(predTiming.wallMs)
      }

      // Skipped-target observation blinding: each simulated stage only observes targets it executed.
      const observedItems = bucket.items.filter((obs) => selectedSet.has(obs.target))
      if (observedItems.length > 0) {
        pendingQueue.push({ ...bucket, items: observedItems })
      }
    }
  }

  const stageReports = Object.fromEntries(
    STAGES.map((stage): readonly [Stage, StageEvaluation] => {
      const acc = accumulators[stage]!
      const policy = stagePolicies[stage]
      const testRecall = acc.failures === 0 ? undefined : acc.caughtFailures / acc.failures
      const changeRecall = acc.failedChanges === 0 ? undefined : acc.caughtChanges / acc.failedChanges
      const skippedFraction = holdoutObs.length === 0 ? 0 : acc.skippedTargets / holdoutObs.length
      const netComputeSavedFraction = acc.normalRunnerMs === 0
        ? 0
        : (acc.normalRunnerMs - acc.predictiveRunnerMs) / acc.normalRunnerMs
      const medNormFail = percentile(acc.normalFirstFail, 0.5)
      const medPredFail = percentile(acc.predFirstFail, 0.5)
      const firstFailureSpeedup = acc.predFirstFail.length > 0 && medPredFail > 0
        ? medNormFail / medPredFail
        : undefined
      const medNormGreen = percentile(acc.normalGreenWall, 0.5)
      const medPredGreen = percentile(acc.predGreenWall, 0.5)
      const greenSpeedup = acc.predGreenWall.length > 0 && medPredGreen > 0
        ? medNormGreen / medPredGreen
        : undefined
      const changes = holdoutBuckets.length
      const costPerChangeUsd = changes === 0
        ? 0
        : (acc.overheadMs / 1000 / changes) * economics.runnerCostUsdPerSec
      const netSavedUsdPerChange = changes === 0
        ? 0
        : ((acc.normalRunnerMs - acc.predictiveRunnerMs) / 1000 / changes) * economics.runnerCostUsdPerSec
      const savingsVsPriceRatio = economics.pricePerChangeUsd > 0
        ? netSavedUsdPerChange / economics.pricePerChangeUsd
        : 0

      return [
        stage,
        {
          stage,
          changes,
          observations: holdoutObs.length,
          failures: acc.failures,
          failedChanges: acc.failedChanges,
          caughtFailures: acc.caughtFailures,
          caughtChanges: acc.caughtChanges,
          missedFailedChanges: acc.failedChanges - acc.caughtChanges,
          skippedTargets: acc.skippedTargets,
          criticalSkips: acc.criticalSkips,
          testRecall,
          testRecallWilsonLower95: wilsonLower95(acc.caughtFailures, acc.failures),
          changeRecall,
          changeRecallWilsonLower95: wilsonLower95(acc.caughtChanges, acc.failedChanges),
          skippedFraction,
          selectionRate: 1 - skippedFraction,
          normalRunnerMs: acc.normalRunnerMs,
          predictiveRunnerMs: acc.predictiveRunnerMs,
          overheadMs: acc.overheadMs,
          netComputeSavedFraction,
          firstFailureSpeedup,
          greenSpeedup,
          costPerChangeUsd,
          netSavedUsdPerChange,
          savingsVsPriceRatio,
          meetsRecallGoal: acc.failedChanges >= policy.minGenuineFailingChanges &&
            wilsonLower95(acc.caughtChanges, acc.failedChanges) >= policy.targetChangeRecall &&
            wilsonLower95(acc.caughtFailures, acc.failures) >= policy.targetTestRecall,
          simulatedSavingsWithinTarget: policy.deterministicOnly
            ? acc.skippedTargets === 0
            : netComputeSavedFraction >= policy.targetComputeSavings
        }
      ]
    })
  ) as Readonly<Record<Stage, StageEvaluation>>

  const { curve, facebook, weekly } = evaluateFrozenCurveAndBars(holdoutEstimates, model.frozenCutoffs)
  const holdoutDays = holdoutBuckets.length >= 2
    ? Math.max(0, (holdoutBuckets.at(-1)!.completedAt - holdoutBuckets[0]!.startedAt) / DAY_MS)
    : 0
  const meanLatency = latencies.length === 0 ? 0 : latencies.reduce((a, b) => a + b, 0) / latencies.length

  return {
    repository: options.repository ?? observations[0]?.repository ?? "unknown",
    ecosystem: options.ecosystem ?? observations[0]?.ecosystem ?? "unknown",
    provenance,
    simulationAssumptions: SIMULATION_ASSUMPTIONS,
    totalChanges: buckets.length,
    totalObservations: observations.length,
    historyChanges: historyBuckets.length,
    holdoutChanges: holdoutBuckets.length,
    holdoutObservations: holdoutObs.length,
    holdoutGenuineFailures: holdoutObs.filter((obs) => obs.failed).length,
    holdoutGenuineFailingChanges: holdoutBuckets.filter((b) => b.items.some((obs) => obs.failed)).length,
    holdoutFlakyObservations: holdoutObs.filter((obs) => obs.flaky).length,
    holdoutDays,
    stages: stageReports,
    weeklyCheck: weekly,
    facebookParity: facebook,
    curve,
    latency: {
      p50Ms: percentile(latencies, 0.5),
      p95Ms: percentile(latencies, 0.95),
      p99Ms: percentile(latencies, 0.99),
      meanMs: meanLatency,
      trainMs,
      totalReportMs: Math.max(0, performance.now() - reportStarted)
    },
    receipt: model.receipt,
    evidence: model.evidence
  }
}
