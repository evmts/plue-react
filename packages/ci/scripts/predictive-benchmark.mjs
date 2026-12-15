#!/usr/bin/env node
/**
 * Reproducible measurement harness for Smithers Predictive CI.
 *
 * Strictly separates:
 *   1. Real local repository measurements on this smithersai/smithers checkout
 *      (provenance: "real-local-workspace")
 *   2. Controlled engineering and scale stress benchmarks for latency, throughput,
 *      algorithmic separation vs baseline, compute economics and drift detection
 *      (provenance: "controlled-synthetic" — explicitly NOT production GA proof)
 *   3. Honest multi-repository evidence audit refusing production skipping until
 *      real multi-repo evidence gates are met.
 *
 * Usage:
 *   cd packages/ci && pnpm run build && node scripts/predictive-benchmark.mjs
 */

import { execFileSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  auditEvidence,
  DAY_MS,
  defaultPredictiveConfig,
  evaluateChronological,
  evaluateColdStartCurve,
  evaluateDrift,
  HistoryIndex,
  percentile,
  planChange,
  predictVector,
  structuralPrior,
  trainPredictiveModel,
  vectorFromLegacyFeatures
} from "../dist/esm/predictive/index.js"

const here = dirname(fileURLToPath(import.meta.url))
const packageRoot = dirname(here)
const repoRoot = dirname(dirname(packageRoot))
const cliBin = join(packageRoot, "bin", "smithers-ci.mjs")

const makePrng = (seed) => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Part A: Real local repository measurements on smithersai/smithers.
 */
function measureRealLocalWorkspace() {
  const statusStart = performance.now()
  const statusOut = execFileSync(process.execPath, [cliBin, "predict", "status", "--json"], {
    cwd: repoRoot,
    encoding: "utf8"
  })
  const cliStartupMs = performance.now() - statusStart
  const statusJson = JSON.parse(statusOut)

  // Parse real git history from this checkout strictly offline (--no-renames avoids promisor blob fetches)
  const rawLog = execFileSync(
    "git",
    ["log", "--no-renames", "--reverse", "--pretty=format:__COMMIT__%H\t%ct", "--name-only", "-n", "250"],
    { cwd: repoRoot, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }
  )
  const commits = []
  let current = undefined
  for (const line of rawLog.split("\n")) {
    if (line.startsWith("__COMMIT__")) {
      if (current !== undefined) commits.push(current)
      const [hash, sec] = line.slice("__COMMIT__".length).split("\t")
      current = { commit: hash, at: Number(sec) * 1000, files: [] }
    } else if (line.trim() !== "" && current !== undefined) {
      current.files.push(line.trim())
    }
  }
  if (current !== undefined) commits.push(current)

  // Measure real HistoryIndex extraction speed across real monorepo file changes
  const sampleTargets = [
    { target: "//packages/ci:test", project: "packages/ci", graphDistance: 0, expectedDurationMs: 4200 },
    { target: "//packages/ci:lint", project: "packages/ci", graphDistance: 0, expectedDurationMs: 1800 },
    { target: "//packages/ci:check", project: "packages/ci", graphDistance: 0, expectedDurationMs: 2400 },
    { target: "//packages/smithers/flow:test", project: "packages/smithers/flow", graphDistance: 1, expectedDurationMs: 3100 },
    { target: "//packages/smithers/build:test", project: "packages/smithers/build", graphDistance: 1, expectedDurationMs: 5500 },
    { target: "//packages/smithers/agent:test", project: "packages/smithers/agent", graphDistance: 2, expectedDurationMs: 6200 },
    { target: "//apps/mvp:test", project: "apps/mvp", graphDistance: 2, expectedDurationMs: 9000 },
    { target: "//packages/ci:docs", project: "packages/ci", graphDistance: 0, expectedDurationMs: 900 },
    { target: "//packages/ci:security", project: "packages/ci", graphDistance: 0, expectedDurationMs: 1200, mandatory: true }
  ]

  const index = new HistoryIndex()
  const perCommitMs = []
  let docsOnlyCommits = 0
  let totalExtractions = 0
  for (const entry of commits) {
    const change = {
      commit: entry.commit,
      at: entry.at,
      files: entry.files,
      candidates: sampleTargets
    }
    const t0 = performance.now()
    const plan = planChange(change, undefined, { stage: "local", mode: "shadow", index })
    perCommitMs.push(performance.now() - t0)
    totalExtractions += sampleTargets.length
    if (entry.files.length > 0 && entry.files.every((f) => /\.(?:md|mdx|txt|png|svg)$/i.test(f))) {
      docsOnlyCommits += 1
    }
    for (const decision of plan.decisions) {
      index.observe({
        commit: entry.commit,
        at: entry.at,
        target: decision.target,
        project: decision.target.replace(/^\/\//, "").replace(/:[^:]*$/, "") || ".",
        files: entry.files,
        attempts: [true],
        failed: false,
        flaky: false,
        durationMs: decision.expectedDurationMs,
        graphDistance: 0
      })
    }
  }

  return {
    provenance: "real-local-workspace",
    repository: "smithersai/smithers",
    cliStatusStartupMs: Number(cliStartupMs.toFixed(2)),
    cliStatusEnabled: statusJson.enabled,
    realGitCommitsMeasured: commits.length,
    docsOnlyCommitsObserved: docsOnlyCommits,
    totalRealFeatureExtractions: totalExtractions,
    coldStartShadowPlanLatencyMs: {
      p50: Number(percentile(perCommitMs, 0.5).toFixed(3)),
      p95: Number(percentile(perCommitMs, 0.95).toFixed(3)),
      p99: Number(percentile(perCommitMs, 0.99).toFixed(3))
    }
  }
}

/**
 * Controlled realistic monorepo CI generator with:
 *   - 20 packages x multiple target kinds (unit, lint, typecheck, slow integration, docs, security mandatory)
 *   - Docs-only commits, localized single-package bugs, cross-package dependency regressions,
 *     build/config breaks, and 1.5% random flaky failures distinguished by multi-attempt outcomes.
 * Explicitly labeled provenance: "controlled-synthetic" (NOT production GA proof).
 */
function generateControlledMonorepoDataset({ commits, targetsPerCommit, daysSpan, seed }) {
  const rand = makePrng(seed)
  const pkgCount = Math.max(10, Math.floor(targetsPerCommit / 3))
  const pkgs = Array.from({ length: pkgCount }, (_, i) => `packages/pkg-${String(i).padStart(2, "0")}`)
  const targets = []
  for (let p = 0; p < pkgs.length && targets.length < targetsPerCommit; p++) {
    const pkg = pkgs[p]
    targets.push({ target: `//${pkg}:unit`, project: pkg, kind: "unit", baseDurMs: 1200 + (p % 5) * 400, mandatory: false })
    if (targets.length < targetsPerCommit) {
      targets.push({ target: `//${pkg}:integration`, project: pkg, kind: "integration", baseDurMs: 12_000 + (p % 4) * 3000, mandatory: false })
    }
    if (targets.length < targetsPerCommit) {
      targets.push({ target: `//${pkg}:e2e`, project: pkg, kind: "e2e", baseDurMs: 22_000 + (p % 3) * 4000, mandatory: false })
    }
  }
  // Ensure one docs target and one mandatory security target
  if (targets.length >= 2) {
    targets[targets.length - 2] = { target: "//docs:links", project: "docs", kind: "docs", baseDurMs: 1500, mandatory: false }
    targets[targets.length - 1] = { target: "//core:security", project: "core", kind: "security", baseDurMs: 1800, mandatory: true }
  }

  const start = Date.UTC(2026, 9, 1)
  const stepMs = commits > 1 ? Math.floor((daysSpan * DAY_MS) / (commits - 1)) : 0
  const observations = []

  for (let c = 0; c < commits; c++) {
    const at = start + c * stepMs
    const commit = `syn-${String(c).padStart(6, "0")}`
    const r = rand()
    const isDocsOnly = r < 0.14
    const isConfigBreak = !isDocsOnly && r < 0.17
    const activePkgIdx = Math.floor(rand() * pkgs.length)
    const activePkg = pkgs[activePkgIdx]
    const downstreamPkgIdx = (activePkgIdx + 1) % pkgs.length
    const hotFileIdx = Math.floor(rand() * 4)
    const files = isDocsOnly
      ? ["docs/guide/overview.md"]
      : isConfigBreak
      ? ["package.json", `${activePkg}/src/config.ts`]
      : [`${activePkg}/src/module_${hotFileIdx}.ts`]

    const genuineFailRoll = rand()
    const hasGenuineFailure = isDocsOnly ? genuineFailRoll < 0.03 : isConfigBreak ? genuineFailRoll < 0.35 : genuineFailRoll < 0.16
    const crossPkgBreak = hasGenuineFailure && !isDocsOnly && rand() < 0.2

    for (const item of targets) {
      const samePkg = item.project === activePkg
      const isDownstream = item.project === pkgs[downstreamPkgIdx]
      const distance = isConfigBreak
        ? samePkg ? 0 : 1
        : isDocsOnly
        ? item.kind === "docs" ? 0 : -1
        : samePkg
        ? 0
        : isDownstream
        ? 1
        : rand() < 0.25
        ? 2
        : -1

      let failed = false
      if (hasGenuineFailure) {
        if (isDocsOnly && item.kind === "docs") failed = true
        else if (isConfigBreak && (samePkg || (isDownstream && item.kind === "unit"))) failed = true
        else if (!isDocsOnly && !isConfigBreak) {
          if (samePkg && item.kind === "unit") failed = true
          else if (samePkg && item.kind === "integration" && hotFileIdx === 0) failed = true
          else if (crossPkgBreak && isDownstream && item.kind === "unit") failed = true
        }
      }
      const flaky = !failed && item.kind === "e2e" && rand() < 0.025
      observations.push({
        commit,
        at,
        target: item.target,
        project: item.project,
        files,
        attempts: failed ? [false, false] : flaky ? [false, true] : [true],
        failed,
        flaky,
        durationMs: item.baseDurMs,
        graphDistance: distance,
        testCount: item.kind === "unit" ? 24 : item.kind === "integration" ? 12 : 6,
        changedLines: isDocsOnly ? 8 : isConfigBreak ? 25 : 42,
        rule: item.kind,
        tags: item.mandatory ? ["security"] : [item.kind],
        mandatory: item.mandatory,
        repository: "controlled/monorepo-benchmark",
        ecosystem: "typescript"
      })
    }
  }
  return observations
}

/**
 * Evaluate a 6-feature legacy-equivalent cold baseline on the exact same holdout
 * to measure the lift from 34-feature GBDT + Bayesian co-failure + risk-density.
 */
function evaluateLegacySixFeatureBaseline(observations, holdoutFraction) {
  const byCommit = new Map()
  for (const obs of observations) {
    const list = byCommit.get(obs.commit)
    if (list === undefined) byCommit.set(obs.commit, [obs])
    else list.push(obs)
  }
  const commits = [...byCommit.entries()].sort((a, b) => a[1][0].at - b[1][0].at)
  const split = Math.floor(commits.length * (1 - holdoutFraction))
  const holdout = commits.slice(split)
  const targetHist = new Map()
  for (const [, items] of commits.slice(0, split)) {
    for (const o of items) {
      const h = targetHist.get(o.target) ?? { runs: 0, fails: 0 }
      h.runs += 1
      if (o.failed) h.fails += 1
      targetHist.set(o.target, h)
    }
  }
  const scored = []
  for (const [commit, items] of holdout) {
    for (const o of items) {
      const h = targetHist.get(o.target) ?? { runs: 0, fails: 0 }
      const rate = h.runs === 0 ? 0 : h.fails / h.runs
      const vec = vectorFromLegacyFeatures(o.target, {
        project: o.project,
        extensions: [...new Set(o.files.map((f) => (f.includes(".") ? f.slice(f.lastIndexOf(".")) : "(none)")))],
        graphDistance: o.graphDistance,
        testCount: o.testCount ?? 0,
        failureRates: { d7: rate, d14: rate, d28: rate, d56: rate },
        fileChanges: { d3: 0, d14: 0, d56: 0 }
      })
      const prob = 1 / (1 + Math.exp(-structuralPrior(vec).logOdds))
      scored.push({ commit, target: o.target, prob, failed: o.failed, durationMs: o.durationMs })
    }
    for (const o of items) {
      const h = targetHist.get(o.target) ?? { runs: 0, fails: 0 }
      h.runs += 1
      if (o.failed) h.fails += 1
      targetHist.set(o.target, h)
    }
  }
  scored.sort((a, b) => b.prob - a.prob)
  const totalFails = scored.filter((s) => s.failed).length
  let caught = 0
  let weeklySelectionRate = 1
  for (let i = 0; i < scored.length; i++) {
    if (scored[i].failed) caught += 1
    if (caught / totalFails >= 0.9) {
      weeklySelectionRate = (i + 1) / scored.length
      break
    }
  }
  return {
    weeklySelectionRateAt90Recall: Number(weeklySelectionRate.toFixed(4)),
    weeklyPointEstimateWithinTarget: weeklySelectionRate < 0.3
  }
}

function measureLatencyScaling(model) {
  const index = HistoryIndex.fromSummary(model.history)
  const results = []
  for (const targetCount of [50, 200, 500, 1000, 5000]) {
    const candidates = Array.from({ length: targetCount }, (_, i) => ({
      target: `//packages/pkg-${String(i % 20).padStart(2, "0")}:target-${i}`,
      project: `packages/pkg-${String(i % 20).padStart(2, "0")}`,
      graphDistance: i % 10 === 0 ? 0 : i % 3 === 0 ? 1 : -1,
      expectedDurationMs: 1000 + (i % 15) * 800
    }))
    const change = {
      commit: `scale-${targetCount}`,
      at: model.receipt.trainingCutoffAt + 60_000,
      files: ["packages/pkg-00/src/module_0.ts", "packages/pkg-00/src/module_1.ts"],
      candidates
    }
    const trials = targetCount >= 5000 ? 15 : 40
    const samples = []
    for (let t = 0; t < trials; t++) {
      const t0 = performance.now()
      planChange(change, model, { stage: "pr", mode: "select", index })
      samples.push(performance.now() - t0)
    }
    results.push({
      targetsPerChange: targetCount,
      p50Ms: Number(percentile(samples, 0.5).toFixed(3)),
      p95Ms: Number(percentile(samples, 0.95).toFixed(3)),
      p99Ms: Number(percentile(samples, 0.99).toFixed(3))
    })
  }
  return results
}

function measureDriftDetection(model) {
  const now = model.receipt.trainingCutoffAt + 2 * 3_600_000
  const digest = model.receipt.modelDigest
  const healthyVerifications = Array.from({ length: 50 }, (_, i) => ({
    commit: `ok-${i}`,
    at: now - 30 * 60_000,
    target: "//packages/pkg-00:unit",
    stage: "pr",
    modelDigest: digest,
    fullVerification: true,
    probability: i === 0 ? 0.92 : 0.005,
    shadowDecision: i === 0 ? "run" : "skip",
    failed: i === 0,
    flaky: false
  }))
  const healthyDrift = evaluateDrift(model, healthyVerifications, "pr", now)
  const healthyPlan = planChange(
    {
      commit: "healthy-no-live-skip",
      at: now,
      files: ["packages/pkg-00/src/module_0.ts"],
      candidates: [{ target: "//packages/pkg-01:e2e", project: "packages/pkg-01", graphDistance: -1 }]
    },
    model,
    { stage: "pr", mode: "select", drift: healthyDrift }
  )
  const shiftedStart = performance.now()
  const recallDrift = evaluateDrift(
    model,
    [
      ...healthyVerifications,
      {
        commit: "regression-1",
        at: now - 5 * 60_000,
        target: "//packages/pkg-07:integration",
        stage: "pr",
        modelDigest: digest,
        fullVerification: true,
        probability: 0.008,
        shadowDecision: "skip",
        failed: true,
        flaky: false
      }
    ],
    "pr",
    now
  )
  const driftDetectLatencyMs = performance.now() - shiftedStart
  const failOpenPlan = planChange(
    {
      commit: "after-drift",
      at: now,
      files: ["packages/pkg-00/src/module_0.ts"],
      candidates: [{ target: "//packages/pkg-01:e2e", project: "packages/pkg-01", graphDistance: -1 }]
    },
    model,
    { stage: "pr", mode: "select", drift: recallDrift }
  )
  return {
    healthyDriftStatus: healthyDrift.status,
    liveSkippingDisabledEvenWhenHealthy: healthyPlan.effectiveMode === "shadow" &&
      healthyPlan.skippedTargets.length === 0 &&
      healthyPlan.estimatedComputeSavedFraction === 0,
    driftStatus: recallDrift.status,
    detectionWindowHours: recallDrift.windowHours,
    detectionComputeMs: Number(driftDetectLatencyMs.toFixed(3)),
    automaticFailOpenToShadow: failOpenPlan.effectiveMode === "shadow" && failOpenPlan.skippedTargets.length === 0
  }
}

// Execute all measurements
const realLocal = measureRealLocalWorkspace()

const obsSmall = generateControlledMonorepoDataset({ commits: 250, targetsPerCommit: 40, daysSpan: 35, seed: 20261214 })
const obsLarge = generateControlledMonorepoDataset({ commits: 1500, targetsPerCommit: 50, daysSpan: 45, seed: 20261214 })

const tEvalStart = performance.now()
const reportLarge = evaluateChronological(obsLarge, {
  repository: "controlled/monorepo-75k",
  ecosystem: "typescript",
  provenance: "controlled-synthetic",
  holdoutFraction: 0.25,
  config: defaultPredictiveConfig
})
const fullEvalMs = performance.now() - tEvalStart
const coldStartCurve = evaluateColdStartCurve(obsLarge, defaultPredictiveConfig)
const legacyBaseline = evaluateLegacySixFeatureBaseline(obsLarge, 0.25)

const tSmallTrain = performance.now()
const modelSmall = trainPredictiveModel(obsSmall, defaultPredictiveConfig)
const smallTrainMs = performance.now() - tSmallTrain

const trainedForScale = trainPredictiveModel(obsLarge.slice(0, 50_000), defaultPredictiveConfig)
const latencyScaling = measureLatencyScaling(trainedForScale)
const driftCheck = measureDriftDetection(trainedForScale)
const evidenceAudit = auditEvidence([reportLarge])

// Verify bit-for-bit reproducibility of model training and predictions
const modelA = trainPredictiveModel(obsSmall, defaultPredictiveConfig, { seed: 20261214 })
const modelB = trainPredictiveModel(obsSmall, defaultPredictiveConfig, { seed: 20261214 })
const idx = HistoryIndex.fromSummary(modelA.history)
const sampleChange = {
  commit: "repro-1",
  at: modelA.receipt.trainingCutoffAt + 1000,
  files: ["packages/pkg-00/src/module_0.ts"],
  candidates: [{ target: "//packages/pkg-00:unit", project: "packages/pkg-00", graphDistance: 0 }]
}
const vecA = idx.extract(sampleChange, sampleChange.candidates[0])
const reproducible = modelA.receipt.modelDigest === modelB.receipt.modelDigest &&
  predictVector(modelA, vecA).probability === predictVector(modelB, vecA).probability

const output = {
  generatedAt: new Date().toISOString(),
  seed: 20261214,
  reproducible,
  realLocalWorkspace: realLocal,
  controlledEngineeringBenchmarks: {
    provenance: "controlled-synthetic",
    disclaimer:
      "Controlled synthetic monorepo stress benchmark using pre-holdout frozen cutoffs and an independent-worker offline simulation model; NOT realized runner billing or production multi-repo proof.",
    simulationAssumptions: reportLarge.simulationAssumptions,
    trainingAndReportThroughput: {
      obs10kTrainMs: Number(smallTrainMs.toFixed(1)),
      obs75kTrainMs: Number(reportLarge.latency.trainMs.toFixed(1)),
      obs75kFullChronologicalReportMs: Number(fullEvalMs.toFixed(1)),
      under15MinReportGoal: fullEvalMs < 15 * 60 * 1000
    },
    latencyScaling,
    legacySixFeatureBaseline: legacyBaseline,
    predictive75kHoldoutSimulation: {
      totalChanges: reportLarge.totalChanges,
      totalObservations: reportLarge.totalObservations,
      holdoutChanges: reportLarge.holdoutChanges,
      holdoutGenuineFailingChanges: reportLarge.holdoutGenuineFailingChanges,
      holdoutGenuineFailures: reportLarge.holdoutGenuineFailures,
      holdoutFlakyObservations: reportLarge.holdoutFlakyObservations,
      weeklyCheck: reportLarge.weeklyCheck,
      facebookParity: reportLarge.facebookParity,
      latency: reportLarge.latency,
      stages: reportLarge.stages,
      curve: reportLarge.curve,
      coldStartCurve
    },
    driftDetection: driftCheck
  },
  honestEvidenceAudit: {
    productionSkippingAllowed: evidenceAudit.productionSkippingAllowed,
    zeroCriticalSkips: evidenceAudit.zeroCriticalSkips,
    allRealProductionProvenance: evidenceAudit.allRealProductionProvenance,
    supportedClaims: evidenceAudit.supportedClaims,
    unsupportedClaims: evidenceAudit.unsupportedClaims,
    blockers: evidenceAudit.blockers
  }
}

process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
