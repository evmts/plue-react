import { describe, expect, it } from "vitest"
import { trainPredictiveModel } from "../../src/predictive/Calibrate.ts"
import type { PendingChange, PredictiveObservation } from "../../src/predictive/Contract.ts"
import { HistoryIndex } from "../../src/predictive/Features.ts"
import { defaultTrainOptions, evaluateEnsemble, modelDigestOf, trainGbdt } from "../../src/predictive/Gbdt.ts"
import { planChange } from "../../src/predictive/Policy.ts"
import { structuralPrior } from "../../src/predictive/Prior.ts"
import { defaultPredictiveConfig } from "../../src/predictive/Rules.ts"
import {
  DAY_MS,
  FEATURE_COUNT,
  FI,
  isDocsTarget,
  matrixFamilyOf,
  surfaceAffinityOf,
  targetKindPrior,
  tokenizePath
} from "../../src/predictive/Signals.ts"

const makeObs = (overrides: Partial<PredictiveObservation> = {}): PredictiveObservation => ({
  commit: "c1",
  at: 1_700_000_000_000,
  target: "//pkg/a:unit",
  project: "pkg/a",
  files: ["pkg/a/src/mod.ts"],
  attempts: [true],
  failed: false,
  flaky: false,
  durationMs: 1000,
  graphDistance: 0,
  ...overrides
})

describe("Predictive CI engine overhaul (Lane A)", () => {
  it("normalizes matrix families, plural tokens, utility priors and surface affinity", () => {
    expect(isDocsTarget("//:test-documentation")).toBe(true)
    expect(targetKindPrior("//:test-documentation")).toBe(0.2)
    expect(targetKindPrior("//:test-browser")).toBe(0.75)
    expect(targetKindPrior("//:types-tests-ts-6.0")).toBe(0.65)
    expect(targetKindPrior("//:size")).toBe(0.65)
    expect(targetKindPrior("//:smoke-deploy")).toBe(0.6)
    expect(targetKindPrior("//:preview")).toBe(0.2)
    expect(targetKindPrior("//:publish-preview-release")).toBe(0.2)
    expect(targetKindPrior("//:image-playwright-deps")).toBe(0.2)
    expect(targetKindPrior("//:diff")).toBe(0.2)
    expect(targetKindPrior("//:merge-reports")).toBe(0.2)

    expect(tokenizePath("packages/browsers/src/libraries/specs/Class.ts")).toContain("browser")
    expect(tokenizePath("packages/browsers/src/libraries/specs/Class.ts")).toContain("library")
    expect(tokenizePath("packages/browsers/src/libraries/specs/Class.ts")).toContain("class")
    expect(tokenizePath("packages/browsers/src/libraries/specs/Class.ts")).not.toContain("spec")

    expect(matrixFamilyOf("//:test-e2e-node-22-ubuntu-latest")).toBe("//:test-e2e-ubuntu")
    expect(matrixFamilyOf("//:test-e2e-node-24-ubuntu-latest")).toBe("//:test-e2e-ubuntu")
    expect(matrixFamilyOf("//:test-e2e-node-24-macos-latest")).toBe("//:test-e2e-macos")
    expect(matrixFamilyOf("//:verify-/-types-5.6.3")).toBe("//:verify-/-types")
    expect(matrixFamilyOf("//:verify-/-types-6.0.3-latest")).toBe("//:verify-/-types")
    expect(matrixFamilyOf("//:types-tests-ts-5.9")).toBe("//:types-tests")
    expect(matrixFamilyOf("//:types-tests-ts-6.0")).toBe("//:types-tests")
    expect(matrixFamilyOf("//:test-bun-effect/ui")).toBe("//:test-effect/ui")
    expect(matrixFamilyOf("//:test-deno-effect/ui")).toBe("//:test-effect/ui")
    expect(matrixFamilyOf("//:test-node-effect/ui-flush-queued")).toBe("//:test-effect/ui")
    expect(matrixFamilyOf("//:verify-/-test-1-4")).toBe("//:verify-/-test")
    expect(matrixFamilyOf("//:verify-/-test-local-tempo-t13-2-3")).toBe("//:verify-/-test-local-tempo")
    expect(matrixFamilyOf("//:test-flush-true")).toBe("//:test")
    expect(matrixFamilyOf("//:test-flush-false")).toBe("//:test")
    expect(matrixFamilyOf("//:es-2024-2020")).toBe("//:es-2024-2020")
    expect(matrixFamilyOf("//:foo-5-2")).toBe("//:foo-5-2")

    expect(surfaceAffinityOf([], "//:test-browser")).toBe(0)
    expect(surfaceAffinityOf(["packages/effect/src/ui/kit/Dialog.ts"], "//:test-browser")).toBe(1)
    expect(surfaceAffinityOf(["packages/effect/src/ui/kit/Dialog.ts"], "//:verify-/-rust")).toBe(0)
    expect(surfaceAffinityOf(["langs/rust/src/lib.rs"], "//:verify-/-rust")).toBe(1)
    expect(surfaceAffinityOf(["langs/zig/build.zig"], "//:verify-/-zig")).toBe(1)
    expect(surfaceAffinityOf(["langs/python/pyproject.toml"], "//:verify-/-python")).toBe(1)
    expect(surfaceAffinityOf(["cmd/main.go"], "//:test-golang")).toBe(1)
    expect(surfaceAffinityOf(["native/core.cpp"], "//:native-ffi")).toBe(1)
    expect(surfaceAffinityOf(["scripts/windows/setup.ps1"], "//:verify-/-windows")).toBe(1)
    expect(surfaceAffinityOf(["scripts/macos/sign.sh"], "//:test-macos")).toBe(1)

    const surfVec = new Float64Array(FEATURE_COUNT)
    surfVec[FI.surfaceAffinity] = 1
    expect(structuralPrior(surfVec).contributions[FI.surfaceAffinity]).toBeGreaterThan(0)
  })

  it("excludes duration/novelty/prior-fail splits and enforces monotone constraints in GBDT", () => {
    // Only duration, novelty and priorTargetFailed differ between positives and negatives -> must train 0 trees
    const memVectors: Array<Float64Array> = []
    const memLabels = new Uint8Array(80)
    for (let i = 0; i < 80; i++) {
      const v = new Float64Array(FEATURE_COUNT)
      const isFail = i % 2 === 0
      memLabels[i] = isFail ? 1 : 0
      v[FI.targetDurationLog] = isFail ? 1.5 : 5.5
      v[FI.targetNovelty] = isFail ? 0.1 : 0.9
      v[FI.priorTargetFailed] = isFail ? 1 : 0
      memVectors.push(v)
    }
    const memFitted = trainGbdt(memVectors, memLabels, { ...defaultTrainOptions, numTrees: 10, seed: 7 })
    expect(memFitted.trees).toEqual([])

    // Anti-correlated +1 feature (tokenOverlapDice) must never invert in monotone trees
    const invVectors: Array<Float64Array> = []
    const invLabels = new Uint8Array(80)
    for (let i = 0; i < 80; i++) {
      const v = new Float64Array(FEATURE_COUNT)
      const isFail = i % 2 === 0
      invLabels[i] = isFail ? 1 : 0
      v[FI.tokenOverlapDice] = isFail ? 0.0 : 1.0
      v[FI.graphDistanceNorm] = isFail ? 1.0 : 0.0
      invVectors.push(v)
    }
    const invFitted = trainGbdt(invVectors, invLabels, { ...defaultTrainOptions, numTrees: 10, seed: 11 })
    expect(invFitted.trees).toEqual([])

    // Monotone-aligned features (+1 tokenOverlapDice, -1 graphDistanceNorm) train cleanly and respect direction
    const alignedVectors: Array<Float64Array> = []
    const alignedLabels = new Uint8Array(120)
    const sampleWeights = new Float64Array(120).fill(1)
    for (let i = 0; i < 120; i++) {
      const v = new Float64Array(FEATURE_COUNT)
      const isFail = i % 3 === 0
      alignedLabels[i] = isFail ? 1 : 0
      v[FI.tokenOverlapDice] = isFail ? 0.8 : 0.05
      v[FI.graphDistanceNorm] = isFail ? 0.1 : 0.9
      v[FI.targetKindPrior] = isFail ? 0.75 : 0.2
      sampleWeights[i] = isFail ? 0.5 : 1
      alignedVectors.push(v)
    }
    const aligned = trainGbdt(
      alignedVectors,
      alignedLabels,
      { ...defaultTrainOptions, numTrees: 12, seed: 19 },
      sampleWeights
    )
    expect(aligned.trees.length).toBeGreaterThan(0)
    const low = new Float64Array(FEATURE_COUNT)
    low[FI.tokenOverlapDice] = 0.05
    low[FI.graphDistanceNorm] = 0.9
    low[FI.targetKindPrior] = 0.2
    const high = new Float64Array(FEATURE_COUNT)
    high[FI.tokenOverlapDice] = 0.8
    high[FI.graphDistanceNorm] = 0.1
    high[FI.targetKindPrior] = 0.75
    expect(evaluateEnsemble(aligned.baseLogOdds, aligned.trees, 1, high).rawLogOdds)
      .toBeGreaterThan(evaluateEnsemble(aligned.baseLogOdds, aligned.trees, 1, low).rawLogOdds)
  })

  it("tracks causal pass->fail transitions, duration MAD, decayed risk, co-failures and demotes preexisting-red monoliths", () => {
    const index = new HistoryIndex()
    const t0 = 1_700_000_000_000

    // Chronic monolith fails repeatedly; newly-red candidate passes then fails occasionally
    for (let r = 0; r < 10; r++) {
      const at = t0 + r * DAY_MS
      const commit = `run-${r}`
      index.observe(makeObs({
        commit,
        runId: commit,
        at,
        target: "//:chronic-monolith",
        attempts: [false],
        failed: true,
        durationMs: 2_000_000 + (r % 2 === 0 ? 200_000 : -200_000)
      }))
      const newlyFail = r === 4 || r === 6
      index.observe(makeObs({
        commit,
        runId: commit,
        at,
        target: "//:newly-red-candidate",
        attempts: newlyFail ? [false] : [true],
        failed: newlyFail,
        durationMs: 50_000
      }))
      const peerFail = r === 4 || r === 6
      index.observe(makeObs({
        commit,
        runId: commit,
        at,
        target: "//:correlated-peer",
        attempts: peerFail ? [false] : [true],
        failed: peerFail,
        durationMs: 50_000
      }))
    }

    expect(index.priorFailStreak("//:chronic-monolith")).toBe(10)
    expect(index.priorFailStreak("//:newly-red-candidate")).toBe(0)
    expect(index.expectedDurationMadMs("//:chronic-monolith")).toBeGreaterThan(0)
    expect(index.expectedDurationMadMs("//:unseen")).toBe(0)
    expect(index.coFailureDiscount("//:newly-red-candidate", "//:newly-red-candidate")).toBe(0)
    expect(index.coFailureDiscount("//:newly-red-candidate", "//:correlated-peer")).toBeGreaterThan(0)
    expect(index.coFailureDiscount("//:newly-red-candidate", "//:correlated-peer")).toBeLessThanOrEqual(0.5)

    // Roundtrip through summary preserves transitions, MAD and coFailPairs
    const loaded = HistoryIndex.fromSummary(index.toSummary())
    expect(loaded.expectedDurationMadMs("//:chronic-monolith")).toBeCloseTo(
      index.expectedDurationMadMs("//:chronic-monolith"),
      4
    )
    expect(loaded.coFailureDiscount("//:newly-red-candidate", "//:correlated-peer")).toBeCloseTo(
      index.coFailureDiscount("//:newly-red-candidate", "//:correlated-peer"),
      6
    )

    const change: PendingChange = {
      commit: "head",
      at: t0 + 11 * DAY_MS,
      files: ["pkg/a/src/mod.ts"],
      candidates: [
        { target: "//:chronic-monolith", project: "pkg/a", graphDistance: 0 },
        { target: "//:newly-red-candidate", project: "pkg/a", graphDistance: 0 },
        { target: "//:clean-other", project: "pkg/b", graphDistance: -1, expectedDurationMs: 60_000 }
      ]
    }
    const vecChronic = loaded.extract(change, change.candidates[0]!)
    const vecFresh = loaded.extract(change, change.candidates[1]!)
    expect(vecChronic[FI.priorTargetFailed]).toBe(1)
    expect(vecFresh[FI.priorTargetFailed]).toBe(0)
    expect(vecFresh[FI.targetTransitionRate]).toBeGreaterThan(0)

    // Chronic monolith is demoted behind the clean-prior candidate in dispatch order, never skipped
    const plan = planChange(change, undefined, { stage: "pr", mode: "prioritize", index: loaded, parallelRunners: 1 })
    expect(plan.priorityOrder[0]).toBe("//:newly-red-candidate")
    expect(plan.skippedTargets).toEqual([])

    // Exercise bounded runFails ring eviction (>512 failing runs), maxPairEntries cap and missing coFailPairs summary
    const bounded = new HistoryIndex({ maxPairEntries: 1 })
    for (let i = 0; i < 515; i++) {
      bounded.observe(
        makeObs({ commit: `bf-${i}`, at: t0 + i * 1000, target: "//:t1", attempts: [false], failed: true })
      )
    }
    bounded.observe(makeObs({ commit: "bf-514", at: t0 + 514_000, target: "//:t2", attempts: [false], failed: true }))
    bounded.observe(makeObs({ commit: "bf-514", at: t0 + 514_000, target: "//:t3", attempts: [false], failed: true }))
    const rawSummary = bounded.toSummary()
    const legacySummary = {
      ...rawSummary,
      targets: {
        "//:legacy-empty": {
          runs: 1,
          fails: 0,
          flakes: 0,
          streak: 0,
          lastAt: t0,
          lastFailAt: 0,
          decayedRuns: 0,
          decayedFails: 0,
          durationEmaMs: 1000,
          recent: []
        },
        "//:legacy-recent": {
          runs: 1,
          fails: 1,
          flakes: 0,
          streak: 1,
          lastAt: t0,
          lastFailAt: t0,
          decayedRuns: 1,
          decayedFails: 1,
          durationEmaMs: 1000,
          recent: [[t0, 1] as const]
        }
      },
      coFailPairs: undefined
    }
    const legacyLoaded = HistoryIndex.fromSummary(legacySummary)
    expect(legacyLoaded.coFailureDiscount("//:t1", "//:t2")).toBe(0)
    expect(legacyLoaded.schedulingRisk("//:legacy-empty", t0 + DAY_MS, 0.5)).toBeLessThan(0.5)
    const orphanCoFail = HistoryIndex.fromSummary({
      ...rawSummary,
      targets: {},
      coFailPairs: { "//:a\u0000//:b": 2 }
    })
    expect(orphanCoFail.coFailureDiscount("//:a", "//:b")).toBeCloseTo(0.5, 6)
  })

  it("handles per-observation straddle barriers, diffUnknown exclusion, OOF fallback and validation-gated fail-open", () => {
    const start = 1_700_000_000_000
    const obs: Array<PredictiveObservation> = []
    // 10 runs: fit=[0..5], cal=[6..7], val=[8..9]
    // On run 7 (cal), fast failing job finishes BEFORE run 8 starts while slow passing job straddles run 8!
    for (let r = 0; r < 10; r++) {
      const at = start + r * 3_600_000
      const isStraddleCal = r === 7
      const isVal = r >= 8
      obs.push(
        makeObs({
          commit: `c-${r}`,
          runId: `r-${r}`,
          at,
          completedAt: at + 60_000,
          target: "//pkg/a:fast",
          project: "pkg/a",
          files: ["pkg/a/src/a.ts"],
          attempts: isStraddleCal || r === 1 || r === 3 ? [false] : [true],
          failed: isStraddleCal || r === 1 || r === 3,
          durationMs: 60_000,
          ...(r === 6 ? { diffUnknown: true } : {})
        }),
        makeObs({
          commit: `c-${r}`,
          runId: `r-${r}`,
          at,
          // Slow passing job finishes 10 minutes AFTER run 8 starts!
          completedAt: isStraddleCal ? at + 4_200_000 : at + 600_000,
          target: "//pkg/b:slow",
          project: "pkg/b",
          files: ["pkg/a/src/a.ts"],
          attempts: isVal && r === 9 ? [false] : [true],
          failed: isVal && r === 9,
          durationMs: 600_000,
          graphDistance: -1
        })
      )
    }

    const model = trainPredictiveModel(obs, defaultPredictiveConfig, { seed: 42 })
    // Because cal had < 3 failing changes (and val failed on //pkg/b:slow), PR stage must fail open!
    expect(model.stageCalibrations.pr.scoreCutoff).toBe(0)
    expect(model.stageCalibrations.pr.densityCutoff).toBe(0)
    expect(model.stageCalibrations.pr.countCutoff).toBe(0)
    expect(model.stageCalibrations.pr.meetsStageBar).toBe(false)

    // Defensive Policy.ts fail-open even if a model artifact carries non-zero cutoffs with failed val recall
    const brokenValModel = {
      ...model,
      stageCalibrations: {
        ...model.stageCalibrations,
        pr: {
          ...model.stageCalibrations.pr,
          scoreCutoff: 0.9,
          densityCutoff: 0,
          countCutoff: 0,
          calibrationFailures: 1,
          calibrationChangeRecall: 0
        }
      }
    }
    const resigned = {
      ...brokenValModel,
      receipt: { ...brokenValModel.receipt, modelDigest: modelDigestOf(brokenValModel) }
    }
    const plan = planChange(
      {
        commit: "head",
        at: start + 20 * 3_600_000,
        files: ["docs/readme.md"],
        candidates: [
          { target: "//pkg/a:fast", project: "pkg/a", graphDistance: -1 },
          { target: "//pkg/b:slow", project: "pkg/b", graphDistance: -1 }
        ]
      },
      resigned,
      { stage: "pr", mode: "shadow" }
    )
    expect(plan.shadowWouldSkipTargets).toEqual([])

    // OOF fallback when cal has 0 failures while fit had failures
    const oofObs = obs.map((o) => o.commit === "c-7" ? { ...o, attempts: [true], failed: false } : o)
    const oofModel = trainPredictiveModel(oofObs, defaultPredictiveConfig, { seed: 42 })
    expect(oofModel.receipt.trainingChanges).toBe(10)
  })

  it("breaks urgent duration ties by risk order after mandatory dispatch", () => {
    const job = (name: string, expectedDurationMs: number, mandatory = false) => ({
      target: "//pkg:" + name,
      project: "pkg",
      graphDistance: -1,
      expectedDurationMs,
      mandatory
    })
    const candidates = [
      job("zulu", 40_000),
      job("quick", 4_000),
      job("bravo", 4_000),
      job("alpha", 40_000),
      job("gate", 1_000, true)
    ]
    // Three runners admit one urgent promotion in the first wave. Alpha
    // and zulu have the same guard, so the earlier risk-order entry wins.
    for (const jobs of [candidates, [...candidates].reverse()]) {
      const plan = planChange(
        { commit: "ties", at: 1_700_000_000_000, files: [], candidates: jobs },
        undefined,
        { stage: "pr", mode: "prioritize", parallelRunners: 3 }
      )
      expect(plan.priorityOrder.slice(0, 3)).toEqual(["//pkg:gate", "//pkg:bravo", "//pkg:alpha"])
      expect(new Set(plan.priorityOrder)).toEqual(new Set(jobs.map((item) => item.target)))
      expect(plan.priorityOrder).toHaveLength(jobs.length)
    }
  })

  it("promotes urgent stragglers via SGRD without displacing Rank #1 fast-fail and handles multi-hop DAG + numeric shards", () => {
    // SGRD test: 1 dominant 1000s low-risk straggler + 5 fast checks on 2 workers
    const change: PendingChange = {
      commit: "sgrd-1",
      at: 1_700_000_000_000,
      files: ["pkg/fast/src/app.ts"],
      candidates: [
        { target: "//pkg/fast:unit", project: "pkg/fast", graphDistance: 0, expectedDurationMs: 5_000 },
        { target: "//pkg/other:test-server-1", project: "pkg/other", graphDistance: -1, expectedDurationMs: 10_000 },
        { target: "//pkg/other:test-server-2", project: "pkg/other", graphDistance: -1, expectedDurationMs: 10_000 },
        { target: "//pkg/other:test-server-3", project: "pkg/other", graphDistance: -1, expectedDurationMs: 10_000 },
        { target: "//pkg/other:check-a", project: "pkg/other", graphDistance: -1, expectedDurationMs: 15_000 },
        { target: "//pkg/other:giant-e2e", project: "pkg/other", graphDistance: -1, expectedDurationMs: 1_000_000 }
      ]
    }
    const plan = planChange(change, undefined, { stage: "pr", mode: "prioritize", parallelRunners: 2 })
    // Rank #1 stays the high-risk fast check (preserving W=1 TTFF), while giant-e2e launches at t=0 in slot #2!
    expect(plan.priorityOrder[0]).toBe("//pkg/fast:unit")
    expect(plan.priorityOrder[1]).toBe("//pkg/other:giant-e2e")

    // Multi-hop DAG promotion (root -> mid -> hotTest) promotes root ahead of unrelated
    const dagChange: PendingChange = {
      commit: "dag-hop",
      at: 1_700_000_000_000,
      files: ["pkg/leaf/src/x.ts"],
      candidates: [
        { target: "//pkg/unrelated:unit", project: "pkg/unrelated", graphDistance: -1, expectedDurationMs: 1000 },
        { target: "//pkg/root:lib", project: "pkg/root", graphDistance: -1, expectedDurationMs: 1000 },
        {
          target: "//pkg/mid:lib",
          project: "pkg/mid",
          graphDistance: -1,
          expectedDurationMs: 1000,
          dependencies: ["//pkg/root:lib"]
        },
        {
          target: "//pkg/leaf:unit",
          project: "pkg/leaf",
          graphDistance: 0,
          expectedDurationMs: 1000,
          dependencies: ["//pkg/mid:lib"]
        }
      ]
    }
    const dagPlan = planChange(dagChange, undefined, { stage: "pr", mode: "prioritize", parallelRunners: 1 })
    expect(dagPlan.priorityOrder.indexOf("//pkg/root:lib")).toBeLessThan(
      dagPlan.priorityOrder.indexOf("//pkg/unrelated:unit")
    )

    // Exercise >64 candidates (submodular cap) and all-mandatory SGRD path
    const manyCandidates = Array.from({ length: 68 }, (_, i) => ({
      target: `//pkg/m${i}:unit`,
      project: `pkg/m${i}`,
      graphDistance: -1,
      expectedDurationMs: 1000 + i * 100
    }))
    const manyPlan = planChange(
      { commit: "many", at: 1_700_000_000_000, files: ["pkg/m0/src/a.ts"], candidates: manyCandidates },
      undefined,
      { stage: "pr", mode: "prioritize", parallelRunners: 4 }
    )
    expect(manyPlan.priorityOrder).toHaveLength(68)

    const allMandatory = Array.from({ length: 5 }, (_, i) => ({
      target: `//pkg/sec${i}:security`,
      project: `pkg/sec${i}`,
      graphDistance: -1,
      mandatory: true,
      expectedDurationMs: 1000 + i * 500
    }))
    const mandPlan = planChange(
      { commit: "mand", at: 1_700_000_000_000, files: ["pkg/sec0/src/a.ts"], candidates: allMandatory },
      undefined,
      { stage: "pr", mode: "prioritize", parallelRunners: 2 }
    )
    expect(mandPlan.priorityOrder).toHaveLength(5)
  })
})
