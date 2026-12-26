import { describe, expect, it } from "vitest"
import { calibrateStage, evaluateEvidenceGate, trainPredictiveModel } from "../../src/predictive/Calibrate.ts"
import type { DecisionReasonCode, PendingChange, PredictiveObservation, Stage } from "../../src/predictive/Contract.ts"
import {
  type CalibrationSample,
  freezePolicyCutoffs,
  groupSamplesByRun,
  riskDensityOf,
  searchCutoffs,
  wilsonLower95
} from "../../src/predictive/Cutoffs.ts"
import {
  computeProspectiveShadowDays,
  evaluateDrift,
  populationStabilityIndex,
  type VerificationRecord
} from "../../src/predictive/Drift.ts"
import { modelDigestOf, type PredictiveModel } from "../../src/predictive/Gbdt.ts"
import { explainDecision, planChange, planChangeFailOpen } from "../../src/predictive/Policy.ts"
import { defaultPredictiveConfig } from "../../src/predictive/Rules.ts"
import { DAY_MS } from "../../src/predictive/Signals.ts"

const makeSeparableHistory = (commits: number, daysSpan = 40): Array<PredictiveObservation> => {
  const out: Array<PredictiveObservation> = []
  const start = 1_700_000_000_000
  const stepMs = commits > 1 ? Math.floor((daysSpan * DAY_MS) / (commits - 1)) : 0
  const pkgs = ["pkg/a", "pkg/b", "pkg/c", "pkg/d", "pkg/e", "pkg/f", "pkg/g", "pkg/h"]
  for (let c = 0; c < commits; c++) {
    const at = start + c * stepMs
    const commit = `commit-${String(c).padStart(4, "0")}`
    const activeIdx = c % pkgs.length
    const activePkg = pkgs[activeIdx]!
    const isFailure = c % 3 === 0
    const isFlaky = c % 7 === 1
    const files = [`${activePkg}/src/mod.ts`]
    for (let p = 0; p < pkgs.length; p++) {
      const pkg = pkgs[p]!
      const failed = isFailure && p === activeIdx
      const flaky = !failed && isFlaky && p === (activeIdx + 1) % pkgs.length
      out.push({
        commit,
        at: p === 0 ? at + 50 : at,
        target: `//${pkg}:unit`,
        project: pkg,
        files,
        attempts: failed ? [false, false] : flaky ? [false, true] : [true],
        failed,
        flaky,
        durationMs: p === activeIdx ? 800 : 4000,
        graphDistance: p === activeIdx ? 0 : 2,
        testCount: 10,
        changedLines: 15,
        authorHash: "dev1",
        rule: "unit",
        tags: p === 0 ? ["unit"] : [],
        mandatory: false,
        dependencyCount: 1,
        dependentCount: 2
      })
    }
  }
  return out
}

const resignModel = (model: PredictiveModel): PredictiveModel => {
  const digest = modelDigestOf(model)
  return { ...model, receipt: { ...model.receipt, modelDigest: digest } }
}

describe("Predictive CI 3-way calibration, drift monitoring and zero-live-skip policy", () => {
  it("excludes unfinished fitting runs at the calibration boundary", () => {
    const rows = makeSeparableHistory(10, 0)
    const overlapping = trainPredictiveModel(rows)
    expect(overlapping.baseLogOdds).toBe(-4)
    expect(overlapping.trees).toEqual([])
    expect(trainPredictiveModel(makeSeparableHistory(10)).baseLogOdds).not.toBe(-4)
  })

  it("computes Wilson 95% lower bounds and risk density accurately", () => {
    expect(wilsonLower95(0, 10)).toBe(0)
    expect(wilsonLower95(10, 0)).toBe(0)
    expect(wilsonLower95(94, 94)).toBeGreaterThan(0.97)
    expect(wilsonLower95(94, 94)).toBeLessThan(0.976)
    expect(riskDensityOf(0.5, 4000, 0)).toBe(0.5)
    expect(riskDensityOf(0.5, 4000, 0.5)).toBeCloseTo(0.25, 6)
    expect(riskDensityOf(0.5, 100, 1)).toBeCloseTo(1, 6)
  })

  it("calibrates release, zero-failure, density-cutoff and 3-way frozen policy cutoffs without granting eligibility", () => {
    const emptyCal = calibrateStage("pr", [])
    expect(emptyCal.scoreCutoff).toBe(0)
    expect(emptyCal.meetsStageBar).toBe(false)

    const releaseCal = calibrateStage("release", [
      {
        runKey: "c1",
        commit: "c1",
        target: "//a:unit",
        probability: 0.9,
        estimatedDurationMs: 500,
        actualDurationMs: 500,
        failed: true,
        flaky: false,
        mandatory: false
      }
    ])
    expect(releaseCal.scoreCutoff).toBe(0)
    expect(releaseCal.meetsStageBar).toBe(true)

    const zeroProbFail = calibrateStage("agent", [
      {
        runKey: "z1",
        commit: "z1",
        target: "//a:zero",
        probability: 0,
        estimatedDurationMs: 500,
        actualDurationMs: 500,
        failed: true,
        flaky: false,
        mandatory: false
      },
      {
        runKey: "z1",
        commit: "z1",
        target: "//b:ok",
        probability: 0,
        estimatedDurationMs: 500,
        actualDurationMs: 500,
        failed: false,
        flaky: false,
        mandatory: false
      }
    ])
    expect(zeroProbFail.densityCutoff).toBe(0)

    // Wide density gap between two failures in the same run verifies testRecall gate when changeRecall is already 1.0
    const multiFailSamples: Array<CalibrationSample> = [
      {
        runKey: "mf1",
        commit: "mf1",
        target: "//a:fast-fail",
        probability: 0.95,
        estimatedDurationMs: 200,
        actualDurationMs: 200,
        failed: true,
        flaky: false,
        mandatory: false
      },
      {
        runKey: "mf1",
        commit: "mf1",
        target: "//b:slow-fail",
        probability: 0.15,
        estimatedDurationMs: 20_000,
        actualDurationMs: 20_000,
        failed: true,
        flaky: false,
        mandatory: false
      },
      {
        runKey: "mf1",
        commit: "mf1",
        target: "//c:safe",
        probability: 0.01,
        estimatedDurationMs: 50_000,
        actualDurationMs: 50_000,
        failed: false,
        flaky: false,
        mandatory: false
      }
    ]
    const multiCut = searchCutoffs(groupSamplesByRun(multiFailSamples), multiFailSamples, 0.99, 0.95, 0.4)
    expect(multiCut.densityCutoff).toBeLessThan(riskDensityOf(0.95, 200, 0.4))

    const samples: Array<CalibrationSample> = []
    for (let c = 0; c < 210; c++) {
      const commit = `c-${c}`
      samples.push(
        {
          runKey: commit,
          commit,
          target: "//a:fast-fail-1",
          probability: 0.88,
          estimatedDurationMs: 500,
          actualDurationMs: 500,
          failed: true,
          flaky: false,
          mandatory: false
        },
        ...(c % 2 === 0
          ? [{
            runKey: commit,
            commit,
            target: "//a:fast-fail-2",
            probability: 0.86,
            estimatedDurationMs: 500,
            actualDurationMs: 500,
            failed: true,
            flaky: false,
            mandatory: false
          }]
          : []),
        {
          runKey: commit,
          commit,
          target: "//b:slow-safe",
          probability: 0.92,
          estimatedDurationMs: 60_000,
          actualDurationMs: 60_000,
          failed: false,
          flaky: false,
          mandatory: false
        },
        {
          runKey: commit,
          commit,
          target: "//c:safe",
          probability: 0.01,
          estimatedDurationMs: 5000,
          actualDurationMs: 5000,
          failed: false,
          flaky: false,
          mandatory: false
        },
        {
          runKey: commit,
          commit,
          target: "//d:zero",
          probability: 0,
          estimatedDurationMs: 2000,
          actualDurationMs: 2000,
          failed: false,
          flaky: false,
          mandatory: false
        },
        {
          runKey: commit,
          commit,
          target: "//e:sec",
          probability: 0.001,
          estimatedDurationMs: 500,
          actualDurationMs: 500,
          failed: false,
          flaky: false,
          mandatory: true
        }
      )
    }
    const prCal = calibrateStage("pr", samples, samples)
    expect(prCal.densityCutoff).toBeGreaterThan(0)
    expect(prCal.calibrationChangeRecall).toBe(1)
    expect(prCal.calibrationComputeFraction).toBeLessThan(0.25)

    // Historical training NEVER counts as shadow days and NEVER grants skip eligibility (P0-2)
    const emptyModel = trainPredictiveModel([])
    expect(emptyModel.evidence.weeklyPointEstimateWithinTarget).toBe(false)
    expect(emptyModel.evidence.shadowDaysObserved).toBe(0)
    expect(emptyModel.evidence.eligibleStages).toEqual([])
    expect(emptyModel.drift.status).toBe("insufficient-data")

    const smallModel = trainPredictiveModel(makeSeparableHistory(4, 1))
    expect(smallModel.receipt.trainingChanges).toBe(4)
    expect(smallModel.evidence.eligibleStages).toEqual([])

    const badSamples: Array<CalibrationSample> = Array.from({ length: 10 }, (_, i) => [
      {
        runKey: `b${i}`,
        commit: `b${i}`,
        target: "//a:fail",
        probability: 0.01,
        estimatedDurationMs: 1000,
        actualDurationMs: 1000,
        failed: true,
        flaky: false,
        mandatory: false
      },
      {
        runKey: `b${i}`,
        commit: `b${i}`,
        target: "//b:pass",
        probability: 0.95,
        estimatedDurationMs: 1000,
        actualDurationMs: 1000,
        failed: false,
        flaky: false,
        mandatory: false
      }
    ]).flat()
    const badFrozen = freezePolicyCutoffs(badSamples)
    const badGate = evaluateEvidenceGate(badSamples, badFrozen, "real-production-ci")
    expect(badGate.weeklyPointEstimateWithinTarget).toBe(false)
    expect(badGate.eligibleStages).toEqual([])
    expect(badGate.shadowDaysObserved).toBe(0)

    const goodSamples: Array<CalibrationSample> = []
    for (let i = 0; i < 40; i++) {
      const commit = `g${i}`
      goodSamples.push({
        runKey: commit,
        commit,
        target: "//a:fail",
        probability: 0.92,
        estimatedDurationMs: 1000,
        actualDurationMs: 1000,
        failed: true,
        flaky: false,
        mandatory: false
      })
      for (let j = 0; j < 9; j++) {
        goodSamples.push({
          runKey: commit,
          commit,
          target: `//safe${j}:unit`,
          probability: 0.005,
          estimatedDurationMs: 2000,
          actualDurationMs: 2000,
          failed: false,
          flaky: false,
          mandatory: false
        })
      }
    }
    const goodFrozen = freezePolicyCutoffs(goodSamples)
    const goodGate = evaluateEvidenceGate(goodSamples, goodFrozen, "real-local-workspace")
    expect(goodGate.weeklyPointEstimateWithinTarget).toBe(true)
    expect(goodGate.facebookPointEstimateWithinTarget).toBe(true)
    expect(goodGate.eligibleStages).toEqual([])
    expect(goodGate.shadowDaysObserved).toBe(0)
  })

  it("pins drift and prospective shadow days strictly to matching modelDigest, stage and fullVerification (P1-5)", () => {
    const model = trainPredictiveModel(makeSeparableHistory(60, 40), defaultPredictiveConfig, { numTrees: 8, seed: 7 })
    const digest = model.receipt.modelDigest
    const now = model.receipt.trainingCutoffAt + 3_600_000
    expect(populationStabilityIndex([0.5, 0.5], [0.5, 0.5])).toBeCloseTo(0, 6)

    // Mismatched modelDigest, stage or fullVerification=false are strictly ignored
    const ignoredRecords: Array<VerificationRecord> = [
      {
        commit: "i1",
        at: now - 5000,
        stage: "pr",
        modelDigest: "other-digest",
        fullVerification: true,
        target: "//pkg/a:unit",
        probability: 0.01,
        shadowDecision: "skip",
        failed: true,
        flaky: false
      },
      {
        commit: "i2",
        at: now - 5000,
        stage: "local",
        modelDigest: digest,
        fullVerification: true,
        target: "//pkg/a:unit",
        probability: 0.01,
        shadowDecision: "skip",
        failed: true,
        flaky: false
      },
      {
        commit: "i3",
        at: now - 5000,
        stage: "pr",
        modelDigest: digest,
        fullVerification: false,
        target: "//pkg/a:unit",
        probability: 0.01,
        shadowDecision: "skip",
        failed: true,
        flaky: false
      }
    ]
    expect(evaluateDrift(model, ignoredRecords, "pr", now).status).toBe("insufficient-data")
    expect(computeProspectiveShadowDays(ignoredRecords, digest, "pr")).toBe(0)

    const prospective: Array<VerificationRecord> = [
      {
        commit: "p1",
        at: now - 5 * DAY_MS,
        stage: "pr",
        modelDigest: digest,
        fullVerification: true,
        target: "//pkg/a:unit",
        probability: 0.1,
        shadowDecision: "run",
        failed: false,
        flaky: false
      },
      {
        commit: "p2",
        at: now - 2 * DAY_MS,
        stage: "pr",
        modelDigest: digest,
        fullVerification: true,
        target: "//pkg/a:unit",
        probability: 0.1,
        shadowDecision: "run",
        failed: false,
        flaky: false
      },
      {
        commit: "p3",
        at: now - 6 * DAY_MS,
        stage: "pr",
        modelDigest: digest,
        fullVerification: true,
        target: "//pkg/a:unit",
        probability: 0.1,
        shadowDecision: "run",
        failed: false,
        flaky: false
      }
    ]
    expect(computeProspectiveShadowDays(prospective, digest, "pr")).toBeCloseTo(4, 4)

    const coldModel = trainPredictiveModel([])
    expect(evaluateDrift(coldModel, [], "pr", now).status).toBe("insufficient-data")

    const stale = evaluateDrift(model, [], "pr", model.receipt.trainingCutoffAt + 200 * 3_600_000)
    expect(stale.status).toBe("stale")

    const staleWithFail = evaluateDrift(
      model,
      [{
        commit: "sf",
        at: model.receipt.trainingCutoffAt + 200 * 3_600_000 - 1000,
        stage: "pr",
        modelDigest: digest,
        fullVerification: true,
        target: "//a:t",
        probability: 0.9,
        shadowDecision: "run",
        failed: true,
        flaky: false
      }],
      "pr",
      model.receipt.trainingCutoffAt + 200 * 3_600_000
    )
    expect(staleWithFail.observedChangeRecall).toBe(1)

    const missed = { ...ignoredRecords[0]!, modelDigest: digest, at: now, runId: "first" }
    const caught = { ...missed, runId: "second", shadowDecision: "run" as const }
    for (const checks of [
      [missed, caught],
      [{ ...missed, runId: undefined, at: now - 1 }, { ...caught, runId: undefined }]
    ]) {
      const records = checks.flatMap((row) => [row, { ...row, target: "//:other", failed: false }])
      expect(evaluateDrift(model, records, "pr", now)).toMatchObject({
        observedChanges: 2, observedFailedChanges: 2, missedFailedChanges: 1, observedChangeRecall: 0.5,
        status: "drifted"
      })
    }

    const recallDrifted = evaluateDrift(
      model,
      [
        {
          commit: "v1",
          at: now - 1000,
          stage: "pr",
          modelDigest: digest,
          fullVerification: true,
          target: "//pkg/a:unit",
          probability: 0.01,
          shadowDecision: "skip",
          failed: true,
          flaky: false
        },
        {
          commit: "v1",
          at: now - 1000,
          stage: "pr",
          modelDigest: digest,
          fullVerification: true,
          target: "//pkg/b:unit",
          probability: 0.02,
          shadowDecision: "skip",
          failed: false,
          flaky: false
        }
      ],
      "pr",
      now
    )
    expect(recallDrifted.status).toBe("drifted")
    expect(recallDrifted.missedFailedChanges).toBe(1)

    const shiftedRecords: Array<VerificationRecord> = Array.from({ length: 25 }, (_, i) => ({
      commit: `s${i}`,
      at: now - 1000,
      stage: "pr",
      modelDigest: digest,
      fullVerification: true,
      target: "//pkg/a:unit",
      probability: 0.98,
      shadowDecision: "run",
      failed: false,
      flaky: false
    }))
    expect(evaluateDrift(model, shiftedRecords, "pr", now).status).toBe("drifted")
    expect(
      evaluateDrift(
        model,
        [
          ...shiftedRecords,
          {
            commit: "sf2",
            at: now - 1000,
            stage: "pr",
            modelDigest: digest,
            fullVerification: true,
            target: "//pkg/a:unit",
            probability: 0.95,
            shadowDecision: "run",
            failed: true,
            flaky: false
          }
        ],
        "pr",
        now
      ).observedChangeRecall
    ).toBe(1)

    const healthyBase = { ...model, calibrationHistogram: [0.04, 0, 0, 0, 0, 0, 0, 0, 0, 0.96], baselineBrier: 0.5 }
    const healthyRecords: Array<VerificationRecord> = [
      {
        commit: "h0",
        at: now - 1000,
        stage: "agent",
        modelDigest: digest,
        fullVerification: true,
        target: "//pkg/a:unit",
        probability: 0.02,
        shadowDecision: "skip",
        failed: true,
        flaky: false
      },
      ...Array.from({ length: 24 }, (_, i) => ({
        commit: `h${i + 1}`,
        at: now - 1000,
        stage: "agent" as const,
        modelDigest: digest,
        fullVerification: true,
        target: "//pkg/a:unit",
        probability: 0.9,
        shadowDecision: "run" as const,
        failed: true,
        flaky: false
      }))
    ]
    const healthy = evaluateDrift(healthyBase, healthyRecords, "agent", now)
    expect(healthy.status).toBe("healthy")
    expect(healthy.observedChangeRecall).toBeCloseTo(24 / 25, 6)

    const warnModel = { ...model, calibrationHistogram: [0.55, 0.45, 0, 0, 0, 0, 0, 0, 0, 0], baselineBrier: 0.5 }
    const warnRecords: Array<VerificationRecord> = Array.from({ length: 20 }, (_, i) => ({
      commit: `w${i}`,
      at: now - 1000,
      stage: "local",
      modelDigest: digest,
      fullVerification: true,
      target: "//pkg/a:unit",
      probability: i < 15 ? 0.05 : 0.15,
      shadowDecision: "run",
      failed: false,
      flaky: false
    }))
    expect(evaluateDrift(warnModel, warnRecords, "local", now).status).toBe("warning")
  })

  it("never performs live skips, escalates diff failures and covers every decision reason code", () => {
    // Include a consistently passing check to exercise counterfactual skips
    // alongside the protection for recently failing checks.
    const history = makeSeparableHistory(80, 40).map((item) =>
      item.target === "//pkg/g:unit" ? { ...item, failed: false, flaky: false, attempts: [true] } : item
    )
    const baseModel = trainPredictiveModel(history, defaultPredictiveConfig, {
      numTrees: 10,
      seed: 42
    })
    const healthyDrift = { ...baseModel.drift, status: "healthy" as const, reason: "healthy" }
    const uneligibleModel = resignModel({
      ...baseModel,
      drift: healthyDrift,
      evidence: { ...baseModel.evidence, eligibleStages: [], blockers: [] },
      stageCalibrations: {
        ...baseModel.stageCalibrations,
        local: { ...baseModel.stageCalibrations.local, scoreCutoff: 0.5, densityCutoff: 0, countCutoff: 1 },
        pr: { ...baseModel.stageCalibrations.pr, scoreCutoff: 1, densityCutoff: 0.05, countCutoff: 1 }
      }
    })
    const eligibleSigned = resignModel({
      ...uneligibleModel,
      evidence: { ...uneligibleModel.evidence, eligibleStages: ["agent", "local", "draft", "pr", "merge"] }
    })

    const change: PendingChange = {
      commit: "head-1",
      at: baseModel.receipt.trainingCutoffAt + 1000,
      files: ["pkg/a/src/mod.ts"],
      candidates: [
        { target: "//pkg/a:security", project: "pkg/a", graphDistance: 0 },
        { target: "//pkg/a:unit", project: "pkg/a", graphDistance: 0, expectedDurationMs: 500 },
        { target: "//pkg/brand-new:unit", project: "pkg/brand-new", graphDistance: 2, expectedDurationMs: 500 },
        { target: "//pkg/f:unit", project: "pkg/f", graphDistance: 2, expectedDurationMs: 5000 },
        { target: "//pkg/g:unit", project: "pkg/g", graphDistance: 2, expectedDurationMs: 5000 },
        { target: "//apps/other:unit", project: "apps/other", graphDistance: -1, expectedDurationMs: 5000 },
        { target: "//apps/other-2:unit", project: "apps/other-2", graphDistance: -1, expectedDurationMs: 5000 }
      ]
    }

    const seenReasons = new Set<DecisionReasonCode>()
    const collect = (plan: ReturnType<typeof planChange>) => {
      // Zero live skipping invariant across EVERY call!
      expect(plan.skippedTargets).toEqual([])
      expect(plan.selectedTargets).toHaveLength(plan.decisions.length)
      expect(plan.estimatedComputeSavedFraction).toBe(0)
      for (const d of plan.decisions) {
        expect(d.decision).toBe("run")
        expect(d.summary.length).toBeGreaterThan(0)
        seenReasons.add(d.reasonCode)
      }
    }

    // Skipping disabled even when model claims eligible stages and healthy drift (P0-1 / P0-2)
    const selectDisabled = planChange(change, eligibleSigned, { stage: "local", mode: "select", drift: healthyDrift })
    expect(selectDisabled.effectiveMode).toBe("shadow")
    expect(selectDisabled.fallback).toBe(true)
    expect(selectDisabled.shadowWouldSkipTargets.length).toBeGreaterThan(0)
    collect(selectDisabled)

    // Uncalibrated fallback when eligibleStages empty
    collect(planChange(change, uneligibleModel, { stage: "local", mode: "select", drift: healthyDrift }))
    const withBlocker = resignModel({
      ...uneligibleModel,
      evidence: { ...uneligibleModel.evidence, blockers: ["blocked"] }
    })
    collect(planChange(change, withBlocker, { stage: "local", mode: "select", drift: healthyDrift }))

    // Density-cutoff + top-k-floor paths
    collect(planChange(change, eligibleSigned, { stage: "pr", mode: "select", drift: healthyDrift }))
    const topKModel = resignModel({
      ...eligibleSigned,
      stageCalibrations: {
        ...eligibleSigned.stageCalibrations,
        local: { ...eligibleSigned.stageCalibrations.local, scoreCutoff: 0.999999, densityCutoff: 0, countCutoff: 4 }
      }
    })
    collect(planChange(change, topKModel, { stage: "local", mode: "select", drift: healthyDrift }))

    // Release stage, prioritize-only, shadow mode, kill switch
    collect(planChange(change, eligibleSigned, { stage: "release", mode: "select", drift: healthyDrift }))
    collect(planChange(change, eligibleSigned, { stage: "local", mode: "prioritize", drift: healthyDrift }))
    collect(planChange(change, eligibleSigned, { stage: "local", mode: "shadow", drift: healthyDrift }))
    collect(
      planChange(change, eligibleSigned, { stage: "local", mode: "select", env: { SMITHERS_PREDICTIVE_CI: "0" } })
    )
    const off = planChange(change, eligibleSigned, { stage: "local", mode: "off" })
    expect(off.priorityOrder).toEqual([])
    expect(off.selectedTargets).toEqual(change.candidates.map((candidate) => candidate.target))
    expect(off.shadowWouldSkipTargets).toEqual([])
    collect(off)

    // Diff unavailable escalation (P0-3)
    const diffFail = planChange({ ...change, files: [], diffUnknown: true }, eligibleSigned, {
      stage: "local",
      mode: "select",
      drift: healthyDrift
    })
    expect(diffFail.diffUnavailable).toBe(true)
    expect(diffFail.shadowWouldSkipTargets).toEqual([])
    collect(diffFail)

    // Missing/tampered model fallback & shadow without model
    collect(planChange(change, undefined, { stage: "pr", mode: "select" }))
    collect(planChange(change, undefined, { stage: "pr", mode: "shadow" }))
    // Tampered model digest fails validation and triggers model-fallback
    const tampered = { ...eligibleSigned, baseLogOdds: 99 }
    const tamperedPlan = planChange(change, tampered, { stage: "pr", mode: "select", drift: healthyDrift })
    expect(tamperedPlan.modelDigest).toBe("cold-start-structural")
    collect(tamperedPlan)

    // Drift fallback (drifted, stale, AND insufficient-data!)
    collect(
      planChange(change, eligibleSigned, { stage: "pr", mode: "select", drift: { ...healthyDrift, status: "drifted" } })
    )
    collect(
      planChange(change, eligibleSigned, { stage: "pr", mode: "select", drift: { ...healthyDrift, status: "stale" } })
    )
    collect(
      planChange(change, eligibleSigned, {
        stage: "pr",
        mode: "select",
        drift: { ...healthyDrift, status: "insufficient-data" }
      })
    )
    collect(
      planChange(change, eligibleSigned, { stage: "pr", mode: "shadow", drift: { ...healthyDrift, status: "drifted" } })
    )

    // Critical file escalation
    const critFile = planChange({ ...change, files: [".github/workflows/ci.yml"] }, eligibleSigned, {
      stage: "local",
      mode: "select",
      drift: healthyDrift
    })
    expect(critFile.criticalFileEscalation).toBe(true)
    expect(critFile.shadowWouldSkipTargets).toEqual([])
    collect(critFile)

    // Zero-slope explanation fallback, empty candidates, and direct explainDecision for predicted-safe
    const zeroSlope = resignModel({ ...eligibleSigned, calibrator: { slope: 0, intercept: 0 } })
    const zeroPlan = planChange(
      { ...change, candidates: [{ target: "//pkg/f:unit", project: "pkg/f", graphDistance: 2 }] },
      zeroSlope,
      { stage: "local", mode: "select", drift: healthyDrift }
    )
    expect(zeroPlan.decisions[0]!.summary).toContain("combined structural and historical signals")
    expect(
      planChange({ ...change, candidates: [] }, eligibleSigned, { stage: "local", mode: "shadow" })
        .simulatedShadowComputeFraction
    )
      .toBe(0)
    expect(explainDecision("predicted-safe", 0.01, [])).toContain("Counterfactual predicted safe")
    seenReasons.add("predicted-safe")

    const protect = resignModel({
      ...eligibleSigned,
      stageCalibrations: {
        ...eligibleSigned.stageCalibrations,
        pr: { ...eligibleSigned.stageCalibrations.pr, scoreCutoff: 1, densityCutoff: 0, countCutoff: 0 }
      }
    })
    const recurring = planChange(change, protect, { stage: "pr", mode: "shadow", drift: healthyDrift })
    collect(recurring)
    expect(recurring.decisions.find((d) => d.reasonCode === "recent-failure-protection")?.shadowDecision).toBe("run")
    const expectedReasons: ReadonlyArray<DecisionReasonCode> = [
      "mandatory",
      "stage-release",
      "kill-switch",
      "skipping-disabled",
      "diff-unavailable-fallback",
      "uncalibrated-fallback",
      "drift-fallback",
      "model-fallback",
      "critical-file-change",
      "new-target-protection",
      "recent-failure-protection",
      "above-score-cutoff",
      "above-density-cutoff",
      "top-k-floor",
      "shadow-would-skip",
      "prioritize-only",
      "predicted-safe"
    ]
    for (const reason of expectedReasons) {
      expect(seenReasons.has(reason), reason).toBe(true)
    }

    // Fail-open wrapper recovers from Error and non-Error throws
    expect(planChangeFailOpen(change, eligibleSigned, { stage: "pr", mode: "select" }).commit).toBe("head-1")
    const errPlan = planChangeFailOpen(change, eligibleSigned, { stage: "pr", mode: "select" }, () => {
      throw new Error("corrupt tree")
    })
    expect(errPlan.fallback).toBe(true)
    expect(errPlan.skippedTargets).toEqual([])
    const strErr = planChangeFailOpen(
      { ...change, diffUnknown: true },
      eligibleSigned,
      { stage: "pr", mode: "select" },
      () => {
        throw "boom"
      }
    )
    expect(strErr.fallbackReason).toContain("boom")
    expect(strErr.diffUnavailable).toBe(true)
  })

  it("fuzzes zero-live-skip, zero-mandatory-skip, release-full-coverage and order-invariance across 300 random plans", () => {
    const model = trainPredictiveModel(makeSeparableHistory(48, 35), defaultPredictiveConfig, { numTrees: 6, seed: 99 })
    const stages: ReadonlyArray<Stage> = ["agent", "local", "draft", "pr", "merge", "release"]
    let s = 123456
    const next = (n: number) => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) >>> 8) % n

    for (let i = 0; i < 300; i++) {
      const stage = stages[next(stages.length)]!
      const candidates = Array.from({ length: 1 + next(10) }, (_, j) => ({
        target: j === 0 ? "//sec:security-check" : `//pkg/p${j}:unit`,
        project: j === 0 ? "sec" : `pkg/p${j}`,
        graphDistance: next(4) - 1,
        mandatory: j === 1 && next(2) === 0,
        expectedDurationMs: 200 + next(5000)
      }))
      const change: PendingChange = {
        commit: `fuzz-${i}`,
        at: model.receipt.trainingCutoffAt + 10_000,
        files: next(5) === 0 ? ["README.md"] : ["pkg/p2/src/a.ts"],
        candidates
      }
      const reversed: PendingChange = { ...change, candidates: [...candidates].reverse() }
      const planA = planChange(change, model, { stage, mode: "select" })
      const planB = planChange(reversed, model, { stage, mode: "select" })

      expect(planA.skippedTargets).toEqual([])
      for (const decision of planA.decisions) {
        expect(decision.decision).toBe("run")
        if (decision.mandatory) expect(decision.shadowDecision).toBe("run")
        expect(decision.summary.length).toBeGreaterThan(0)
      }
      if (stage === "release") expect(planA.shadowWouldSkipTargets).toEqual([])
      expect(planA.priorityOrder).toEqual(planB.priorityOrder)
    }
  })

  it("interleaves independent checks before repeating matrix variants without skipping any", () => {
    const targets = ["//:a-node-22-linux", "//:a-node-24-linux", "//:b-1/2", "//:b-2/2", "//:z"]
    const candidates = targets.map((target) => ({
      target,
      project: "core",
      graphDistance: 0,
      expectedDurationMs: 1000
    }))
    for (const order of [candidates, [...candidates].reverse()]) {
      const plan = planChange(
        { commit: "matrix", at: 1_700_000_000_000, files: ["core/a.ts"], candidates: order },
        undefined,
        { stage: "pr", mode: "prioritize" }
      )
      expect([...plan.priorityOrder.slice(0, 3)].sort()).toEqual([targets[0], targets[2], targets[4]])
      expect([...plan.priorityOrder.slice(3)].sort()).toEqual([targets[1], targets[3]])
      expect(plan.skippedTargets).toEqual([])
    }
  })

  it("propagates risk density upward to prerequisite DAG targets and preserves affectedTestPaths", () => {
    const change: PendingChange = {
      commit: "dag-1",
      at: 1_700_000_000_000,
      files: ["packages/core/src/math.ts"],
      candidates: [
        {
          target: "//packages/unrelated:unit",
          project: "packages/unrelated",
          graphDistance: -1,
          expectedDurationMs: 1000
        },
        {
          target: "//packages/core:lib",
          project: "packages/core",
          graphDistance: -1,
          expectedDurationMs: 1000,
          dependencies: ["//packages/core:cycleB", "//outside:unplanned"]
        },
        {
          target: "//packages/core:cycleB",
          project: "packages/core",
          graphDistance: -1,
          expectedDurationMs: 1000,
          dependencies: ["//packages/core:lib"]
        },
        {
          target: "//packages/core:test",
          project: "packages/core",
          graphDistance: 0,
          expectedDurationMs: 1000,
          dependencies: ["//packages/core:lib"],
          affectedTestPaths: ["packages/core/test/math.test.ts"],
          impact: {
            directInputMatch: true,
            affectedInputRatio: 1,
            conservativeSelection: false,
            importReachable: true,
            importDistance: 1,
            symbolOverlapRatio: 1,
            affectedTestFiles: 1,
            affectedTestFileRatio: 1,
            exportedSignatureChange: true,
            runtimeBodyChange: true,
            typeOnlyChange: false,
            commentOnlyChange: false,
            hasOpenImport: false,
            unitGranularity: false
          }
        }
      ]
    }
    const plan = planChange(change, undefined, { stage: "pr", mode: "shadow" })
    expect(plan.skippedTargets).toEqual([])
    // Prerequisite `//packages/core:lib` inherits high-risk `//packages/core:test`'s priority
    // and outranks `//packages/unrelated:unit` while terminating safely on cycles.
    const idxLib = plan.priorityOrder.indexOf("//packages/core:lib")
    const idxUnrelated = plan.priorityOrder.indexOf("//packages/unrelated:unit")
    expect(idxLib).toBeLessThan(idxUnrelated)
    const testDecision = plan.decisions.find((d) => d.target === "//packages/core:test")!
    expect(testDecision.affectedTestPaths).toEqual(["packages/core/test/math.test.ts"])
  })
})
