/**
 * One decision about coverage and ratios for both report renderers.
 *
 * @since 1.0.0
 */

import { comparisonOf, observedTimings, type ReplayReport } from "../contract/ReplayReport.vibe"
import { count, duration, jobsCovered, ratio, speedupCommits } from "./Format.vibe"

/**
 * A bar and its optional comparison with the baseline.
 *
 * @since 1.0.0
 * @private
 */
export interface Mode {
  readonly name: "baseline" | "normal" | "fast"
  readonly ms: number
  readonly ratio: number | undefined
}

const limited = (report: ReplayReport, observed: ReturnType<typeof observedTimings>): ReadonlyArray<string> => {
  const covered = observed?.commits ?? speedupCommits(report)
  const limits = [
    "Totals for replayed work only",
    covered < report.commits.length ? `${covered} of ${count(report.commits.length, "commit")}` : "",
    jobsCovered(report),
    (report.toolVersions?.length ?? 0) > 0 ? "tool versions differ" : "",
    (report.withheld?.length ?? 0) > 0 ? "remote cache unavailable" : "",
    report.commits.some((pair) =>
        pair.baseline.ok && (pair.baseline.counts.skipped > 0 || pair.normal.counts.skipped > 0)
      )
      ? "steps skipped"
      : ""
  ].filter((part) => part !== "").join(" · ")
  return observed === null ? [limits] : [
    limits,
    `Median for ${count(observed.commits, "passing commit")} · baseline ${
      duration(observed.baselineMedianMs)
    } · normal ${duration(observed.normalMedianMs)}`
  ]
}

/**
 * Restrict incomplete or inconsistent evidence to raw timings. Never rely
 * on a saved comparison to certify the current report.
 *
 * @since 1.0.0
 * @private
 */
export const timingOf = (report: ReplayReport) => {
  const sample = comparisonOf(report)
  const observed = sample ?? observedTimings(report)
  // Sum the same passing commits, in the same order, as replay's reportOf. A saved
  // speedup or total can otherwise disagree with the very pairs shown beside it.
  const pairs = observed === null ? undefined : report.commits.filter((pair) => pair.baseline.ok)
  const baseline = pairs?.reduce((sum, pair) => sum + pair.baseline.wallMs, 0) ?? report.baselineWallMs
  const normal = pairs?.reduce((sum, pair) => sum + pair.normal.wallMs, 0) ?? report.normalWallMs
  const compare = (ms: number) => sample === null || baseline === 0 ? undefined : ratio(baseline, ms)
  const speed = compare(normal)
  const modes: Array<Mode> = [
    { name: "baseline", ms: baseline, ratio: undefined },
    { name: "normal", ms: normal, ratio: speed }
  ]
  if (report.fastWallMs !== undefined && (pairs === undefined || pairs.every((pair) => pair.fast !== undefined))) {
    const fast = pairs?.reduce((sum, pair) => sum + pair.fast!.wallMs, 0) ?? report.fastWallMs
    modes.push({ name: "fast", ms: fast, ratio: compare(fast) })
  }
  return { sample, speed, modes, limits: sample === null ? limited(report, observed) : [] }
}

/**
 * Tally the target statuses of each recorded mode. Include failed commits,
 * even when the timing comparison only covers passing pairs.
 *
 * @since 1.0.0
 * @private
 */
export const targetCounts = (report: ReplayReport): ReadonlyArray<string> => {
  const lines: Array<string> = []
  for (const mode of ["baseline", "normal", "fast"] as const) {
    let commits = 0
    let hits = 0
    let ran = 0
    let failed = 0
    let skipped = 0
    let cancelled = 0
    for (const commit of report.commits) {
      const run = commit[mode]
      if (run === undefined) continue
      commits++
      hits += run.counts.hit
      ran += run.counts.ran
      failed += run.counts.failed
      skipped += run.counts.skipped
      cancelled += run.counts.cancelled ?? 0
    }
    if (commits > 0) {
      lines.push([
        `${mode} targets`,
        count(commits, "commit"),
        count(hits, "cache hit"),
        `${ran} ran`,
        `${failed} failed`,
        `${skipped} skipped`,
        ...(cancelled ? [`${cancelled} cancelled`] : [])
      ].join(" · "))
    }
  }
  return lines
}
