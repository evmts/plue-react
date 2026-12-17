// Effect UI server views (docs/libraries.md). Keep one source for the landing
// page, the docs and the interactive, script-free benchmark comparison.
import { instrument } from "./instrument.mjs"
import { readFileSync } from "node:fs"

const snapshot = "benchmarks/results/2026-12-15"
const load = name => JSON.parse(readFileSync(new URL("../../" + snapshot + "/" + name, import.meta.url)))
const report = load("report.json")
const failures = load("failure-times.json")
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
  throw new Error("Expected a complete, matched historical replay")
}

const repository = "https://github.com/smithersai/smithers"
const results = repository + "/tree/main/packages/ci/" + snapshot
const time = seconds => {
  const min = Math.floor(seconds / 60)
  return min ? min + "m " + String(seconds % 60).padStart(2, "0") + "s" : seconds + "s"
}
const seconds = ms => Math.round(ms / 1000)
// Average the same paired runs as the benchmark reference. Keep milliseconds
// for this chart so the warm result does not round down to zero seconds.
const pairs = readFileSync(new URL("../../../../nix/whatsabi/results.jsonl", import.meta.url), "utf8")
  .trim().split("\n").map(line => JSON.parse(line))
if (pairs.length !== 15 || new Set(pairs.map(row => row.revision)).size !== 5 ||
  pairs.some(row => ![row.baselineMs, row.warmMs].every(value => Number.isFinite(value) && value > 0))) {
  throw new Error("Verify WhatsABI timing pairs")
}
const mean = key => pairs.reduce((total, row) => total + row[key], 0) / pairs.length
const reuse = { before: mean("baselineMs"), after: mean("warmMs"), pairs: pairs.length }
const timing = (row, field) => ({
  before: seconds(row.control[field]),
  after: seconds(row.prioritized[field]),
  difference: (row.control[field] - row.prioritized[field]) / 1000
})

function elapsed(seconds) {
  return seconds < 1 ? "Under 1s" : time(Math.round(seconds))
}

const percent = ({ before, after }) => (100 * Math.abs(before - after) / before).toFixed(1) + "%"
const average = row => ({ before: row.control.meanMs / 1000, after: row.prioritized.meanMs / 1000 })
const averagePair = pairs => {
  const mean = index => pairs.reduce((sum, pair) => sum + pair[index], 0) / pairs.length
  return { before: mean(0), after: mean(1) }
}

// Check the full replay, not the separate simulation that skips checks.
for (const row of data.allChecks) {
  const pooled = report.repos.flatMap(({ repo, sampleCounts }) => {
    const pairs = failures[repo][row.workers]
    if (pairs.length !== sampleCounts.attributedRegressionChanges ||
        pairs.some(pair => pair.length !== 2 || !pair.every(t => Number.isInteger(t) && t > 0))) {
      throw new Error("Invalid first failure times for " + repo)
    }
    return pairs
  })
  const measured = averagePair(pooled)
  if (pooled.length !== signals || ["before", "after"].some(key => Math.abs(measured[key] - average(row)[key]) > 0.5)) {
    throw new Error("Repository averages disagree with the full historical replay")
  }
}

// Directly label both bars. Each pair has its own zero-based scale.
function chart(h, values, title, extra, kind) {
  const { before, after } = values
  const delta = values.difference ?? (before - after)
  const format = kind === "reuse" ? ms => Math.round(ms).toLocaleString("en-US") + " ms" : value => time(Math.round(value))
  const lane = (label, duration) => h.div.class("timing-lane").children(
    h.span.children(label),
    h.div.class("timing-rail").attr("aria-hidden", "true").children(
      h.span.class("timing-bar").attr("style", "width:" + (100 * duration / Math.max(before, after)).toFixed(4) + "%")
        .children(h.i.children(kind === "reuse" ? "✓" : "×"))
    ),
    h.b.children(format(duration))
  )
  const gain = delta > 0 ? (kind === "reuse" ? "saved" : "sooner") : "later"
  const magnitude = kind === "average" ? percent(values) : kind === "reuse" ? format(Math.abs(delta)) : elapsed(Math.abs(delta))
  return h.figure.class("timing " + kind + (delta < 0 ? " slower" : "")).attr("aria-label", title).children(
    h.figcaption.children(title),
    h.div.class("difference").children(delta === 0 ? "No change" : magnitude,
      delta === 0 ? "" : h.span.children(" " + gain)),
    h.div.class("timing-bars").children(lane(kind === "reuse" ? "Clean" : "Usual order", before), lane(kind === "reuse" ? "Warm" : "Smithers", after)),
    h.p.class("context").children(...(Array.isArray(extra) ? extra : [extra]))
  )
}

export const earlyPercent = Math.round(checkpoint.medianElapsedFraction * 100)
if (!(earlyPercent > 0 && earlyPercent < 100)) throw new Error("Missing early signal timing")

export function benchmarkSummary(h) {
  const wait = average(primary)
  if (!(wait.before > wait.after)) throw new Error("Review the homepage claim for this replay")
  return h.section.class("summary").attr("id", "results").attr("aria-labelledby", "results-heading").children(
    h.div.children(
      h.h2.attr("id", "results-heading").children("Time to first failure"),
      h.p.class("metric").children(h.span.children(percent(wait)), " sooner"),
      h.p.children("Average wait · Job order simulation")
    ),
    h.div.children(
      h.strong.children(data.repositoriesEvaluated + " repositories · " + data.totalEvaluatedHoldoutRuns + " changes"),
      h.p.children("We simulated the usual job order and Smithers’ order with " + primary.workers + " workers and measured the wait on the " +
        signals + " changes with new failures."),
      h.a.attr("href", "/docs/about/benchmarks#fail-fast").children("Explore the benchmarks →")
    )
  )
}

// Numeric selectors keep repository names out of CSS. Both controls work
// without JavaScript, with the pooled result as the fallback on older browsers.
export const repositoryStyles = report.repos.map((_, i) =>
  '.compare:has(option[value="' + i + '"]:checked) .repo-' + i + ' { display: block }'
).join("\n")

function repositoryResult(h, { repo, sampleCounts }, index) {
  const count = sampleCounts.attributedRegressionChanges
  const note = sampleCounts.evaluatedRuns + " changes · " + count + " with new failures"
  return h.div.class("repository-result repo-" + index).children(
    ...(count === 0 ? [h.p.children("No new failures in " + sampleCounts.evaluatedRuns + " changes. There is no wait time to compare.")] :
      data.allChecks.map(({ workers }) => {
        const pairs = failures[repo][workers]
        const sooner = pairs.filter(([before, after]) => after < before).length
        const later = pairs.filter(([before, after]) => after > before).length
        return h.div.class("mean-result result-" + workers).children(
          chart(h, averagePair(pairs), "Average wait", note, "average"),
          h.p.class("outcomes").children(sooner + " sooner · " + (count - sooner - later) + " tied · " + later + " later")
        )
      }))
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
    h.div.class("section-heading").children(h.h2.children("Fail fast"), h.span.children("Simulation")),
    h.p.class("explain").children("How long did we wait for the first new failure? We replayed the same checks in two orders using recorded job times."),
    h.fieldset.class("compare").children(
      h.legend.class("visually-hidden").children("Time to first failure"),
      h.div.class("filters").children(
        h.label.class("repository-picker").children("Repository",
          h.select.children(
            h.option.attr("value", "all").children("All " + data.repositoriesEvaluated + " repositories"),
            ...report.repos.map(({ repo }, i) => h.option.attr("value", String(i)).children(repo))
          )
        ),
        h.div.class("choice").children(h.span.children("Workers"), ...data.allChecks.map(choice))
      ),
      h.div.attr("aria-live", "polite").children(
        h.div.class("pooled").children(
          ...data.allChecks.map(row => h.div.class("mean-result result-" + row.workers).children(
            chart(h, average(row), "Average wait", signals + " changes with new failures", "average")
          )),
          ...data.allChecks.map(pair)
        ),
        ...report.repos.map((repo, i) => repositoryResult(h, repo, i))
      )
    ),
    h.p.class("source-note").children(
      "Full replay · " + data.repositoriesEvaluated + " repositories · " + data.totalEvaluatedHoldoutRuns + " changes · " +
      signals + " with new failures"),
    h.details.class("method pooled").children(
      h.summary.children("Speedup and uncertainty"),
      ...data.allChecks.map(estimates),
      h.p.children("Above 1× means faster. The 95% intervals come from resampling the same changes. Runs from one project can be correlated.")
    ),
    h.details.class("method").children(
      h.summary.children("How we measured"),
      h.p.children("Each change with a new failure counts once. We compare the average wait in each order and divide the difference by the usual average. Repository charts use times rounded to the nearest second. The combined chart uses the original millisecond measurements."),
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
    h.a.class("action-link").attr("href", "/docs/predictive-ci").children("Set up Predictive CI ↗")
  )
}

export function examples(h) {
  return h.div.class("reuse-section").attr("id", "reuse-work").children(
    h.div.class("section-heading").children(h.h2.children("More examples")),
    h.p.class("explain").children("Compare ", h.a.attr("href", "#warm-local-checks-on-whatsabi").children("warm and clean runs on WhatsABI"),
      ", inspect a Vite job schedule or see how often an early prediction held up."),
    instrument(h, evidence, reuse, chart),
    h.a.class("action-link").attr("href", "/docs/getting-started/quickstart").children("Benchmark your repo ↗")
  )
}
