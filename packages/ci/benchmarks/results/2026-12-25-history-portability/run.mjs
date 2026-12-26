// How much ordering quality does a fresh machine lose, and does copying the
// predictive store restore it? README.md has the method and the limits.
//
//   node --import vibelang/register benchmarks/results/2026-12-25-history-portability/run.mjs <new directory>
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { availableParallelism } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { readPinnedRuns } from "../../../src/predictive/BenchmarkCli.ts"
import { normalizeArchivedGhRuns } from "../../../src/predictive/BenchmarkNormalize.ts"
import { parsePinnedCorpus } from "../../../src/predictive/BenchmarkSchema.ts"
import { groupChronologically, toPendingChange } from "../../../src/predictive/Chronology.ts"
import { planFromStore, trainFromStore } from "../../../src/predictive/Engine.vibe"
import { compareText } from "../../../src/predictive/Rules.ts"
import { layerFile, PredictiveStore } from "../../../src/predictive/Store.vibe"
import { summarize } from "./summarize.mjs"

const WORKERS = 4
const HOLDOUT = 0.3
const SEED = 20261215
const benchmarks = new URL("../../", import.meta.url)
const manifest = new URL("predictive-repos.json", benchmarks)

const at = (directory, program) =>
  Effect.runPromise(Effect.provide(program, Layer.provide(layerFile(directory), NodeServices.layer)))
const append = (directory, items) =>
  at(directory, Effect.flatMap(PredictiveStore, (store) => store.appendObservations(items)))

/** The first moment any newly failing check finishes, with no startup or scoring time. */
const firstNewFailureMs = (order, jobs, red) => {
  const free = Array(WORKERS).fill(0)
  let first = Infinity
  for (const target of order) {
    const slot = free.indexOf(Math.min(...free))
    free[slot] += jobs.get(target).durationMs
    if (red.has(target)) first = Math.min(first, free[slot])
  }
  return first
}

async function replay(entry, directory) {
  const runs = readPinnedRuns(fileURLToPath(new URL(entry.archivedRunsFile, benchmarks)), entry)
  const { observations } = normalizeArchivedGhRuns(runs, {
    requireCompleteRoster: true,
    ciJobs: entry.ciJobs,
    pinnedRunIds: entry.runIds
  })
  const buckets = groupChronologically(observations)
  const split = Math.floor(buckets.length * (1 - HOLDOUT))
  assert.ok(split > 0 && split < buckets.length)
  const holdout = buckets.slice(split)
  const byCompletion = [...buckets].sort((a, b) => a.completedAt - b.completedAt)

  const machine = (name) => {
    const path = join(directory, name)
    mkdirSync(path, { recursive: true, mode: 0o700 })
    return path
  }
  // `warm` is one long-lived machine. Every other name is a machine that
  // holds only what the arm says it was given before the change is planned.
  const warm = machine("warm")
  const file = (store, name) => join(store, name)
  const training = buckets.slice(0, split).filter((bucket) => bucket.completedAt < holdout[0].startedAt)
  await append(warm, training.flatMap((bucket) => bucket.items))
  const trained = await at(warm, trainFromStore({ seed: SEED }))

  // A second machine given only the observations trains the same model.
  const retrain = machine("retrain")
  copyFileSync(file(warm, "observations.jsonl"), file(retrain, "observations.jsonl"))
  const again = await at(retrain, trainFromStore({ seed: SEED }))

  const seen = new Set(training.map((bucket) => bucket.runKey))
  const completed = [...training].sort((a, b) => a.completedAt - b.completedAt)
  const lastState = new Map()
  let released = 0
  const changes = []
  for (const bucket of holdout) {
    while (released < byCompletion.length && byCompletion[released].completedAt < bucket.startedAt) {
      const done = byCompletion[released++]
      for (const item of done.items) lastState.set(item.target, item.failed || item.flaky ? "red" : "pass")
      if (seen.has(done.runKey)) continue
      seen.add(done.runKey)
      completed.push(done)
      await append(warm, done.items)
    }
    const lines = (list) => list.flatMap((b) => b.items).map((item) => JSON.stringify(item) + "\n").join("")
    const full = machine("restored")
    copyFileSync(file(warm, "observations.jsonl"), file(full, "observations.jsonl"))
    copyFileSync(file(warm, "model.json"), file(full, "model.json"))
    const observed = machine("observations-only")
    copyFileSync(file(warm, "observations.jsonl"), file(observed, "observations.jsonl"))
    const model = machine("model-only")
    copyFileSync(file(warm, "model.json"), file(model, "model.json"))
    const stale = machine("observations-10-runs-old")
    writeFileSync(file(stale, "observations.jsonl"), lines(completed.slice(0, -10)))
    const recent = machine("observations-last-20-runs")
    writeFileSync(file(recent, "observations.jsonl"), lines(completed.slice(-20)))
    const arms = {
      warm,
      fresh: machine("fresh"),
      restored: full,
      "observations-only": observed,
      "model-only": model,
      "observations-10-runs-old": stale,
      "observations-last-20-runs": recent
    }

    const jobs = new Map(bucket.items.map((item) => [item.target, item]))
    assert.equal(jobs.size, bucket.items.length)
    const red = new Set(bucket.items.filter((i) => i.failed && lastState.get(i.target) === "pass").map((i) => i.target))
    const usual = [...bucket.items].sort((a, b) =>
      (a.jobStartedAt ?? a.at) - (b.jobStartedAt ?? b.at) || compareText(a.target, b.target)
    ).map((item) => item.target)
    const orders = { usual }
    for (const [name, store] of Object.entries(arms)) {
      const plan = await at(store, planFromStore(toPendingChange(bucket), { stage: "pr", mode: "prioritize" }))
      // Fail-open plans have no order. A silent one would compare nothing.
      assert.equal(plan.priorityOrder.length, jobs.size, `${entry.repo} ${name}: ${plan.fallbackReason}`)
      assert.deepEqual(plan.skippedTargets, [])
      orders[name] = plan.priorityOrder
    }
    changes.push({
      repo: entry.repo,
      runId: bucket.items[0].runId,
      checks: jobs.size,
      newlyFailing: red.size,
      sameOrderAsWarm: Object.fromEntries(
        Object.entries(orders).map(([name, order]) => [name, order.every((target, i) => target === orders.warm[i])])
      ),
      ...(red.size === 0 ? {} : {
        firstFailureMs: Object.fromEntries(
          Object.entries(orders).map(([name, order]) => [name, firstNewFailureMs(order, jobs, red)])
        )
      })
    })
  }
  return {
    repo: entry.repo,
    trainingRuns: training.length,
    retrainedModelIsIdentical: again.receipt.modelDigest === trained.receipt.modelDigest,
    storeBytes: {
      observations: statSync(file(warm, "observations.jsonl")).size,
      last20Runs: statSync(file(join(directory, "observations-last-20-runs"), "observations.jsonl")).size,
      model: statSync(file(warm, "model.json")).size
    },
    changes
  }
}

const [out, only] = process.argv.slice(2)
assert.ok(out, "Name a new output directory.")
const corpus = readFileSync(manifest, "utf8")
const pins = parsePinnedCorpus(JSON.parse(corpus))
const slug = (repo) => repo.replace("/", "__")
if (only !== undefined) {
  const directory = join(out, slug(only))
  mkdirSync(directory)
  writeFileSync(
    join(directory, "result.json"),
    JSON.stringify(await replay(pins.find((p) => p.repo === only), directory))
  )
} else {
  mkdirSync(out)
  // Largest first, one process per repository, one per core.
  const queue = [...pins].sort((a, b) => b.runIds.length - a.runIds.length).map((pin) => pin.repo)
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), queue.length) }, async () => {
    for (let repo = queue.shift(); repo !== undefined; repo = queue.shift()) {
      const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), out, repo], {
        stdio: "inherit"
      })
      const code = await new Promise((resolve) => child.on("close", resolve))
      assert.equal(code, 0, `${repo} failed`)
    }
  }))
  const results = pins.map((pin) => JSON.parse(readFileSync(join(out, slug(pin.repo), "result.json"), "utf8")))
  const report = {
    corpusSha256: createHash("sha256").update(corpus).digest("hex"),
    workers: WORKERS,
    holdout: HOLDOUT,
    seed: SEED,
    ...summarize(results, SEED)
  }
  writeFileSync(join(out, "report.json"), JSON.stringify(report, null, 2) + "\n")
  console.log(JSON.stringify(report.arms, null, 2))
}
