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
const measurements = "/docs/about/benchmarks"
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
function chart(h, values, title, extra, kind, id) {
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
    h.figcaption.children(
      id ? h.a.attr("href", measurements + "#" + id).children(title, h.span.attr("aria-hidden", "true").children(" ↗")) : title,
      id && kind === "fail" ? h.small.children("Opt-in preview · Simulation") : ""
    ),
    h.div.class("difference").children(delta === 0 ? "No change" : elapsed(Math.abs(delta)),
      delta === 0 ? "" : h.span.children(" " + gain)),
    h.div.class("timing-bars").children(lane(kind === "reuse" ? "Full run" : "Usual order", before), lane("Smithers", after)),
    h.p.class("context").children(...(Array.isArray(extra) ? extra : [extra]))
  )
}

export const heroTrace = h => instrument(h, evidence, reuse, chart)

export function highlights(h) {
  const median = timing(primary, "p50Ms")
  const tail = timing(primary, "p95Ms")
  const rate = point => (100 * point.green / point.active).toFixed(1) + "%"
  const metric = (name, link, value, qualifier, caption) => h.div.class("metric").children(
    h.a.attr("href", link).children(name, h.span.attr("aria-hidden", "true").children(" ↗")),
    h.p.children(h.strong.children(value), " " + qualifier),
    h.div.children(caption)
  )
  return h.div.children(
    h.section.class("highlights").attr("aria-label", "Benchmark results").children(
      metric("Fail fast", measurements + "#fail-fast", elapsed(median.difference), "sooner",
        "Median first new failure in " + time(median.after) + " instead of " + time(median.before) + "."),
      metric("Will it pass?", "/docs/predictive-benchmark#early-confidence", rate(checkpoint), "passed",
        "After the riskiest checks passed, " + checkpoint.green + " of " + checkpoint.active + " runs passed the rest. " +
        (checkpoint.active - checkpoint.green) + " failed later."),
      metric("Reuse work", measurements + "#reuse-work", time(reuse.before - reuse.after), "saved",
        time(reuse.before) + " → " + time(reuse.after) + " across " + reuse.commits + " Commander.js commits. All results matched.")
    ),
    h.p.class("notes").children("Predictive CI simulation · " + data.repositoriesEvaluated + " repos · " +
      primary.workers + " workers · " + signals + " of " + data.totalEvaluatedHoldoutRuns + " changes had new failures. " +
      "95th percentile " + time(tail.before) + " → " + time(tail.after) + " (within uncertainty). ",
      h.a.attr("href", measurements).children("Method →")),
    h.section.class("mechanism").children(
      h.div.children(
        h.p.class("kicker").children("Predictive CI · Source preview"),
        h.h2.children("What runs first?"),
        h.p.children("A local classifier looks at what you changed, which code depends on it and which checks failed before."),
        h.p.children("It moves likely failures to the front of the queue. If a check fails, your agent can start fixing it while the others finish."),
        h.a.attr("href", "/docs/predictive-ci").children("Run the classifier →")
      ),
      h.div.class("milestones").children(
        h.h3.children("What does “75% of predicted risk checked” mean?"),
        h.p.children("Imagine two checks. Smithers thinks the first is three times as likely to fail as the second."),
        h.div.class("example-score").attr("aria-hidden", "true").children(
          h.b.children("First check · 75%"), h.span.children("25%")
        ),
        h.p.children("When the first check passes, you’ve checked half the jobs and covered three quarters of the predicted risk. The second check can still fail."),
        h.a.attr("href", "/docs/predictive-ci#read-the-early-signal").children("Read the progress messages →")
      )
    ),
    h.div.class("closing").children(h.a.attr("href", "#benchmark").children("Benchmark your repo ↑"),
      h.a.attr("href", "/docs/getting-started/quickstart").children("Quickstart →"))
  )
}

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
