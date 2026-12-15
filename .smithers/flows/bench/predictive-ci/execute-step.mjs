#!/usr/bin/env node
/**
 * Step 3 (`bench/predictive-ci/execute`): runs each prepared repository in
 * `historical-replay` mode (quick non-certifying optimization signal) or
 * `fresh-paired` mode (safe isolated paired build & execution).
 */
import * as Schema from "effect/Schema"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import {
  blockedRepoBenchmarkBundle,
  evaluateFreshPairedRepoBenchmark
} from "../../../../packages/ci/src/predictive/BenchmarkFresh.ts"
import { useCompiledHistory } from "./receipt.mjs"

import { ExclusionAccounting, FreshPairedCommitRecord } from "../../../../packages/ci/src/predictive/BenchmarkSchema.ts"
import { trainPredictiveModel } from "../../../../packages/ci/src/predictive/Calibrate.ts"
import { PredictiveObservation } from "../../../../packages/ci/src/predictive/Contract.ts"
import { planChange } from "../../../../packages/ci/src/predictive/Policy.ts"
import { defaultPredictiveConfig } from "../../../../packages/ci/src/predictive/Rules.ts"
import { parseStepArgs } from "./args.mjs"
import { buildResourceProfile, image, recipeFor, runArm } from "./sandbox-driver.mjs"

const decodeObs = Schema.decodeUnknownSync(PredictiveObservation)
const decodeExcl = Schema.decodeUnknownSync(ExclusionAccounting)

const opts = parseStepArgs(process.argv.slice(2))
const { evaluateHistoricalRepoBenchmark } = !useCompiledHistory(opts)
  ? await import("../../../../packages/ci/src/predictive/BenchmarkHistorical.ts")
  : await import("../../../../packages/ci/dist/esm/predictive/BenchmarkHistorical.js")
const preparedPath = join(opts.outDir, "prepared-corpus.json")
const buildReceiptPath = join(opts.outDir, "build-receipt.json")
if (!existsSync(preparedPath)) throw new Error(`Missing prepared corpus manifest at ${preparedPath}`)
if (!existsSync(buildReceiptPath)) throw new Error(`Missing build receipt at ${buildReceiptPath}`)

const prepared = JSON.parse(readFileSync(preparedPath, "utf8"))
mkdirSync(join(opts.outDir, "repos"), { recursive: true })

const { profile, digest: profileDigest } = buildResourceProfile(opts)

const readObsFile = (filePath) => {
  if (!filePath || !existsSync(filePath)) return []
  return readFileSync(filePath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => decodeObs(JSON.parse(line)))
}

const runCleanPair = (entry, slug) => {
  const recipe = recipeFor(entry)
  const blocked = (reason) => blockedRepoBenchmarkBundle(entry, "fresh-paired", opts.stage, reason)
  if (!recipe) return blocked("No reviewed package recipe for this exact revision")
  const submittedAt = Date.now()
  const start = performance.now()
  // A pinned package script is a different unit from an Actions job. Avoid
  // conflating their labels or incorporating future jobs into this decision.
  const model = trainPredictiveModel([], defaultPredictiveConfig, { seed: opts.seed }, "imported-external")
  const trainMs = performance.now() - start
  const score = performance.now()
  const plan = planChange(
    {
      commit: entry.commit,
      at: submittedAt,
      files: recipe.changedFiles ?? [],
      diffUnknown: recipe.changedFiles === null,
      changedLines: recipe.changedLines,
      candidates: recipe.scripts.filter((s) => s !== "build").map((target) => ({
        target,
        project: entry.repo,
        graphDistance: -1
      }))
    },
    model,
    { stage: opts.stage, mode: "shadow", config: defaultPredictiveConfig }
  )
  // Zile writes a distribution manifest for Incur. Its source checks must precede packaging.
  const order = plan.effectiveMode === "off" ? recipe.scripts : recipe.buildLast
    ? [...plan.priorityOrder, "build"] :
    ["build", ...plan.priorityOrder]
  const scoringMs = performance.now() - score
  let baseline
  let candidate
  try {
    const normal = () => runArm(entry, profile, recipe.scripts, "baseline")
    const predictive = () => runArm(entry, profile, order, "predictive-selected", trainMs + scoringMs)
    if (parseInt(entry.commit.slice(0, 2), 16) % 2 === 0) {
      baseline = normal()
      candidate = predictive()
    } else {
      candidate = predictive()
      baseline = normal()
    }
  } catch (error) {
    return blocked(error.message.split("\n")[0])
  }
  const first = { firstAttributedRegressionMs: null, firstAnyFailureMs: null }
  const record = Schema.decodeUnknownSync(FreshPairedCommitRecord)({
    repo: entry.repo,
    commit: entry.commit,
    baseCommit: recipe.baseCommit,
    submittedAt,
    completedAt: Date.now(),
    valid: true,
    resourceProfileDigest: profileDigest,
    baselineProfileDigest: profileDigest,
    predictiveProfileDigest: profileDigest,
    conventional: {
      ...first,
      startupMs: baseline.startupMs,
      totalWallMs: baseline.wallMs,
      totalComputeMs: baseline.wallMs,
      targets: baseline.targets
    },
    predictive: {
      ...first,
      startupMs: candidate.startupMs,
      extractionMs: null,
      scoringMs,
      amortizedTrainMs: trainMs,
      selectedWallMs: candidate.wallMs,
      selectedComputeMs: candidate.wallMs - candidate.startupMs - trainMs - scoringMs,
      verificationRemainderComputeMs: 0,
      criticalSkips: 0,
      targets: candidate.targets
    }
  })
  writeFileSync(
    join(opts.outDir, "repos", slug + ".pair.json"),
    JSON.stringify(
      { image, recipe, orderChanged: order.some((value, i) => recipe.scripts[i] !== value), record },
      null,
      2
    ) + "\n"
  )
  return evaluateFreshPairedRepoBenchmark(entry, [record], {
    stage: opts.stage,
    seed: opts.seed,
    trainMs,
    provenance: "package-build",
    externalConstraints: [
      "Cold package scripts at the pinned revision only. No workflow parity, trained job history, graph or regression attribution."
    ]
  })
}

for (const item of prepared.repos) {
  const { entry, slug } = item
  let bundle

  if (opts.mode === "historical-replay") {
    const observations = readObsFile(item.observationsPath)
    const accounting = decodeExcl(JSON.parse(readFileSync(item.exclusionsPath, "utf8")))
    if (item.dataSource === "none") {
      bundle = blockedRepoBenchmarkBundle(
        entry,
        "historical-replay",
        opts.stage,
        item.constraints.join(" ") || `No historical observations available for ${entry.repo}.`
      )
    } else {
      // Replay uses the same captured inputs on every machine. Sampling the local
      // Git clone would vary by checkout depth and mix in work from other revisions.
      bundle = evaluateHistoricalRepoBenchmark(entry, observations, accounting, {
        stage: opts.stage,
        holdoutFraction: opts.holdout,
        seed: opts.seed,
        parallelRunners: opts.workers,
        externalConstraints: item.constraints
      })
    }
  } else {
    bundle = runCleanPair(entry, slug)
  }

  writeFileSync(join(opts.outDir, "repos", `${slug}.bundle.json`), `${JSON.stringify(bundle, null, 2)}\n`)
  process.stdout.write(
    `[bench/predictive-ci:execute] repo=${entry.repo} mode=${opts.mode} evaluatedRuns=${bundle.report.sampleCounts.evaluatedRuns} attributedRegressions=${bundle.report.sampleCounts.attributedRegressionChanges}\n`
  )
}
