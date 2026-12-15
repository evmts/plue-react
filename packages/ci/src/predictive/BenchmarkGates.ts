/**
 * Hard product release gate evaluation, ambitious goal evaluation and
 * preview-only certification enforcement for Smithers Predictive CI benchmarks.
 *
 * Enforces that unmeasured, underpowered, historical-replay and fast-mode
 * metrics never certify release readiness.
 *
 * Pure and portable across Node, Bun, browsers and Cloudflare Workers.
 *
 * @throws {never}
 * @since 1.0.0
 */

import { HardGateId } from "./BenchmarkReportSchema.ts"
import type {
  AmbitiousGoalVerdict,
  CertificationVerdict,
  GateStatus,
  HardGateVerdict,
  LatencySummary,
  UncertaintyInterval
} from "./BenchmarkReportSchema.ts"
import { type BenchmarkMode, type BenchmarkScope, HARD_GATE_THRESHOLDS } from "./BenchmarkSchema.ts"

/**
 * Aggregate evidence inputs supplied to `evaluateHardGates` and
 * `evaluateAmbitiousGoals`.
 *
 * @category models
 * @since 1.0.0
 */
export interface GateEvaluationInput {
  readonly mode: BenchmarkMode
  readonly scope: BenchmarkScope
  readonly repositoriesEvaluated: number
  readonly repositoriesWithAttributedRegressions: number
  readonly maxSingleRepoRegressionShare: number | null
  readonly allChronologyValid: boolean
  readonly allPairingValid: boolean
  readonly allAccountingValid: boolean
  readonly allFreshRealProvenance: boolean
  readonly firstActionableMedianSpeedup: UncertaintyInterval
  readonly firstActionableP95Speedup: UncertaintyInterval
  readonly actualRegressionRecall: UncertaintyInterval
  readonly criticalRegressionRecall: UncertaintyInterval
  readonly criticalSkips: number
  readonly netComputeReduction: UncertaintyInterval
  readonly scoringLatency: LatencySummary
  readonly graphExtractionLatency: LatencySummary
  readonly greenMedianSpeedup: UncertaintyInterval
}

const formatNum = (value: number | null, digits = 3): string => value === null ? "unmeasured" : value.toFixed(digits)

const evalGreaterOrEqualGate = (params: {
  readonly id: HardGateId
  readonly label: string
  readonly threshold: number
  readonly minSamples: number
  readonly interval: UncertaintyInterval
  readonly certifiable: boolean
  readonly requireLower95: boolean
  readonly unit: string
}): HardGateVerdict => {
  const { certifiable, id, interval, label, minSamples, requireLower95, threshold, unit } = params
  const observed = interval.point
  const n = interval.sampleSize
  const gap = observed === null ? null : threshold - observed
  const meetsPoint = observed !== null && observed >= threshold

  if (n === 0 || observed === null) {
    return {
      id,
      label,
      status: n > 0 && n < minSamples ? "underpowered" : "unmeasured",
      certifiable,
      comparator: ">=",
      threshold,
      observed,
      uncertainty: interval,
      sampleSize: n,
      minRequiredSamples: minSamples,
      gap,
      meetsSamplePointEstimate: false,
      reason: n > 0 && n < minSamples
        ? `Underpowered: only ${n} samples (requires >=${minSamples}).`
        : "Unmeasured: zero qualifying samples."
    }
  }

  if (!meetsPoint) {
    return {
      id,
      label,
      status: "fail",
      certifiable,
      comparator: ">=",
      threshold,
      observed,
      uncertainty: interval,
      sampleSize: n,
      minRequiredSamples: minSamples,
      gap,
      meetsSamplePointEstimate: false,
      reason: `Observed ${formatNum(observed)}${unit} < required ${threshold}${unit} (gap ${
        formatNum(gap)
      }${unit}, n=${n}).`
    }
  }

  if (n < minSamples) {
    return {
      id,
      label,
      status: "underpowered",
      certifiable,
      comparator: ">=",
      threshold,
      observed,
      uncertainty: interval,
      sampleSize: n,
      minRequiredSamples: minSamples,
      gap: 0,
      meetsSamplePointEstimate: true,
      reason: `Underpowered: observed ${formatNum(observed)}${unit} over n=${n} (requires >=${minSamples} samples).`
    }
  }

  if (requireLower95 && (interval.lower95 === null || interval.lower95 < threshold)) {
    return {
      id,
      label,
      status: "underpowered",
      certifiable,
      comparator: ">=",
      threshold,
      observed,
      uncertainty: interval,
      sampleSize: n,
      minRequiredSamples: minSamples,
      gap: interval.lower95 === null ? null : threshold - interval.lower95,
      meetsSamplePointEstimate: true,
      reason: `Underpowered 95% CI: point ${formatNum(observed)}${unit}, lower95 ${
        formatNum(interval.lower95)
      }${unit} < ${threshold}${unit} (n=${n}).`
    }
  }

  if (!certifiable) {
    return {
      id,
      label,
      status: "not-certifying-mode",
      certifiable: false,
      comparator: ">=",
      threshold,
      observed,
      uncertainty: interval,
      sampleSize: n,
      minRequiredSamples: minSamples,
      gap: 0,
      meetsSamplePointEstimate: true,
      reason: `Point estimate ${
        formatNum(observed)
      }${unit} meets bar, but historical replay / fast mode cannot certify release.`
    }
  }

  return {
    id,
    label,
    status: "pass",
    certifiable: true,
    comparator: ">=",
    threshold,
    observed,
    uncertainty: interval,
    sampleSize: n,
    minRequiredSamples: minSamples,
    gap: 0,
    meetsSamplePointEstimate: true,
    reason: `Passed: ${formatNum(observed)}${unit} (95% CI [${formatNum(interval.lower95)}, ${
      formatNum(interval.upper95)
    }], n=${n}).`
  }
}

const evalLessThanLatencyGate = (params: {
  readonly id: HardGateId
  readonly label: string
  readonly thresholdMs: number
  readonly summary: LatencySummary
  readonly certifiable: boolean
}): HardGateVerdict => {
  const { certifiable, id, label, summary, thresholdMs } = params
  const n = summary.sampleSize
  const p95 = summary.p95Ms
  const minSamples = HARD_GATE_THRESHOLDS.minPercentileP95Samples
  const interval: UncertaintyInterval = {
    point: p95,
    lower95: null,
    upper95: null,
    method: "empirical-nearest-rank",
    sampleSize: n
  }
  const gap = p95 === null ? null : p95 - thresholdMs

  if (n === 0) {
    return {
      id,
      label,
      status: "unmeasured",
      certifiable,
      comparator: "<",
      threshold: thresholdMs,
      observed: null,
      uncertainty: interval,
      sampleSize: 0,
      minRequiredSamples: minSamples,
      gap: null,
      meetsSamplePointEstimate: false,
      reason: "Unmeasured: zero latency samples recorded."
    }
  }

  if (p95 === null || n < minSamples) {
    return {
      id,
      label,
      status: "underpowered",
      certifiable,
      comparator: "<",
      threshold: thresholdMs,
      observed: p95,
      uncertainty: interval,
      sampleSize: n,
      minRequiredSamples: minSamples,
      gap,
      meetsSamplePointEstimate: false,
      reason: `Underpowered p95: only ${n} latency samples (requires >=${minSamples}).`
    }
  }

  if (p95 >= thresholdMs) {
    return {
      id,
      label,
      status: "fail",
      certifiable,
      comparator: "<",
      threshold: thresholdMs,
      observed: p95,
      uncertainty: interval,
      sampleSize: n,
      minRequiredSamples: minSamples,
      gap,
      meetsSamplePointEstimate: false,
      reason: `Observed p95 ${p95.toFixed(2)}ms >= ${thresholdMs}ms limit (excess +${gap!.toFixed(2)}ms, n=${n}).`
    }
  }

  if (!certifiable) {
    return {
      id,
      label,
      status: "not-certifying-mode",
      certifiable: false,
      comparator: "<",
      threshold: thresholdMs,
      observed: p95,
      uncertainty: interval,
      sampleSize: n,
      minRequiredSamples: minSamples,
      gap: 0,
      meetsSamplePointEstimate: true,
      reason: `Observed p95 ${
        p95.toFixed(2)
      }ms < ${thresholdMs}ms (n=${n}), but non-certifying mode cannot certify release.`
    }
  }

  return {
    id,
    label,
    status: "pass",
    certifiable: true,
    comparator: "<",
    threshold: thresholdMs,
    observed: p95,
    uncertainty: interval,
    sampleSize: n,
    minRequiredSamples: minSamples,
    gap: 0,
    meetsSamplePointEstimate: true,
    reason: `Passed: p95 ${p95.toFixed(2)}ms < ${thresholdMs}ms (n=${n}).`
  }
}

/**
 * Evaluate all eight binding hard product gates for Smithers Predictive CI.
 *
 * @category gates
 * @since 1.0.0
 * @throws {never}
 */
export const evaluateHardGates = (input: GateEvaluationInput): ReadonlyArray<HardGateVerdict> => {
  const certifiable = input.mode === "fresh-paired" && input.scope === "full" && input.allFreshRealProvenance

  const gMedian = evalGreaterOrEqualGate({
    id: "first_actionable_regression_median_speedup",
    label: "Median elapsed speedup to first actionable regression feedback (>=10x)",
    threshold: HARD_GATE_THRESHOLDS.firstActionableMedianSpeedup,
    minSamples: HARD_GATE_THRESHOLDS.minSpeedupSamples,
    interval: input.firstActionableMedianSpeedup,
    certifiable,
    requireLower95: true,
    unit: "x"
  })

  const gP95 = evalGreaterOrEqualGate({
    id: "first_actionable_regression_p95_speedup",
    label: "P95 elapsed speedup to first actionable regression feedback (>=5x)",
    threshold: HARD_GATE_THRESHOLDS.firstActionableP95Speedup,
    minSamples: HARD_GATE_THRESHOLDS.minSpeedupSamples,
    interval: input.firstActionableP95Speedup,
    certifiable,
    requireLower95: true,
    unit: "x"
  })

  const gRecall = evalGreaterOrEqualGate({
    id: "actual_regression_recall",
    label: "Actual regression recall (>=99.9% with 95% Wilson lower bound)",
    threshold: HARD_GATE_THRESHOLDS.actualRegressionRecall,
    minSamples: 1,
    interval: input.actualRegressionRecall,
    certifiable,
    requireLower95: true,
    unit: ""
  })

  const critN = input.criticalRegressionRecall.sampleSize
  const critPoint = input.criticalRegressionRecall.point
  let critStatus: GateStatus
  let critReason: string
  let critMeets = false
  if (critN === 0 || critPoint === null) {
    critStatus = "unmeasured"
    critReason = "Unmeasured: zero verified critical regressions evaluated."
  } else if (input.criticalSkips > 0 || critPoint < HARD_GATE_THRESHOLDS.criticalRegressionRecall) {
    critStatus = "fail"
    critReason = `Failed: critical recall ${
      (critPoint * 100).toFixed(2)
    }% with ${input.criticalSkips} critical skips (n=${critN}); requires 100% with 0 skips.`
  } else if (!certifiable) {
    critStatus = "not-certifying-mode"
    critMeets = true
    critReason =
      `Observed 100% critical recall (n=${critN}, 0 skips), but historical replay / fast mode cannot certify release.`
  } else {
    critStatus = "pass"
    critMeets = true
    critReason = `Passed: 100% critical regression recall (n=${critN}, 0 critical skips, Wilson95 lower ${
      formatNum(input.criticalRegressionRecall.lower95, 4)
    }).`
  }

  const gCritical: HardGateVerdict = {
    id: "critical_regression_recall",
    label: "Critical regression recall (100%, zero critical skips)",
    status: critStatus,
    certifiable,
    comparator: "===",
    threshold: HARD_GATE_THRESHOLDS.criticalRegressionRecall,
    observed: critPoint,
    uncertainty: input.criticalRegressionRecall,
    sampleSize: critN,
    minRequiredSamples: HARD_GATE_THRESHOLDS.minCriticalRegressionSamples,
    gap: critPoint === null ? null : Math.max(0, 1 - critPoint),
    meetsSamplePointEstimate: critMeets,
    reason: critReason
  }

  const gCompute = evalGreaterOrEqualGate({
    id: "net_compute_reduction",
    label: "Net compute reduction including overhead (>=70%)",
    threshold: HARD_GATE_THRESHOLDS.netComputeReduction,
    minSamples: HARD_GATE_THRESHOLDS.minComputeSamples,
    interval: input.netComputeReduction,
    certifiable,
    requireLower95: true,
    unit: ""
  })

  const gScoring = evalLessThanLatencyGate({
    id: "scoring_latency_p95_ms",
    label: "Scoring latency p95 (<100 ms)",
    thresholdMs: HARD_GATE_THRESHOLDS.scoringLatencyP95Ms,
    summary: input.scoringLatency,
    certifiable
  })

  const gExtraction = evalLessThanLatencyGate({
    id: "graph_extraction_latency_p95_ms",
    label: "Graph extraction latency p95 (<1000 ms)",
    thresholdMs: HARD_GATE_THRESHOLDS.graphExtractionLatencyP95Ms,
    summary: input.graphExtractionLatency,
    certifiable
  })

  const independenceProblems: Array<string> = []
  if (input.mode !== "fresh-paired") {
    independenceProblems.push(`Mode "${input.mode}" cannot certify release (requires "fresh-paired").`)
  }
  if (input.scope !== "full") {
    independenceProblems.push(`Scope "${input.scope}" cannot certify release (requires "full").`)
  }
  if (!input.allFreshRealProvenance) {
    independenceProblems.push("Not all repositories have fresh-verified-real provenance.")
  }
  if (input.repositoriesEvaluated < HARD_GATE_THRESHOLDS.minIndependentRepos) {
    independenceProblems.push(
      `Evaluated ${input.repositoriesEvaluated} repositories (requires >=${HARD_GATE_THRESHOLDS.minIndependentRepos}).`
    )
  }
  if (input.repositoriesWithAttributedRegressions < 2) {
    independenceProblems.push(
      `Attributed regressions observed in ${input.repositoriesWithAttributedRegressions} repositories (requires >=2 independent repos).`
    )
  }
  if (
    input.maxSingleRepoRegressionShare !== null &&
    input.maxSingleRepoRegressionShare > HARD_GATE_THRESHOLDS.maxSingleRepoShare
  ) {
    independenceProblems.push(
      `Single repository accounts for ${
        (input.maxSingleRepoRegressionShare * 100).toFixed(1)
      }% of regressions (limit <=${(HARD_GATE_THRESHOLDS.maxSingleRepoShare * 100).toFixed(0)}%).`
    )
  }
  if (!input.allChronologyValid) independenceProblems.push("Chronological isolation audit failed.")
  if (!input.allPairingValid) independenceProblems.push("Paired resource/cache equivalence audit failed.")
  if (!input.allAccountingValid) independenceProblems.push("Exclusion accounting invariant failed.")

  const multiRepoStatus: GateStatus = independenceProblems.length === 0
    ? "pass"
    : !certifiable
    ? "not-certifying-mode"
    : input.repositoriesEvaluated < HARD_GATE_THRESHOLDS.minIndependentRepos ||
        input.repositoriesWithAttributedRegressions < 2
    ? "underpowered"
    : "fail"

  const gMultiRepo: HardGateVerdict = {
    id: "multi_repo_independent_evidence",
    label: "Multi-repository fresh independent full-corpus evidence",
    status: multiRepoStatus,
    certifiable,
    comparator: ">=",
    threshold: HARD_GATE_THRESHOLDS.minIndependentRepos,
    observed: input.repositoriesEvaluated,
    uncertainty: null,
    sampleSize: input.repositoriesEvaluated,
    minRequiredSamples: HARD_GATE_THRESHOLDS.minIndependentRepos,
    gap: Math.max(0, HARD_GATE_THRESHOLDS.minIndependentRepos - input.repositoriesEvaluated),
    meetsSamplePointEstimate: independenceProblems.length === 0,
    reason: independenceProblems.length === 0
      ? `Passed: ${input.repositoriesEvaluated} independent repositories verified on full fresh paired runs.`
      : independenceProblems.join(" ")
  }

  return [gMedian, gP95, gRecall, gCritical, gCompute, gScoring, gExtraction, gMultiRepo]
}

/**
 * Evaluate the additional ambitious goal (5x faster median green verification).
 *
 * @category gates
 * @since 1.0.0
 * @throws {never}
 */
export const evaluateAmbitiousGoals = (input: GateEvaluationInput): ReadonlyArray<AmbitiousGoalVerdict> => {
  const certifiable = input.mode === "fresh-paired" && input.scope === "full" && input.allFreshRealProvenance
  const green = input.greenMedianSpeedup
  const threshold = HARD_GATE_THRESHOLDS.ambitiousGreenMedianSpeedup
  const minSamples = HARD_GATE_THRESHOLDS.minGreenSamples
  const n = green.sampleSize
  const observed = green.point
  const gap = observed === null ? null : Math.max(0, threshold - observed)

  let status: GateStatus
  let reason: string
  if (n === 0 || observed === null) {
    status = "unmeasured"
    reason = "Unmeasured: zero verified green changes evaluated."
  } else if (observed < threshold) {
    status = "fail"
    reason = `Observed ${observed.toFixed(2)}x < ambitious goal ${threshold}x (gap ${
      (threshold - observed).toFixed(2)
    }x, n=${n}).`
  } else if (n < minSamples || (green.lower95 !== null && green.lower95 < threshold)) {
    status = "underpowered"
    reason = `Underpowered: point ${observed.toFixed(2)}x (lower95 ${
      formatNum(green.lower95, 2)
    }x, n=${n}, requires >=${minSamples}).`
  } else if (!certifiable) {
    status = "not-certifying-mode"
    reason = `Observed ${observed.toFixed(2)}x >= ${threshold}x, but non-certifying mode cannot certify.`
  } else {
    status = "pass"
    reason = `Passed ambitious goal: ${observed.toFixed(2)}x >= ${threshold}x (95% CI [${
      formatNum(green.lower95, 2)
    }, ${formatNum(green.upper95, 2)}], n=${n}).`
  }

  return [{
    id: "median_green_verification_speedup",
    label: "Ambitious goal: median green verification speedup (>=5x)",
    status,
    threshold,
    observed,
    uncertainty: green,
    sampleSize: n,
    minRequiredSamples: minSamples,
    gap,
    reason
  }]
}

/**
 * Derive the release certification verdict from all hard product gates.
 * A complete passing score is a review candidate. Only the live policy can authorize skipping checks.
 *
 * @category gates
 * @since 1.0.0
 * @throws {never}
 */
export const buildCertificationVerdict = (
  mode: BenchmarkMode,
  scope: BenchmarkScope,
  hardGates: ReadonlyArray<HardGateVerdict>,
  externalConstraints: ReadonlyArray<string> = []
): CertificationVerdict => {
  const passedHardGates = hardGates.filter((gate) => gate.status === "pass").length
  const totalHardGates = HardGateId.literals.length
  const blockers: Array<string> = []

  if (mode !== "fresh-paired") {
    blockers.push(`Mode "${mode}" is an optimization signal only and cannot certify the product.`)
  }
  if (scope !== "full") {
    blockers.push(`Scope "${scope}" is a fast subset only and cannot certify the product.`)
  }
  for (const gate of hardGates) {
    if (gate.status !== "pass") blockers.push(`[${gate.id}] (${gate.status}): ${gate.reason}`)
  }
  for (const constraint of externalConstraints) blockers.push(`[external-constraint]: ${constraint}`)

  const complete = hardGates.length === totalHardGates &&
    HardGateId.literals.every((id) => hardGates.some((gate) => gate.id === id && gate.certifiable))
  if (!complete) blockers.push("All eight distinct gates require certifying evidence.")
  blockers.push("Benchmark results cannot authorize a release or change live checks.")
  return {
    eligible: false,
    status: "preview-only",
    liveRequiredChecksMandatory: true,
    claimTier: "preview-only",
    passedHardGates,
    totalHardGates,
    blockers
  }
}
