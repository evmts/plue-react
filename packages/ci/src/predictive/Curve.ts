/**
 * Frozen-policy recall-to-compute curve, weekly bar and Facebook bar
 * evaluation over unseen chronological holdout estimates.
 *
 * Never sweeps or tunes cutoffs on holdout outcomes: applies only pre-holdout
 * frozen cutoffs while enforcing mandatory execution and causal prior duration
 * ranking.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { FrozenPolicyCutoffs } from "./Contract.ts"
import { type CalibrationSample, evaluateCutoffs, groupSamplesByRun } from "./Cutoffs.ts"
import { paperBars } from "./Rules.ts"

/**
 * Simulated holdout performance at one pre-holdout frozen curve operating point.
 *
 * @category models
 * @since 1.0.0
 */
export interface CurvePoint {
  readonly targetRecall: number
  readonly maxComputeGoal: number
  readonly achievedRecall: number | undefined
  readonly achievedChangeRecall: number | undefined
  readonly achievedComputeFraction: number
  readonly achievedSelectionRate: number
  readonly pointEstimateWithinTarget: boolean
}

/**
 * One holdout estimate separating causal pre-execution `estimatedDurationMs`
 * from post-hoc realized `actualDurationMs`.
 *
 * @category models
 * @since 1.0.0
 */
export interface HoldoutEstimate {
  readonly runKey: string
  readonly commit: string
  readonly target: string
  readonly probability: number
  readonly estimatedDurationMs: number
  readonly actualDurationMs: number
  readonly failed: boolean
  readonly mandatory: boolean
}

/**
 * Evaluate pre-holdout frozen weekly (`top-k=0`), Facebook-bar and
 * recall-to-compute curve cutoffs strictly without tuning on holdout outcomes.
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {never}
 */
export const evaluateFrozenCurveAndBars = (
  estimates: ReadonlyArray<HoldoutEstimate>,
  frozenCutoffs: FrozenPolicyCutoffs
): {
  readonly weekly: {
    readonly pointEstimateWithinTarget: boolean
    readonly testRecall: number | undefined
    readonly selectionRate: number
  }
  readonly facebook: {
    readonly pointEstimateWithinTarget: boolean
    readonly testRecall: number | undefined
    readonly changeRecall: number | undefined
    readonly selectionRate: number
  }
  readonly curve: ReadonlyArray<CurvePoint>
} => {
  const hasFailures = estimates.some((item) => item.failed)
  const samples: ReadonlyArray<CalibrationSample> = estimates.map((item) => ({
    runKey: item.runKey,
    commit: item.commit,
    target: item.target,
    probability: item.probability,
    estimatedDurationMs: item.estimatedDurationMs,
    actualDurationMs: item.actualDurationMs,
    failed: item.failed,
    flaky: false,
    mandatory: item.mandatory
  }))
  const byRun = groupSamplesByRun(samples)

  const weeklyStats = evaluateCutoffs(byRun, frozenCutoffs.weeklyScoreCutoff, 0, 0, 0)
  const weeklyPointEstimateWithinTarget = hasFailures && weeklyStats.testRecall >= paperBars.weeklyTestRecall &&
    weeklyStats.selectionRate < paperBars.weeklyMaxSelectionRate

  const fbStats = evaluateCutoffs(
    byRun,
    frozenCutoffs.facebookScoreCutoff,
    0,
    frozenCutoffs.facebookCountCutoff,
    0
  )
  const facebookPassed = hasFailures && fbStats.testRecall > paperBars.facebookTestRecall &&
    fbStats.changeRecall > paperBars.facebookChangeRecall &&
    fbStats.selectionRate < paperBars.facebookMaxSelectionRate

  const curve: Array<CurvePoint> = frozenCutoffs.curveCutoffs.map((frozen) => {
    const evalScore = frozen.densityCutoff > 0 ? 1.01 : frozen.scoreCutoff
    const stats = evaluateCutoffs(byRun, evalScore, frozen.densityCutoff, frozen.countCutoff, frozen.densityExponent)
    return {
      targetRecall: frozen.targetRecall,
      maxComputeGoal: frozen.maxComputeGoal,
      achievedRecall: hasFailures ? stats.testRecall : undefined,
      achievedChangeRecall: hasFailures ? stats.changeRecall : undefined,
      achievedComputeFraction: stats.computeFraction,
      achievedSelectionRate: stats.selectionRate,
      pointEstimateWithinTarget: hasFailures && stats.testRecall >= frozen.targetRecall &&
        stats.changeRecall >= frozen.targetRecall &&
        stats.computeFraction <= frozen.maxComputeGoal
    }
  })

  return {
    weekly: {
      pointEstimateWithinTarget: weeklyPointEstimateWithinTarget,
      testRecall: hasFailures ? weeklyStats.testRecall : undefined,
      selectionRate: weeklyStats.selectionRate
    },
    facebook: {
      pointEstimateWithinTarget: facebookPassed,
      testRecall: hasFailures ? fbStats.testRecall : undefined,
      changeRecall: hasFailures ? fbStats.changeRecall : undefined,
      selectionRate: fbStats.selectionRate
    },
    curve
  }
}
