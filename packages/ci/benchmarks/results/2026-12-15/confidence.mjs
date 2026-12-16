// After a full historical replay, run with Node and its output directory.
// The classifier only sees completed history. Outcomes below are revealed
// after scheduling, on simulated completion, including simultaneous finishes.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { trainPredictiveModel } from "../../../src/predictive/Calibrate.ts"
import { groupChronologically, ingestCompletedBefore, toPendingChange } from "../../../src/predictive/Chronology.ts"
import { HistoryIndex } from "../../../src/predictive/Features.ts"
import { planChange } from "../../../src/predictive/Policy.ts"
import { compareText } from "../../../src/predictive/Rules.ts"

const load = file => JSON.parse(readFileSync(join(process.argv[2], file), "utf8"))
const report = load("report.json")
const corpus = load("prepared-corpus.json")
assert.equal(report.corpusDigest, corpus.corpusDigest)
assert.equal(report.scope, "full")
const checkpoints = () => [0, 25, 50, 75, 90].map(risk => ({ risk, alreadyFailed: 0, alreadyPassed: 0, active: 0, green: 0, fractions: [] }))
const usual = checkpoints()
const ranked = checkpoints()
let example

function observe(order, scores, series) {
  const workers = Array(report.workers).fill(0)
  const jobs = order.map(job => {
    const slot = workers.indexOf(Math.min(...workers))
    workers[slot] += job.durationMs
    return { end: workers[slot], risk: scores.get(job.target), red: job.failed || job.flaky }
  }).sort((a, b) => a.end - b.end)
  const total = jobs.reduce((n, job) => n + job.risk, 0)
  const finish = Math.max(...workers)
  const firstRed = jobs.find(job => job.red)?.end ?? Infinity
  assert.ok(total > 0)
  for (const point of series) {
    let seen = 0
    let time = 0
    for (const job of jobs) {
      if (seen >= point.risk * total / 100) break
      seen += job.risk
      time = job.end
    }
    if (time >= firstRed) {
      point.alreadyFailed++
      continue
    }
    if (time >= finish) {
      point.alreadyPassed++
      continue
    }
    point.active++
    if (firstRed === Infinity) point.green++
    point.fractions.push(time / finish)
  }
}

for (const repo of corpus.repos) {
  const observations = readFileSync(join(process.argv[2], "prepared", repo.slug + ".observations.jsonl"), "utf8")
    .trim().split("\n").map(line => JSON.parse(line))
  assert.equal(observations.length, repo.observationsCount)
  const buckets = groupChronologically(observations)
  const split = Math.floor(buckets.length * (1 - report.holdoutFraction))
  assert.ok(split > 0 && split < buckets.length)
  const history = buckets.slice(0, split).filter(b => b.completedAt < buckets[split].startedAt)
  const model = trainPredictiveModel(history.flatMap(b => b.items), undefined, { seed: report.seed }, "imported-external")
  const index = HistoryIndex.fromSummary(model.history)
  const pending = []
  for (const bucket of buckets.slice(split)) {
    ingestCompletedBefore(index, pending, bucket.startedAt)
    const plan = planChange(toPendingChange(bucket), model, { stage: report.stage, mode: "prioritize", index })
    pending.push(bucket)
    const jobs = new Map(bucket.items.map(job => [job.target, job]))
    const scores = new Map(plan.decisions.map(d => [d.target, d.probability]))
    const base = [...bucket.items].sort((a, b) =>
      (a.jobStartedAt ?? a.at) - (b.jobStartedAt ?? b.at) || compareText(a.target, b.target))
    const priority = plan.effectiveMode === "off" ? base : plan.priorityOrder.map(target => jobs.get(target))
    assert.equal(priority.length, base.length)
    // One illustrative Vite run close to the pooled median time saved.
    const run = String(bucket.items[0].runId)
    if (repo.entry.repo === "vitejs/vite" && run === "49480016594") {
      example = {
        repo: repo.entry.repo, run,
        jobs: priority.map(job => ({
          target: job.target,
          usual: base.indexOf(job),
          durationMs: job.durationMs,
          failed: job.failed
        }))
      }
    }
    observe(base, scores, usual)
    observe(priority, scores, ranked)
  }
}

const summarize = ({ risk, alreadyFailed, alreadyPassed, active, green, fractions }) => {
  assert.equal(alreadyFailed + alreadyPassed + active, report.aggregate.totalEvaluatedHoldoutRuns)
  fractions.sort((a, b) => a - b)
  const mid = active / 2
  const median = (fractions[Math.floor(mid)] + fractions[Math.ceil(mid) - 1]) / 2
  return { risk, alreadyFailed, alreadyPassed, active, green, medianElapsedFraction: median }
}
assert.equal(ranked[0].active, report.aggregate.totalEvaluatedHoldoutRuns)
const { smithersCommit, corpusDigest, workers } = report
assert.ok(example)
console.log(JSON.stringify({ smithersCommit, corpusDigest, workers, example, usual: usual.map(summarize), ranked: ranked.map(summarize) }, null, 2))
