// Effect UI server views (docs/libraries.md). Keep one source for the landing
// page, the docs and the interactive, script-free benchmark comparison.
import { instrument } from "./instrument.mjs"
import { readFileSync } from "node:fs"

const snapshot = "benchmarks/results/2026-12-15"
const load = name => JSON.parse(readFileSync(new URL("../../" + snapshot + "/" + name, import.meta.url)))
const report = load("report.json")
const previous = load("prior-report.json")
const graph = load("live-impact.json")
const evidence = load("confidence.json")
const checkpoint = evidence.ranked.find(x => x.risk === 75)
const data = report.aggregate
const primary = data.allChecks.find(row => row.workers === report.workers)
const earlier = previous.aggregate.allChecks.find(row => row.workers === report.workers)
const signals = data.totalAttributedRegressionChanges
const recall = data.pooledRecall.actualRegressionChangeRecall
const missed = signals - Math.round(signals * recall.point)
const savings = (100 * data.pooledCompute.netComputeReduction.point).toFixed(2)
if (report.mode !== "historical-replay" || report.scope !== "full" || graph.commit !== previous.smithersCommit ||
  previous.corpusDigest !== report.corpusDigest || previous.workers !== report.workers ||
  previous.aggregate.totalAttributedRegressionChanges !== signals ||
  report.certification.status !== "preview-only" || !report.certification.liveRequiredChecksMandatory ||
  evidence.smithersCommit !== report.smithersCommit || evidence.corpusDigest !== report.corpusDigest ||
  evidence.workers !== report.workers || evidence.ranked[0].active !== data.totalEvaluatedHoldoutRuns ||
  evidence.ranked.some(point => point.alreadyFailed + point.alreadyPassed + point.active !== data.totalEvaluatedHoldoutRuns ||
    point.green > point.active) || !checkpoint || !primary || !earlier || data.allChecks.map(row => row.workers).join() !== "1,4,16" || recall.sampleSize !== signals || data.allChecks.some(row =>
    [row.control, row.prioritized].some(t => t.sampleSize !== signals || !(t.p50Ms > 0 && t.p95Ms >= t.p50Ms)))) {
  throw new Error("Expected a complete, matched preview replay")
}

const repository = "https://github.com/smithersai/smithers"
const results = repository + "/tree/main/packages/ci/" + snapshot
const time = seconds => {
  const min = Math.floor(seconds / 60)
  return min ? min + "m " + String(seconds % 60).padStart(2, "0") + "s" : seconds + "s"
}
const seconds = ms => Math.round(ms / 1000)
// The existing replay evidence lives in the public reference table.
// Fail closed if its units, outcomes or format change.
const reference = readFileSync(new URL("../../docs/about/benchmarks.md", import.meta.url), "utf8")
const commander = reference.split("\n").find(line => line.startsWith("| `tj/commander.js`"))
const measured = commander?.match(/\| (\d+) s → (\d+) s \((\d+) commits\)\s*\|[^|]+\| \*\*0\*\*\s*\|/)
if (!measured || !measured.slice(1).every(value => Number(value) > 0)) throw new Error("Verify Commander.js replay data")
const reuse = { before: Number(measured[1]), after: Number(measured[2]), commits: Number(measured[3]) }
const timing = (row, field) => ({
  before: seconds(row.control[field]),
  after: seconds(row.prioritized[field]),
  difference: (row.control[field] - row.prioritized[field]) / 1000
})

function elapsed(seconds) {
  return seconds < 1 ? "Under 1s" : time(Math.round(seconds))
}

// Directly label both bars. Each pair has its own zero-based scale.
function chart(h, values, title, extra, kind) {
  const { before, after } = values
  const delta = values.difference ?? (before - after)
  const lane = (label, duration) => h.div.class("timing-lane").children(
    h.span.children(label),
    h.div.class("timing-rail").attr("aria-hidden", "true").children(
      h.span.class("timing-bar").attr("style", "width:" + (100 * duration / Math.max(before, after)).toFixed(4) + "%")
        .children(h.i.children(kind === "reuse" ? "✓" : "×"))
    ),
    h.b.children(time(duration))
  )
  const gain = delta > 0 ? (kind === "reuse" ? "saved" : "sooner") : "later"
  return h.figure.class("timing " + kind + (delta < 0 ? " slower" : "")).attr("aria-label", title).children(
    h.figcaption.children(title),
    h.div.class("difference").children(delta === 0 ? "No change" : elapsed(Math.abs(delta)),
      delta === 0 ? "" : h.span.children(" " + gain)),
    h.div.class("timing-bars").children(lane(kind === "reuse" ? "Full run" : "Usual order", before), lane("Smithers", after)),
    h.p.class("context").children(...(Array.isArray(extra) ? extra : [extra]))
  )
}

export const earlyPercent = Math.round(checkpoint.medianElapsedFraction * 100)
if (!(earlyPercent > 0 && earlyPercent < 100)) throw new Error("Missing early signal timing")

export const heroTrace = h => instrument(h, evidence, reuse, chart)

function skipping(h) {
  return h.details.class("method").children(
    h.summary.children("What if we skipped checks?"),
    h.p.children("A separate simulation. Predictive CI keeps every required check."),
    h.figure.class("tradeoff").children(
      h.figcaption.children("Skip checks"),
      h.div.class("compute-track").attr("aria-hidden", "true").children(
        h.span.attr("style", "width:" + savings + "%").children("")
      ),
      h.p.children(h.strong.children(savings + "%"), " less compute"),
      h.div.class("change-count").attr("aria-hidden", "true").children(
        ...Array.from({ length: signals }, (_, i) => h.i.class(i < signals - missed ? "found" : "missed").children(""))
      ),
      h.p.children(h.strong.children("Missed " + missed + " of " + signals), " changes with new failures")
    )
  )
}

export function comparisons(h) {
  const choice = row => {
    const radio = h.input.attr("type", "radio").attr("name", "workers").attr("value", String(row.workers))
      .attr("aria-label", row.workers + (row.workers === 1 ? " worker" : " workers"))
    return h.label.children(
      row === primary ? radio.attr("checked", "") : radio,
      h.span.children(String(row.workers))
    )
  }
  const pair = row => h.div.class("worker-result result-" + row.workers).children(
    chart(h, timing(row, "p50Ms"), "Median", "Time to first new failure", "fail"),
    chart(h, timing(row, "p95Ms"), "Slow runs", "95th percentile", "fail")
  )
  const estimates = row => h.div.class("estimates result-" + row.workers).children(
    ...[row.medianSpeedup, row.p95Speedup].map((ci, i) =>
      h.p.children((i ? "Slow runs " : "Median ") + ci.point.toFixed(2) + "× (" +
        ci.lower95.toFixed(2) + "–" + ci.upper95.toFixed(2) + "×)"))
  )
  return h.section.class("evidence").attr("id", "fail-fast").children(
    h.div.class("section-heading").children(h.h2.children("Fail fast"), h.span.children("Opt-in preview · Simulation")),
    h.p.class("explain").children("How long did we wait for the first new failure? We replayed the same checks in two orders using recorded job times."),
    h.fieldset.class("compare").children(
      h.legend.children("Time to first failure"),
      h.div.class("choice").children(h.span.children("Workers"), ...data.allChecks.map(choice)),
      ...data.allChecks.map(pair)
    ),
    h.p.class("source-note").children(
      data.repositoriesEvaluated + " repositories · " + data.totalEvaluatedHoldoutRuns + " changes · " +
      signals + " with new failures"),
    h.details.class("method").children(
      h.summary.children("Speedup and uncertainty"),
      ...data.allChecks.map(estimates),
      h.p.children("Above 1× means faster. The 95% intervals come from resampling the same changes. Runs from one project can be correlated.")
    ),
    h.details.class("method").children(
      h.summary.children("How we measured"),
      h.p.children("We tuned the order on this history. With " + primary.workers + " workers, the earlier version took " +
        time(seconds(earlier.prioritized.p95Ms)) + " at the 95th percentile. We need fresh runs to confirm the improvement."),
      h.p.children("We replayed recorded job times in two orders. Both used the same number of workers. Usual order follows GitHub start times. Smithers used earlier results to decide what ran first."),
      h.p.children("A new failure means a check passed on its last completed run, then failed. It may be flaky or come from another branch. We measured " +
        signals + " such changes. A real deployment could differ because the simulation leaves out queues, dependencies and code analysis."),
      h.p.children("We started with " + data.totalRawRuns.toLocaleString("en-US") + " runs, excluded " +
        data.totalExcludedRuns + " and evaluated the latest 30% of usable runs per project. Even perfect ordering would take " +
        time(seconds(data.bestPossibleFeedback.p50Ms)) + " at the median, assuming the shortest failing check starts immediately."),
      h.p.children("Scoring took " + data.pooledLatency.scoring.p95Ms.toFixed(2) + " ms at the 95th percentile. A separate local test of code analysis on the earlier revision took " +
        (graph.p95Ms / 1000).toFixed(2) + " s at the same percentile across " + graph.samples.length + " repeats of one Smithers change."),
      h.p.children(h.a.attr("href", results).children("Raw numbers"), " · ",
        h.a.attr("href", repository + "/commit/" + report.smithersCommit).children("Tested revision"), " · ",
        h.a.attr("href", "/docs/predictive-benchmark").children("Reproduce the run"))
    ),
    skipping(h),
    h.a.class("action-link").attr("href", "/docs/predictive-ci").children("Set up Predictive CI ↗"),
    h.div.class("reuse-section").attr("id", "reuse-work").children(
      h.div.class("section-heading").children(h.h2.children("Reuse work"), h.span.children("Measured")),
      h.p.class("explain").children("How long did all four commits take? We ran the same commands with and without caching."),
      chart(h, reuse, "Commander.js", [
        "Total time · " + reuse.commits + " commits · Same outcomes · ",
        h.a.attr("href", "#verified-repository-replays").children("Replay data")
      ], "reuse"),
      h.a.class("action-link").attr("href", "/docs/getting-started/quickstart").children("Benchmark your repo ↗")
    )
  )
}
