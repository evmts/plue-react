/**
 * Comparable diffing and human-readable Markdown/terminal renderers for
 * versioned `PredictiveBenchmarkReport` machine artifacts.
 *
 * Pure and portable across Node, Bun, browsers and Cloudflare Workers.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { GateStatus, HardGateId, PredictiveBenchmarkReport, UncertaintyInterval } from "./BenchmarkReportSchema.ts"

/**
 * Per-gate comparison delta between a baseline and candidate benchmark report.
 *
 * @category models
 * @since 1.0.0
 */
export interface GateComparisonDelta {
  readonly id: HardGateId
  readonly baselineStatus: GateStatus
  readonly candidateStatus: GateStatus
  readonly baselineObserved: number | null
  readonly candidateObserved: number | null
  readonly delta: number | null
  readonly direction: "improved" | "regressed" | "unchanged" | "incomparable"
}

/**
 * Per-repository comparison delta across two versioned benchmark reports.
 *
 * @category models
 * @since 1.0.0
 */
export interface RepoComparisonDelta {
  readonly repo: string
  readonly baselineFirstActionableMedianSpeedup: number | null
  readonly candidateFirstActionableMedianSpeedup: number | null
  readonly baselineActualRecall: number | null
  readonly candidateActualRecall: number | null
  readonly baselineNetComputeReduction: number | null
  readonly candidateNetComputeReduction: number | null
  readonly baselineScoringP95Ms: number | null
  readonly candidateScoringP95Ms: number | null
  readonly baselineExtractionP95Ms: number | null
  readonly candidateExtractionP95Ms: number | null
  readonly baselineNewlyRedWins: number
  readonly candidateNewlyRedWins: number
  readonly baselineNewlyRedLosses: number
  readonly candidateNewlyRedLosses: number
}

/**
 * Structured comparable diff between two versioned `PredictiveBenchmarkReport`
 * runs.
 *
 * @category models
 * @since 1.0.0
 */
export interface BenchmarkComparisonReport {
  readonly schemaVersion: PredictiveBenchmarkReport["schemaVersion"]
  readonly comparable: boolean
  readonly comparabilityNotes: ReadonlyArray<string>
  readonly baselineDigest: string
  readonly candidateDigest: string
  readonly baselineCommit: string
  readonly candidateCommit: string
  readonly gates: ReadonlyArray<GateComparisonDelta>
  readonly repos: ReadonlyArray<RepoComparisonDelta>
  readonly improvedGates: number
  readonly regressedGates: number
}

const compareDirection = (
  comparator: ">=" | "<" | "===",
  base: number | null,
  cand: number | null
): "improved" | "regressed" | "unchanged" | "incomparable" => {
  if (base === null || cand === null) return "incomparable"
  const diff = cand - base
  if (Math.abs(diff) < 1e-9) return "unchanged"
  if (comparator === "<") return diff < 0 ? "improved" : "regressed"
  return diff > 0 ? "improved" : "regressed"
}

/**
 * Compare two versioned `PredictiveBenchmarkReport` artifacts across every
 * hard product gate and overlapping repository.
 *
 * @category reporting
 * @since 1.0.0
 * @throws {never}
 */
export const compareBenchmarkReports = (
  baseline: PredictiveBenchmarkReport,
  candidate: PredictiveBenchmarkReport
): BenchmarkComparisonReport => {
  const notes: Array<string> = []
  if (baseline.mode !== candidate.mode) notes.push(`Mode differs: ${baseline.mode} vs ${candidate.mode}.`)
  if (baseline.scope !== candidate.scope) notes.push(`Scope differs: ${baseline.scope} vs ${candidate.scope}.`)
  if (baseline.corpusDigest !== candidate.corpusDigest) {
    notes.push(
      `Corpus digest differs: ${baseline.corpusDigest.slice(0, 12)} vs ${candidate.corpusDigest.slice(0, 12)}.`
    )
  }
  if (baseline.stage !== candidate.stage) notes.push(`Stage differs: ${baseline.stage} vs ${candidate.stage}.`)

  if (baseline.workers !== candidate.workers) notes.push("Different worker counts.")
  if (baseline.configDigest !== candidate.configDigest) notes.push("Different predictor configurations.")
  if (baseline.seed !== candidate.seed) notes.push("Different random seeds.")
  if (baseline.holdoutFraction !== candidate.holdoutFraction) notes.push("Different holdout fractions.")
  if (JSON.stringify(baseline.resourceProfile) !== JSON.stringify(candidate.resourceProfile)) {
    notes.push("Different resource profiles.")
  }
  const candGateMap = new Map(candidate.hardGates.map((g) => [g.id, g]))
  const gates: Array<GateComparisonDelta> = []
  let improvedGates = 0
  let regressedGates = 0

  for (const baseGate of baseline.hardGates) {
    const candGate = candGateMap.get(baseGate.id)
    const candObserved = candGate?.observed ?? null
    const candStatus = candGate?.status ?? "unmeasured"
    const delta = baseGate.observed !== null && candObserved !== null ? candObserved - baseGate.observed : null
    const direction = compareDirection(baseGate.comparator, baseGate.observed, candObserved)
    if (direction === "improved") improvedGates += 1
    else if (direction === "regressed") regressedGates += 1
    gates.push({
      id: baseGate.id,
      baselineStatus: baseGate.status,
      candidateStatus: candStatus,
      baselineObserved: baseGate.observed,
      candidateObserved: candObserved,
      delta,
      direction
    })
  }

  const candRepoMap = new Map(candidate.repos.map((r) => [r.repo, r]))
  const repos: Array<RepoComparisonDelta> = []
  for (const baseRepo of baseline.repos) {
    const candRepo = candRepoMap.get(baseRepo.repo)
    if (candRepo === undefined) continue
    repos.push({
      repo: baseRepo.repo,
      baselineFirstActionableMedianSpeedup: baseRepo.feedbackTiming.firstActionableMedianSpeedup.point,
      candidateFirstActionableMedianSpeedup: candRepo.feedbackTiming.firstActionableMedianSpeedup.point,
      baselineActualRecall: baseRepo.recall.actualRegressionChangeRecall.point,
      candidateActualRecall: candRepo.recall.actualRegressionChangeRecall.point,
      baselineNetComputeReduction: baseRepo.compute.netComputeReduction.point,
      candidateNetComputeReduction: candRepo.compute.netComputeReduction.point,
      baselineScoringP95Ms: baseRepo.latency.scoring.p95Ms,
      candidateScoringP95Ms: candRepo.latency.scoring.p95Ms,
      baselineExtractionP95Ms: baseRepo.latency.graphExtraction.p95Ms,
      candidateExtractionP95Ms: candRepo.latency.graphExtraction.p95Ms,
      baselineNewlyRedWins: baseRepo.rankingDiagnostics.newlyRedWins,
      candidateNewlyRedWins: candRepo.rankingDiagnostics.newlyRedWins,
      baselineNewlyRedLosses: baseRepo.rankingDiagnostics.newlyRedLosses,
      candidateNewlyRedLosses: candRepo.rankingDiagnostics.newlyRedLosses
    })
  }

  return {
    schemaVersion: baseline.schemaVersion,
    comparable: notes.length === 0,
    comparabilityNotes: notes,
    baselineDigest: baseline.reportDigest,
    candidateDigest: candidate.reportDigest,
    baselineCommit: baseline.smithersCommit,
    candidateCommit: candidate.smithersCommit,
    gates,
    repos,
    improvedGates,
    regressedGates
  }
}

const fmtInterval = (interval: UncertaintyInterval | null, kind: "pct" | "mult" | "ms" | "num"): string => {
  if (interval === null) return "unmeasured"
  if (interval.point === null) return `unmeasured (n=${interval.sampleSize})`
  const fmt = (v: number): string =>
    kind === "pct"
      ? `${(v * 100).toFixed(2)}%`
      : kind === "mult"
      ? `${v.toFixed(2)}x`
      : `${v.toFixed(2)}ms`
  const ci = interval.lower95 !== null && interval.upper95 !== null
    ? ` [${fmt(interval.lower95)}, ${fmt(interval.upper95)}]`
    : ""
  return `${fmt(interval.point)}${ci} (n=${interval.sampleSize})`
}

const gateKindOf = (id: HardGateId): "pct" | "mult" | "ms" | "num" => {
  if (id === "actual_regression_recall" || id === "critical_regression_recall" || id === "net_compute_reduction") {
    return "pct"
  }
  if (id === "first_actionable_regression_median_speedup" || id === "first_actionable_regression_p95_speedup") {
    return "mult"
  }
  if (id === "scoring_latency_p95_ms" || id === "graph_extraction_latency_p95_ms") return "ms"
  return "num"
}

/**
 * Render a `PredictiveBenchmarkReport` as concise Markdown with explicit
 * gate statuses, sample sizes, uncertainty intervals, per-repo tables,
 * exclusions and external constraints.
 *
 * @category reporting
 * @since 1.0.0
 * @throws {never}
 */
export const renderBenchmarkReport = (report: PredictiveBenchmarkReport): string => {
  const lines: Array<string> = [
    `# Smithers Predictive CI Benchmark Report (${report.schemaVersion})`,
    "",
    report.mode === "historical-replay"
      ? "> Historical simulation only. A passing job followed by a failure, even across unrelated pull requests, is a proxy for a regression. The control follows observed job start order with ties broken by name. Both schedules use independent simulated workers. Workflow dependencies, queuing and graph extraction are unmeasured. No production speedup or actual regression recall has been established."
      : report.repos.some((repo) => repo.provenance === "package-build")
      ? "> Cold package builds only. Identical schedules measure timing noise. The package experiment earns no speedup or compute credit. Both arms run all listed scripts. Results include installation time and exclude incomplete pairs. These scripts cannot establish workflow parity, true regression recall or production savings."
      : "> Imported paired records. Attribution and independence require external verification.",
    "",
    `- **Mode / Scope / Stage**: \`${report.mode}\` / \`${report.scope}\` / \`${report.stage}\``,
    `- **Certification**: \`${report.certification.status}\` (eligible=${report.certification.eligible}, liveRequiredChecksMandatory=${report.certification.liveRequiredChecksMandatory}, claimTier=\`${report.certification.claimTier}\`)`,
    `- **Smithers Commit**: \`${report.smithersCommit}\` | **Feature Version**: \`${report.predictorFeatureVersion}\``,
    `- **Digests**: corpus \`${report.corpusDigest.slice(0, 16)}\` | report \`${
      report.reportDigest.slice(0, 16)
    }\` | seed \`${report.seed}\` | workers ${report.workers}`,
    `- **Totals**: ${report.aggregate.repositoriesEvaluated} repos, ${report.aggregate.totalRawRuns} raw runs (${report.aggregate.totalIncludedRuns} included, ${report.aggregate.totalExcludedRuns} excluded), ${report.aggregate.totalEvaluatedHoldoutRuns} evaluated runs, ${report.aggregate.totalAttributedRegressionChanges} regression signals, ${report.aggregate.totalCriticalRegressionChanges} critical, ${report.aggregate.totalGreenChanges} green`,
    "",
    `Change recall ${fmtInterval(report.aggregate.pooledRecall.actualRegressionChangeRecall, "pct")} · Target recall ${
      fmtInterval(report.aggregate.pooledRecall.actualRegressionTargetRecall, "pct")
    }. The weaker lower confidence bound governs the recall gate.`,
    "",
    ...report.aggregate.allChecks.flatMap((row, i) => [
      ...(i === 0 ?
        [
          "## Reordering only · every check runs",
          "",
          `Observed GitHub time to a newly failing job, including queues, was ${
            report.aggregate.observedFeedback.p50Ms ?? "unavailable"
          } ms at the median across ${report.aggregate.observedFeedback.sampleSize} changes. The paired simulations below use identical worker counts for both arms.`,
          "",
          `Perfect ordering with zero overhead would take ${
            report.aggregate.bestPossibleFeedback.p50Ms ?? "—"
          } ms at the median and ${
            report.aggregate.bestPossibleFeedback.p95Ms ?? "—"
          } ms at p95 (n=${report.aggregate.bestPossibleFeedback.sampleSize}). This lower bound starts the shortest newly failing job immediately and holds job durations fixed. Divide the control time by this bound to get the maximum speedup from ordering alone.`,
          "",
          "| Workers | Control median (ms) | Priority median (ms) | Median speedup | p95 speedup |",
          "| --- | --- | --- | --- | --- |"
        ] :
        []),
      `| ${row.workers} | ${row.control.p50Ms ?? "—"} | ${row.prioritized.p50Ms ?? "—"} | ${
        fmtInterval(row.medianSpeedup, "mult")
      } | ${fmtInterval(row.p95Speedup, "mult")} |`
    ]),
    "",
    report.mode === "historical-replay"
      ? "## Hypothetical skipping and reordering · Hard Product Gates"
      : "## Hard Product Gates",
    "",
    "| Gate | Status | Observed (95% CI) | Threshold | Gap | Detail |",
    "| --- | --- | --- | --- | --- | --- |"
  ]

  for (const gate of report.hardGates) {
    const kind = gateKindOf(gate.id)
    const obs = gate.uncertainty !== null
      ? fmtInterval(gate.uncertainty, kind)
      : gate.observed === null
      ? `unmeasured (n=${gate.sampleSize})`
      : `${gate.observed} (n=${gate.sampleSize})`
    const thresh = kind === "pct"
      ? `${gate.comparator}${(gate.threshold * 100).toFixed(1)}%`
      : kind === "mult"
      ? `${gate.comparator}${gate.threshold}x`
      : kind === "ms"
      ? `${gate.comparator}${gate.threshold}ms`
      : `${gate.comparator}${gate.threshold}`
    const gap = gate.gap === null
      ? "n/a"
      : kind === "pct"
      ? `${(gate.gap * 100).toFixed(2)}pp`
      : kind === "mult"
      ? `${gate.gap.toFixed(2)}x`
      : kind === "ms"
      ? `${gate.gap.toFixed(2)}ms`
      : String(gate.gap)
    lines.push(`| \`${gate.id}\` | \`${gate.status}\` | ${obs} | ${thresh} | ${gap} | ${gate.reason} |`)
  }

  lines.push("", "## Ambitious Goals", "")
  for (const goal of report.ambitiousGoals) {
    lines.push(`- \`${goal.id}\`: \`${goal.status}\` — ${fmtInterval(goal.uncertainty, "mult")} — ${goal.reason}`)
  }

  lines.push(
    "",
    "## Per-Repository Breakdown",
    "",
    "| Repo | Runs (eval/raw/excl) | Regressions (attr/crit) | Recall | 1st-Fail Med Speedup | Net Compute | Scoring p95 | Extract p95 | Newly-Red W/L/T |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"
  )
  for (const repo of report.repos) {
    const sc = repo.sampleCounts
    const scoring = repo.latency.scoring.p95Ms === null
      ? `n/a (n=${repo.latency.scoring.sampleSize})`
      : `${repo.latency.scoring.p95Ms.toFixed(2)}ms`
    const extract = repo.latency.graphExtraction.p95Ms === null
      ? `n/a (n=${repo.latency.graphExtraction.sampleSize})`
      : `${repo.latency.graphExtraction.p95Ms.toFixed(2)}ms`
    const wlt =
      `${repo.rankingDiagnostics.newlyRedWins}/${repo.rankingDiagnostics.newlyRedLosses}/${repo.rankingDiagnostics.newlyRedTies}`
    lines.push(
      `| \`${repo.repo}\` | ${sc.evaluatedRuns}/${repo.exclusions.totalRawRuns}/${repo.exclusions.excludedRuns.length} | ${sc.attributedRegressionChanges}/${sc.criticalRegressionChanges} | ${
        fmtInterval(repo.recall.actualRegressionChangeRecall, "pct")
      } | ${fmtInterval(repo.feedbackTiming.firstActionableMedianSpeedup, "mult")} | ${
        fmtInterval(repo.compute.netComputeReduction, "pct")
      } | ${scoring} | ${extract} | ${wlt} |`
    )
  }

  if (report.externalConstraints.length > 0) {
    lines.push("", "## External Constraints", "")
    for (const constraint of report.externalConstraints) lines.push(`- ${constraint}`)
  }

  if (report.certification.blockers.length > 0) {
    lines.push("", "## Certification Blockers", "")
    for (const blocker of report.certification.blockers) lines.push(`- ${blocker}`)
  }

  return `${lines.join("\n")}\n`
}

/**
 * Render a `BenchmarkComparisonReport` as concise Markdown.
 *
 * @category reporting
 * @since 1.0.0
 * @throws {never}
 */
export const renderBenchmarkComparison = (comparison: BenchmarkComparisonReport): string => {
  const lines: Array<string> = [
    `# Smithers Predictive CI Benchmark Comparison (${comparison.schemaVersion})`,
    "",
    `- **Comparable**: \`${comparison.comparable}\` | **Improved gates**: ${comparison.improvedGates} | **Regressed gates**: ${comparison.regressedGates}`,
    `- **Baseline**: \`${comparison.baselineCommit}\` (\`${
      comparison.baselineDigest.slice(0, 16)
    }\`) -> **Candidate**: \`${comparison.candidateCommit}\` (\`${comparison.candidateDigest.slice(0, 16)}\`)`
  ]
  for (const note of comparison.comparabilityNotes) lines.push(`- **Comparability note**: ${note}`)
  lines.push("", "| Gate | Baseline | Candidate | Delta | Direction |", "| --- | --- | --- | --- | --- |")
  for (const gate of comparison.gates) {
    const b = gate.baselineObserved === null ? "n/a" : gate.baselineObserved.toFixed(4)
    const c = gate.candidateObserved === null ? "n/a" : gate.candidateObserved.toFixed(4)
    const d = gate.delta === null ? "n/a" : `${gate.delta >= 0 ? "+" : ""}${gate.delta.toFixed(4)}`
    lines.push(
      `| \`${gate.id}\` | \`${gate.baselineStatus}\` (${b}) | \`${gate.candidateStatus}\` (${c}) | ${d} | \`${gate.direction}\` |`
    )
  }
  return `${lines.join("\n")}\n`
}
