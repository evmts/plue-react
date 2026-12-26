/**
 * Offline cold-start learning-curve simulation (strictly pre-holdout frozen
 * policies) and multi-repository evidence auditing for Smithers Predictive CI.
 *
 * Strictly separates supported claims from unsupported claims and refuses to
 * certify production skipping without real multi-repository evidence.
 *
 * @throws {never}
 * @since 1.0.0
 */

import { trainPredictiveModel } from "./Calibrate.ts"
import { type CommitBucket, groupChronologically, ingestCompletedBefore, toPendingChange } from "./Chronology.ts"
import type { DatasetProvenance, PredictiveConfig, PredictiveObservation, Stage } from "./Contract.ts"
import { wilsonLower95 } from "./Cutoffs.ts"
import type { ChronologicalReport } from "./Evaluate.ts"
import { HistoryIndex } from "./Features.ts"
import type { TrainOptions } from "./Gbdt.ts"
import { planChange } from "./Policy.ts"
import { coldStartGoals, defaultPredictiveConfig, evidenceRequirements } from "./Rules.ts"

const STAGES: ReadonlyArray<Stage> = ["agent", "local", "draft", "pr", "merge", "release"]

/**
 * Offline cold-start simulation point at one history size checkpoint using a
 * pre-holdout frozen `pr` (99.9%) policy without holdout threshold search.
 *
 * @category models
 * @since 1.0.0
 */
export interface ColdStartPoint {
  readonly historyChanges: number
  readonly minSavingsGoal: number
  readonly simulated: boolean
  readonly changeRecall: number | undefined
  readonly testRecall: number | undefined
  readonly simulatedComputeSavedFraction: number | undefined
  readonly pointEstimateWithinTarget: boolean
}

/**
 * Simulate cold-start learning curve at history checkpoints (0, 100, 1k, 10k,
 * 100k changes) strictly chronologically using frozen pre-holdout `pr` cutoffs
 * and skipped-target observation blinding.
 *
 * @category evaluation
 * @since 1.0.0
 * @throws {never}
 */
export const evaluateColdStartCurve = (
  observations: ReadonlyArray<PredictiveObservation>,
  config: PredictiveConfig = defaultPredictiveConfig,
  trainOptions: Partial<TrainOptions> = {},
  provenance: DatasetProvenance = "real-local-workspace"
): ReadonlyArray<ColdStartPoint> => {
  const buckets = groupChronologically(observations)
  const testCount = Math.min(200, Math.max(20, Math.floor(buckets.length * 0.2)))
  if (buckets.length < 10) {
    return coldStartGoals.map((goal) => ({
      historyChanges: goal.changes,
      minSavingsGoal: goal.minSavings,
      simulated: false,
      changeRecall: undefined,
      testRecall: undefined,
      simulatedComputeSavedFraction: undefined,
      pointEstimateWithinTarget: false
    }))
  }

  return coldStartGoals.map((goal) => {
    if (goal.changes + testCount > buckets.length) {
      return {
        historyChanges: goal.changes,
        minSavingsGoal: goal.minSavings,
        simulated: false,
        changeRecall: undefined,
        testRecall: undefined,
        simulatedComputeSavedFraction: undefined,
        pointEstimateWithinTarget: false
      }
    }
    const testBuckets = buckets.slice(goal.changes, goal.changes + testCount)
    const prefixObs = buckets.slice(0, goal.changes)
      .filter((bucket) => bucket.completedAt < testBuckets[0]!.startedAt)
      .flatMap((b) => b.items)
    const model = trainPredictiveModel(prefixObs, config, trainOptions, provenance)
    const index = HistoryIndex.fromSummary(model.history)
    const pending: Array<CommitBucket> = buckets.slice(0, goal.changes)
      .filter((bucket) => bucket.completedAt >= testBuckets[0]!.startedAt)

    let totalDur = 0
    let selectedDur = 0
    let failures = 0
    let caughtFailures = 0
    let failedChanges = 0
    let caughtChanges = 0

    for (const bucket of testBuckets) {
      ingestCompletedBefore(index, pending, bucket.startedAt)
      const change = toPendingChange(bucket)
      const plan = planChange(change, model, { stage: "pr", mode: "shadow", config, index })
      const selectedSet = new Set(
        plan.decisions.filter((d) => d.shadowDecision === "run").map((d) => d.target)
      )
      let commitFailed = false
      let commitCaught = false
      for (const obs of bucket.items) {
        const dur = Math.max(1, obs.durationMs)
        totalDur += dur
        const ran = selectedSet.has(obs.target)
        if (ran) selectedDur += dur
        if (obs.failed) {
          commitFailed = true
          failures += 1
          if (ran) {
            caughtFailures += 1
            commitCaught = true
          }
        }
      }
      if (commitFailed) {
        failedChanges += 1
        if (commitCaught) caughtChanges += 1
      }
      const observed = bucket.items.filter((obs) => selectedSet.has(obs.target))
      pending.push({ ...bucket, items: observed })
    }

    const changeRecall = failedChanges === 0 ? undefined : caughtChanges / failedChanges
    const testRecall = failures === 0 ? undefined : caughtFailures / failures
    const savings = Math.max(0, 1 - selectedDur / totalDur)
    return {
      historyChanges: goal.changes,
      minSavingsGoal: goal.minSavings,
      simulated: true,
      changeRecall,
      testRecall,
      simulatedComputeSavedFraction: savings,
      pointEstimateWithinTarget: changeRecall !== undefined && changeRecall >= 0.999 && savings >= goal.minSavings
    }
  })
}

/**
 * Multi-repository evidence audit separating supported claims from unsupported
 * claims and blockers.
 *
 * @category models
 * @since 1.0.0
 */
export interface EvidenceAudit {
  readonly productionSkippingAllowed: false
  readonly repositoriesCount: number
  readonly ecosystemsCount: number
  readonly totalChanges: number
  readonly totalObservations: number
  readonly genuineFailingChanges: number
  readonly minShadowDays: number
  readonly shareReposMeetingHalfSavings: number
  readonly zeroCriticalSkips: boolean
  readonly allRealProductionProvenance: boolean
  readonly wilsonChangeRecallLower95: number
  readonly supportedClaims: ReadonlyArray<string>
  readonly unsupportedClaims: ReadonlyArray<string>
  readonly blockers: ReadonlyArray<string>
}

/**
 * Audit a collection of repository chronological reports against every
 * multi-repo scale, shadow-duration, confidence and provenance requirement.
 *
 * @category auditing
 * @since 1.0.0
 * @throws {never}
 */
export const auditEvidence = (reports: ReadonlyArray<ChronologicalReport>): EvidenceAudit => {
  const repositoriesCount = new Set(reports.map((r) => r.repository)).size
  const ecosystemsCount = new Set(reports.map((r) => r.ecosystem)).size
  const totalChanges = reports.reduce((sum, r) => sum + r.totalChanges, 0)
  const totalObservations = reports.reduce((sum, r) => sum + r.totalObservations, 0)
  const genuineFailingChanges = reports.reduce((sum, r) => sum + r.holdoutGenuineFailingChanges, 0)
  const caughtPrChanges = reports.reduce((sum, r) => sum + r.stages.pr.caughtChanges, 0)
  // Offline replay has no independently verified prospective shadow receipts.
  const minShadowDays = 0
  const qualifyingRepos = reports.filter((r) =>
    r.stages.pr.meetsRecallGoal &&
    r.stages.pr.netComputeSavedFraction >= evidenceRequirements.minSavingsPerQualifyingRepo
  ).length
  const shareReposMeetingHalfSavings = reports.length === 0 ? 0 : qualifyingRepos / reports.length
  const zeroCriticalSkips = reports.every((r) => STAGES.every((s) => r.stages[s].criticalSkips === 0))
  const allRealProductionProvenance = reports.length > 0 &&
    reports.every((r) => r.provenance === "real-production-ci")
  const wilsonChangeRecallLower95 = wilsonLower95(caughtPrChanges, genuineFailingChanges)

  const supportedClaims: Array<string> = []
  const unsupportedClaims: Array<string> = []
  const blockers: Array<string> = []

  if (!zeroCriticalSkips) blockers.push("Critical skip detected; mandatory protection invariant violated.")

  if (!allRealProductionProvenance) {
    blockers.push(
      "Evidence set is not exclusively real-production-ci provenance; synthetic, imported or local benchmarks cannot prove production GA claims."
    )
    unsupportedClaims.push("Multi-repo production GA recall and savings claims require real production CI histories.")
  }
  if (repositoriesCount < evidenceRequirements.minRepositories) {
    blockers.push(
      `Only ${repositoriesCount} repositories evaluated (requires >=${evidenceRequirements.minRepositories}).`
    )
  }
  if (ecosystemsCount < evidenceRequirements.minEcosystems) {
    blockers.push(`Only ${ecosystemsCount} ecosystems evaluated (requires >=${evidenceRequirements.minEcosystems}).`)
  }
  if (totalChanges < evidenceRequirements.minChanges) {
    blockers.push(`Only ${totalChanges} total changes evaluated (requires >=${evidenceRequirements.minChanges}).`)
  }
  if (totalObservations < evidenceRequirements.minObservations) {
    blockers.push(
      `Only ${totalObservations} total observations evaluated (requires >=${evidenceRequirements.minObservations}).`
    )
  }
  if (genuineFailingChanges < evidenceRequirements.minGenuineFailingChanges) {
    blockers.push(
      `Only ${genuineFailingChanges} held-out runs with recorded failures evaluated (requires >=${evidenceRequirements.minGenuineFailingChanges}).`
    )
  }
  blockers.push(
    `Offline reports cannot verify the required ${evidenceRequirements.minShadowDays} days of live shadow checks.`
  )
  if (shareReposMeetingHalfSavings < evidenceRequirements.minReposMeetingHalfSavings) {
    blockers.push(
      `Only ${
        (shareReposMeetingHalfSavings * 100).toFixed(1)
      }% of repositories achieved >=50% simulated savings at PR recall (requires >=80.0%).`
    )
  }
  if (wilsonChangeRecallLower95 < 0.999) {
    unsupportedClaims.push(
      `99.9% change recall at 95% confidence unsupported (Wilson lower bound ${
        wilsonChangeRecallLower95.toFixed(4)
      } over ${genuineFailingChanges} failing changes).`
    )
  }

  return {
    productionSkippingAllowed: false,
    repositoriesCount,
    ecosystemsCount,
    totalChanges,
    totalObservations,
    genuineFailingChanges,
    minShadowDays,
    shareReposMeetingHalfSavings,
    zeroCriticalSkips,
    allRealProductionProvenance,
    wilsonChangeRecallLower95,
    supportedClaims,
    unsupportedClaims,
    blockers
  }
}
