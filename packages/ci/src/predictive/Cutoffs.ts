/**
 * Wilson confidence bounds, causal risk-density scoring, cutoff evaluation
 * and pre-holdout frozen policy cutoff search.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { FrozenCurveCutoff, FrozenPolicyCutoffs } from "./Contract.ts"
import { compareText, curveGoals, paperBars } from "./Rules.ts"

const COUNT_CUTOFF_GRID: ReadonlyArray<number> = [0, 1, 2, 3, 5, 10, 20, 50]
const SCORE_GRID: ReadonlyArray<number> = [
  0.95,
  0.85,
  0.75,
  0.65,
  0.55,
  0.45,
  0.35,
  0.25,
  0.18,
  0.12,
  0.08,
  0.05,
  0.03,
  0.02,
  0.01,
  0.005,
  0.002,
  0.001,
  0.0005,
  0
]

/**
 * Wilson one-sided 95% confidence lower bound for `caught` of `total`.
 *
 * @category statistics
 * @since 1.0.0
 * @throws {never}
 */
export const wilsonLower95 = (caught: number, total: number): number => {
  if (caught <= 0 || total <= 0) return 0
  const z = 1.6448536269514722
  const p = Math.min(1, caught / total)
  const z2 = z * z
  const denom = 1 + z2 / total
  const center = p + z2 / (2 * total)
  const spread = z * Math.sqrt((p * (1 - p)) / total + z2 / (4 * total * total))
  return Math.max(0, (center - spread) / denom)
}

/**
 * Single historical sample separating causal pre-execution `estimatedDurationMs`
 * (used for risk-density ranking) from post-hoc `actualDurationMs` (used only
 * for simulated compute accounting).
 *
 * @category models
 * @since 1.0.0
 */
export interface CalibrationSample {
  readonly runKey: string
  readonly commit: string
  readonly target: string
  readonly probability: number
  readonly estimatedDurationMs: number
  readonly actualDurationMs: number
  readonly failed: boolean
  readonly flaky: boolean
  readonly mandatory: boolean
}

/**
 * Compute risk density `probability / max(0.5, durationSec)^exponent`.
 *
 * @category selection
 * @since 1.0.0
 * @throws {never}
 */
export const riskDensityOf = (probability: number, durationMs: number, exponent: number): number => {
  if (exponent <= 0) return probability
  return probability / Math.pow(Math.max(0.5, durationMs / 1000), exponent)
}

/**
 * Summary of applying one frozen cutoff tuple to a grouped set of samples.
 *
 * @category models
 * @since 1.0.0
 */
export interface SelectionEval {
  readonly testRecall: number
  readonly changeRecall: number
  readonly selectionRate: number
  readonly computeFraction: number
  readonly caughtChanges: number
  readonly failedChanges: number
  readonly failures: number
}

/**
 * Group samples by chronological run key.
 *
 * @category calibration
 * @since 1.0.0
 * @throws {never}
 */
export const groupSamplesByRun = (
  samples: ReadonlyArray<CalibrationSample>
): ReadonlyMap<string, ReadonlyArray<CalibrationSample>> => {
  const map = new Map<string, Array<CalibrationSample>>()
  for (const sample of samples) {
    const list = map.get(sample.runKey)
    if (list === undefined) map.set(sample.runKey, [sample])
    else list.push(sample)
  }
  return map
}

/**
 * Apply one frozen cutoff configuration to grouped samples, enforcing
 * mandatory execution, non-mandatory top-K safety floor and causal duration
 * ranking.
 *
 * @category calibration
 * @since 1.0.0
 * @throws {never}
 */
export const evaluateCutoffs = (
  byRun: ReadonlyMap<string, ReadonlyArray<CalibrationSample>>,
  scoreCutoff: number,
  densityCutoff: number,
  countCutoff: number,
  densityExponent: number
): SelectionEval => evaluateRanked(rankRuns(byRun, densityExponent), scoreCutoff, densityCutoff, countCutoff)

// A cutoff sweep changes the thresholds, never the exponent. Keep the ranked
// rows local to that sweep so every candidate sees exactly the same order.
const rankRuns = (byRun: ReadonlyMap<string, ReadonlyArray<CalibrationSample>>, densityExponent: number) =>
  Array.from(byRun.values(), (entries) =>
    entries.map((entry) => ({
      entry,
      density: riskDensityOf(entry.probability, entry.estimatedDurationMs, densityExponent)
    })).sort((a, b) =>
      b.density - a.density ||
      b.entry.probability - a.entry.probability ||
      compareText(a.entry.target, b.entry.target)
    ))

const evaluateRanked = (
  runs: ReturnType<typeof rankRuns>,
  scoreCutoff: number,
  densityCutoff: number,
  countCutoff: number
): SelectionEval => {
  let total = 0
  let selected = 0
  let totalDuration = 0
  let selectedDuration = 0
  let failures = 0
  let caughtFailures = 0
  let failedChanges = 0
  let caughtChanges = 0

  for (const ranked of runs) {
    let commitHasFailure = false
    let commitCaught = false
    let nonMandatoryRank = 0
    for (let i = 0; i < ranked.length; i++) {
      const { density, entry } = ranked[i]!
      const actDur = Math.max(1, entry.actualDurationMs)
      total += 1
      totalDuration += actDur
      const byScore = scoreCutoff <= 1 && entry.probability >= scoreCutoff
      const byDensity = densityCutoff > 0 && density >= densityCutoff
      const inTopK = !entry.mandatory && nonMandatoryRank < countCutoff
      if (!entry.mandatory) nonMandatoryRank += 1
      const picked = entry.mandatory || byScore || byDensity || inTopK
      if (picked) {
        selected += 1
        selectedDuration += actDur
      }
      if (entry.failed) {
        commitHasFailure = true
        failures += 1
        if (picked) {
          caughtFailures += 1
          commitCaught = true
        }
      }
    }
    if (commitHasFailure) {
      failedChanges += 1
      if (commitCaught) caughtChanges += 1
    }
  }
  return {
    testRecall: failures === 0 ? 1 : caughtFailures / failures,
    changeRecall: failedChanges === 0 ? 1 : caughtChanges / failedChanges,
    selectionRate: total === 0 ? 1 : selected / total,
    computeFraction: totalDuration === 0 ? 1 : selectedDuration / totalDuration,
    caughtChanges,
    failedChanges,
    failures
  }
}

/**
 * Search pre-holdout calibration cutoffs meeting recall targets with minimum
 * simulated compute fraction and a finite-sample conservative margin.
 *
 * @category calibration
 * @since 1.0.0
 * @throws {never}
 */
export const searchCutoffs = (
  byRun: ReadonlyMap<string, ReadonlyArray<CalibrationSample>>,
  samples: ReadonlyArray<CalibrationSample>,
  targetChangeRecall: number,
  targetTestRecall: number,
  densityExponent: number
): { readonly scoreCutoff: number; readonly densityCutoff: number; readonly countCutoff: number } => {
  const ranked = rankRuns(byRun, densityExponent)
  const full = evaluateRanked(ranked, 0, 0, 0)
  if (full.failures === 0) return { scoreCutoff: 0, densityCutoff: 0, countCutoff: 0 }

  const failedItems = samples.filter((entry) => entry.failed)
  const failProbs = failedItems.map((entry) => entry.probability).sort((a, b) => b - a)
  const failDensities = failedItems
    .map((entry) => riskDensityOf(entry.probability, entry.estimatedDurationMs, densityExponent))
    .sort((a, b) => b - a)

  const dynamicCuts = new Set<number>(SCORE_GRID)
  const densityCuts = new Set<number>()
  for (const q of [0.5, 0.75, 0.85, 0.9, 0.95, 0.98, 0.99, 0.995, 0.999, 1.0]) {
    const idx = Math.min(failProbs.length - 1, Math.floor((failProbs.length - 1) * q))
    dynamicCuts.add(Math.max(0, Number((failProbs[idx]! * 0.92).toFixed(6))))
    const d = failDensities[idx]!
    if (d > 0) densityCuts.add(Number((d * 0.92).toFixed(6)))
  }
  const scoreCutoffs = [...dynamicCuts].sort((a, b) => b - a)
  const densityCutoffs = [...densityCuts].sort((a, b) => b - a)

  let best = { scoreCutoff: 0, densityCutoff: 0, countCutoff: 0, stats: full }
  const consider = (scoreCutoff: number, densityCutoff: number, countCutoff: number, stats: SelectionEval): void => {
    if (
      stats.computeFraction < best.stats.computeFraction - 1e-9 ||
      (Math.abs(stats.computeFraction - best.stats.computeFraction) <= 1e-9 &&
        stats.selectionRate < best.stats.selectionRate)
    ) {
      best = { scoreCutoff, densityCutoff, countCutoff, stats }
    }
  }

  const recallBuffer = Math.min(0.025, 0.5 / Math.sqrt(full.failures))
  const bufferedTestRecall = Math.min(1, targetTestRecall + recallBuffer)

  for (const scoreCutoff of scoreCutoffs) {
    for (const countCutoff of COUNT_CUTOFF_GRID) {
      const stats = evaluateRanked(ranked, scoreCutoff, 0, countCutoff)
      if (stats.changeRecall >= targetChangeRecall && stats.testRecall >= bufferedTestRecall) {
        consider(scoreCutoff, 0, countCutoff, stats)
        break
      }
    }
  }
  for (const densityCutoff of densityCutoffs) {
    for (const countCutoff of COUNT_CUTOFF_GRID) {
      const stats = evaluateRanked(ranked, 1.01, densityCutoff, countCutoff)
      if (stats.changeRecall >= targetChangeRecall && stats.testRecall >= bufferedTestRecall) {
        consider(1, densityCutoff, countCutoff, stats)
        break
      }
    }
  }

  const marginFactor = full.failedChanges < 200 ? 0.5 : 0.75
  const finalScore = best.densityCutoff > 0
    ? 1
    : best.scoreCutoff > 0
    ? Number((best.scoreCutoff * marginFactor).toFixed(6))
    : 0
  const finalDensity = best.densityCutoff > 0 ? Number((best.densityCutoff * marginFactor).toFixed(6)) : 0
  return { scoreCutoff: finalScore, densityCutoff: finalDensity, countCutoff: best.countCutoff }
}

/**
 * Freeze weekly (`top-k=0`), Facebook-bar and recall-curve operating cutoffs
 * strictly on the pre-holdout calibration slice.
 *
 * @category calibration
 * @since 1.0.0
 * @throws {never}
 */
export const freezePolicyCutoffs = (calSamples: ReadonlyArray<CalibrationSample>): FrozenPolicyCutoffs => {
  const byRun = groupSamplesByRun(calSamples)
  const failProbs = calSamples.filter((entry) => entry.failed).map((entry) => entry.probability).sort((a, b) => b - a)
  const cutoffs = [...new Set([...SCORE_GRID, ...failProbs.map((p) => Number(p.toFixed(6)))])].sort((a, b) => b - a)

  const ranked = failProbs.length > 0 ? rankRuns(byRun, 0) : []
  let weeklyScoreCutoff = 0
  if (failProbs.length > 0) {
    const weeklyTarget = Math.min(1, paperBars.weeklyTestRecall + Math.min(0.02, 0.4 / Math.sqrt(failProbs.length)))
    for (const cutoff of cutoffs) {
      const stats = evaluateRanked(ranked, cutoff, 0, 0)
      if (stats.testRecall >= weeklyTarget) {
        weeklyScoreCutoff = Number((cutoff * 0.85).toFixed(6))
        break
      }
    }
  }

  let facebookScoreCutoff = 0
  let facebookCountCutoff = 0
  let bestFbSel = 1
  if (failProbs.length > 0) {
    for (const cutoff of cutoffs) {
      for (const topK of COUNT_CUTOFF_GRID) {
        const stats = evaluateRanked(ranked, cutoff, 0, topK)
        if (
          stats.testRecall > paperBars.facebookTestRecall &&
          stats.changeRecall > paperBars.facebookChangeRecall &&
          stats.selectionRate < bestFbSel
        ) {
          bestFbSel = stats.selectionRate
          facebookScoreCutoff = Number((cutoff * 0.85).toFixed(6))
          facebookCountCutoff = topK
          break
        }
      }
    }
  }

  const curveCutoffs: Array<FrozenCurveCutoff> = curveGoals.map((goal) => {
    if (goal.recall >= 1 || failProbs.length === 0) {
      return {
        targetRecall: goal.recall,
        maxComputeGoal: goal.maxComputeFraction,
        scoreCutoff: 0,
        densityCutoff: 0,
        countCutoff: 0,
        densityExponent: 0
      }
    }
    const found = searchCutoffs(byRun, calSamples, goal.recall, goal.recall, 0.4)
    return {
      targetRecall: goal.recall,
      maxComputeGoal: goal.maxComputeFraction,
      scoreCutoff: found.scoreCutoff,
      densityCutoff: found.densityCutoff,
      countCutoff: found.countCutoff,
      densityExponent: 0.4
    }
  })

  return { weeklyScoreCutoff, facebookScoreCutoff, facebookCountCutoff, curveCutoffs }
}
