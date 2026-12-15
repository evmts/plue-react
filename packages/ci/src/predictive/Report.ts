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
import type { ChronologicalReport } from "./Evaluate.ts"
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
    lines.push(
      `  #${String(decision.priorityRank).padStart(3)} ${decision.decision.padEnd(4)} ${
        (decision.probability * 100).toFixed(2).padStart(6)
      }%  ${decision.target}  [${decision.reasonCode}] ${decision.summary}`
    )
  }
  return lines.join("\n")
}
