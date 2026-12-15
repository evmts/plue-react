/**
 * Plain-text formatters for Smithers Predictive CI offline simulation reports,
 * live prioritization/shadow plans and multi-repository evidence audits.
 *
 * Explicitly labels offline metrics as frozen-policy simulations rather than
 * realized runner billing or production parity claims.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { ColdStartPoint, EvidenceAudit } from "./Audit.ts"
import type { Stage } from "./Contract.ts"
import type { ChronologicalReport, PairedComparison } from "./Evaluate.ts"
import type { ChangePlan } from "./Policy.ts"

const STAGES: ReadonlyArray<Stage> = ["agent", "local", "draft", "pr", "merge", "release"]

const pct = (value: number | undefined): string => value === undefined ? "n/a" : `${(value * 100).toFixed(2)}%`
const mult = (value: number | undefined): string => value === undefined ? "n/a" : `${value.toFixed(2)}x`
const ms = (value: number): string => value < 1000 ? `${value.toFixed(1)}ms` : `${(value / 1000).toFixed(2)}s`

/**
 * Render an offline chronological simulation report as plain terminal text.
 *
 * @category formatting
 * @since 1.0.0
 * @throws {never}
 */
export const renderChronologicalReport = (
  report: ChronologicalReport,
  coldStart?: ReadonlyArray<ColdStartPoint>,
  audit?: EvidenceAudit
): string => {
  const lines: Array<string> = [
    `Smithers Predictive CI (offline frozen-policy simulation) · ${report.repository} (${report.ecosystem}, ${report.provenance})`,
    `Assumptions: ${report.simulationAssumptions}`,
    `History: ${report.historyChanges} runs | Unseen holdout: ${report.holdoutChanges} runs, ${report.holdoutObservations} observations, ${report.holdoutGenuineFailures} recorded failures in ${report.holdoutGenuineFailingChanges} failing runs, ${report.holdoutFlakyObservations} flaky (${
      report.holdoutDays.toFixed(1)
    }d)`,
    `Latency: p50 ${ms(report.latency.p50Ms)} · p95 ${ms(report.latency.p95Ms)} · p99 ${
      ms(report.latency.p99Ms)
    } · train ${ms(report.latency.trainMs)} · report ${ms(report.latency.totalReportMs)}`,
    `Model digest: ${
      report.receipt.modelDigest.slice(0, 16)
    } (seed ${report.receipt.seed}, provenance ${report.receipt.provenance}, feature version ${report.receipt.featureVersion})`,
    "",
    "Weekly, Facebook and curve comparisons are sample estimates only. They cannot certify release readiness.",
    `Simulated weekly bar (frozen pre-holdout cutoff, top-k=0, >=90% recall at <30% selected): ${
      report.weeklyCheck.pointEstimateWithinTarget
        ? "within range on this sample"
        : "outside range or insufficient data"
    } (${pct(report.weeklyCheck.testRecall)} recall at ${pct(report.weeklyCheck.selectionRate)} selected)`,
    `Simulated Facebook bar (frozen pre-holdout cutoffs, >95% test, >99.9% change at <33% selected): ${
      report.facebookParity.pointEstimateWithinTarget
        ? "within range on this sample"
        : "outside range or insufficient data"
    } (test ${pct(report.facebookParity.testRecall)}, change ${pct(report.facebookParity.changeRecall)}, selected ${
      pct(report.facebookParity.selectionRate)
    })`,
    "",
    "Offline stage simulation (frozen pre-holdout policy; independent-worker model — NOT realized billing):",
    "  stage    changeRecall  missed  wilson95  testRecall  simSkip   simComputeRed  simFirstFail  simGreen  $/change  critSkips"
  ]

  for (const stage of STAGES) {
    const entry = report.stages[stage]
    lines.push(
      `  ${stage.padEnd(7)}  ${pct(entry.changeRecall).padStart(12)}  ${
        String(entry.missedFailedChanges).padStart(6)
      }  ${pct(entry.changeRecallWilsonLower95).padStart(8)}  ${pct(entry.testRecall).padStart(10)}  ${
        pct(entry.skippedFraction).padStart(8)
      }  ${pct(entry.netComputeSavedFraction).padStart(13)}  ${mult(entry.firstFailureSpeedup).padStart(12)}  ${
        mult(entry.greenSpeedup).padStart(8)
      }  $${entry.costPerChangeUsd.toFixed(6).padStart(8)}  ${String(entry.criticalSkips).padStart(9)}`
    )
  }

  const pr = report.stages.pr
  lines.push(
    "",
    `Hypothetical PR selection with omissions · all-green savings ${
      pct(pr.allGreenSimulatedSavedFraction)
    } (${pr.allGreenChanges} green runs)`,
    "",
    "Fixed-work failure ranking and newly-red exposure (PR priority order, zero skipping required):",
    `  work-to-first-failure p50 ${pct(pr.workFractionToFirstFailureP50)} · p90 ${
      pct(pr.workFractionToFirstFailureP90)
    }`,
    `  newly-red failures (${pr.newlyRedFailures}): median work ${pct(pr.newlyRedMedianWorkFraction)} · @10% work ${
      pct(pr.newlyRedCaughtAt10PctWork)
    } · @20% work ${pct(pr.newlyRedCaughtAt20PctWork)}`,
    `  fixed-work change recall: @5% ${pct(pr.recallAtWorkBudget.w5.changeRecall)} · @10% ${
      pct(pr.recallAtWorkBudget.w10.changeRecall)
    } · @20% ${pct(pr.recallAtWorkBudget.w20.changeRecall)} · @30% ${pct(pr.recallAtWorkBudget.w30.changeRecall)}`
  )

  lines.push("", "Frozen-policy recall-to-compute curve (mandatory checks enforced, causal duration ranking):")
  for (const point of report.curve) {
    lines.push(
      `  target ${pct(point.targetRecall).padStart(7)} -> achieved test ${
        pct(point.achievedRecall).padStart(7)
      }, change ${pct(point.achievedChangeRecall).padStart(7)}, simCompute ${
        pct(point.achievedComputeFraction).padStart(7)
      } (goal <=${pct(point.maxComputeGoal)}) · selected ${pct(point.achievedSelectionRate).padStart(7)} · ${
        point.pointEstimateWithinTarget ? "within range on this sample" : "outside range or insufficient data"
      }`
    )
  }

  if (coldStart !== undefined && coldStart.length > 0) {
    lines.push("", "Offline cold-start simulation (frozen pre-holdout 99.9% PR policy):")
    for (const point of coldStart) {
      lines.push(
        point.simulated
          ? `  ${String(point.historyChanges).padStart(6)} runs -> simReduced ${
            pct(point.simulatedComputeSavedFraction).padStart(7)
          } (goal >=${pct(point.minSavingsGoal)}) · changeRecall ${pct(point.changeRecall)} · ${
            point.pointEstimateWithinTarget ? "within range on this sample" : "outside range or insufficient data"
          }`
          : `  ${String(point.historyChanges).padStart(6)} runs -> unavailable (insufficient history)`
      )
    }
  }

  if (audit !== undefined) {
    lines.push(
      "",
      `Evidence audit: production skipping BLOCKED (${audit.repositoriesCount} repos, ${audit.ecosystemsCount} ecosystems, ${audit.totalChanges} runs, ${audit.genuineFailingChanges} failing runs, Wilson95 ${
        pct(audit.wilsonChangeRecallLower95)
      })`
    )
    for (const blocker of audit.blockers) lines.push(`  blocker: ${blocker}`)
  }

  return lines.join("\n")
}

/**
 * Render a single pending change's prioritization/shadow plan as plain terminal text.
 *
 * @category formatting
 * @since 1.0.0
 * @throws {never}
 */
export const renderChangePlan = (plan: ChangePlan): string => {
  const lines: Array<string> = [
    `Smithers Predictive CI · ${
      plan.commit.slice(0, 12)
    } · stage ${plan.stage} · mode ${plan.effectiveMode} (requested ${plan.requestedMode})`,
    `Targets: ${plan.selectedTargets.length} run, ${plan.skippedTargets.length} skipped (${plan.shadowWouldSkipTargets.length} shadow counterfactual) · latency ${
      ms(plan.predictionLatencyMs)
    } · model ${plan.modelDigest.slice(0, 16)}`
  ]
  if (plan.fallback && plan.fallbackReason !== undefined) {
    lines.push(`Fallback: ${plan.fallbackReason}`)
  }
  for (const decision of plan.decisions) {
    const unitNote = decision.affectedTestPaths !== undefined && decision.affectedTestPaths.length > 0
      ? ` · tests: ${decision.affectedTestPaths.slice(0, 3).join(", ")}`
      : ""
    lines.push(
      `  #${String(decision.priorityRank).padStart(3)} ${decision.decision.padEnd(4)} ${
        (decision.probability * 100).toFixed(2).padStart(6)
      }%  ${decision.target}  [${decision.reasonCode}] ${decision.summary}${unitNote}`
    )
  }
  return lines.join("\n")
}

const signedPct = (value: number | undefined): string =>
  value === undefined ? "n/a" : `${value >= 0 ? "+" : ""}${(value * 100).toFixed(2)}pp`

/**
 * Render a paired chronological comparison report as plain terminal text.
 *
 * @category formatting
 * @since 1.0.0
 * @throws {never}
 */
export const renderPairedComparison = (comparison: PairedComparison): string => {
  const b = comparison.baseline
  const c = comparison.candidate
  const d = comparison.deltas
  const lines: Array<string> = [
    `Smithers Predictive CI · paired comparison (stage ${comparison.stage})`,
    `Parity check: holdout runs match=${comparison.holdoutChangesMatch} · holdout failures match=${comparison.holdoutFailuresMatch}`,
    "Full priority order without omissions",
    `  work-to-first-failure p50:  ${pct(b.workFractionToFirstFailureP50)} -> ${
      pct(c.workFractionToFirstFailureP50)
    } (${signedPct(d.workFractionToFirstFailureP50)}; lower is better)`,
    `  newly-red median work:      ${pct(b.newlyRedMedianWorkFraction)} -> ${pct(c.newlyRedMedianWorkFraction)} (${
      signedPct(d.newlyRedMedianWorkFraction)
    }; lower is better)`,
    `  change recall @10% work:    ${pct(b.recallAtWorkBudget.w10.changeRecall)} -> ${
      pct(c.recallAtWorkBudget.w10.changeRecall)
    } (${signedPct(d.recallAt10PctWorkChange)})`,
    `  change recall @20% work:    ${pct(b.recallAtWorkBudget.w20.changeRecall)} -> ${
      pct(c.recallAtWorkBudget.w20.changeRecall)
    } (${signedPct(d.recallAt20PctWorkChange)})`,
    "Hypothetical selection with omissions (simulation only)",
    `  first-failure speedup:      ${mult(b.firstFailureSpeedup)} -> ${mult(c.firstFailureSpeedup)}`,
    `  change / test recall:       ${pct(b.changeRecall)} / ${pct(b.testRecall)} -> ${pct(c.changeRecall)} / ${
      pct(c.testRecall)
    }`,
    `  simulated net compute:      ${pct(b.netComputeSavedFraction)} -> ${pct(c.netComputeSavedFraction)} (${
      signedPct(d.netComputeSavedFraction)
    })`,
    `  all-green sim compute:      ${pct(b.allGreenSimulatedSavedFraction)} -> ${
      pct(c.allGreenSimulatedSavedFraction)
    } (${signedPct(d.allGreenSimulatedSavedFraction)})`
  ]
  return lines.join("\n")
}
