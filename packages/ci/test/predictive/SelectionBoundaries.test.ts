import { describe, expect, it } from "vitest"
import { calibrateStage, evaluateEvidenceGate } from "../../src/predictive/Calibrate.ts"
import type { FrozenPolicyCutoffs } from "../../src/predictive/Contract.ts"
import { evaluateFrozenCurveAndBars } from "../../src/predictive/Curve.ts"
import {
  type CalibrationSample,
  evaluateCutoffs,
  freezePolicyCutoffs,
  groupSamplesByRun,
  searchCutoffs
} from "../../src/predictive/Cutoffs.ts"

const sample = (target: string, extra: Partial<CalibrationSample> = {}): CalibrationSample => ({
  runKey: "first",
  commit: "a".repeat(40),
  target,
  probability: 0.1,
  estimatedDurationMs: 1000,
  actualDurationMs: 1000,
  failed: false,
  flaky: false,
  mandatory: false,
  ...extra
})

describe("predictive selection on historical runs", () => {
  it("keeps the weekly fallback when no rounded threshold covers a malformed score", () => {
    const rows = [sample("invalid", { probability: -0.0000001, failed: true })]
    expect(freezePolicyCutoffs(rows).weeklyScoreCutoff).toBe(0)
  })

  it("prefers the higher score on a selection tie and leaves an all-selected policy at zero", () => {
    const rows = [
      sample("one", { probability: 0.4, failed: true }),
      sample("two", { runKey: "second", probability: 0.6 })
    ]
    expect(freezePolicyCutoffs(rows)).toMatchObject({ facebookScoreCutoff: 0, facebookCountCutoff: 0 })
    const policy = freezePolicyCutoffs([...rows, sample("extra"), sample("extra", { runKey: "second" })])
    // A score of 0.4 with no floor and 0.95 with top-1 both select two of four.
    expect(policy).toMatchObject({ weeklyScoreCutoff: 0.34, facebookScoreCutoff: 0.8075, facebookCountCutoff: 1 })
  })

  it("matches independent searches at every recall goal with mandatory failures and optional passing jobs", () => {
    const rows = Array.from({ length: 40 }, (_, i) => {
      const runKey = String(i)
      return [
        sample("first", { runKey, probability: 0.8, estimatedDurationMs: 5000 }),
        sample("required", { runKey, probability: 0.01, mandatory: true, failed: true }),
        sample("red", { runKey, probability: i === 0 ? 0.0000001 : 0.4, failed: true }),
        sample("green", { runKey, probability: 0.25 })
      ]
    }).flat()
    const byRun = groupSamplesByRun(rows)
    const policy = freezePolicyCutoffs(rows)
    for (const goal of policy.curveCutoffs) {
      if (goal.targetRecall === 1) continue
      expect(goal).toMatchObject(searchCutoffs(byRun, rows, goal.targetRecall, goal.targetRecall, goal.densityExponent))
    }
  })

  it.each([0, 0.25, 500])("preserves score and density sweeps across reruns at %s ms", (estimatedDurationMs) => {
    const checks = [
      sample("unit", { probability: 0.2, estimatedDurationMs, failed: true }),
      sample("e2e", { probability: 0.6, estimatedDurationMs: 90000 }),
      sample("required", { probability: 0.9, estimatedDurationMs: 900, mandatory: true }),
      sample("test", { probability: 0.2, estimatedDurationMs: 500 }),
      sample("slow", { estimatedDurationMs: 5000 }),
      sample("extra", { probability: 0.5, estimatedDurationMs: 90000 })
    ]
    const rerun = checks.map((check) => ({
      ...check,
      runKey: "rerun",
      failed: false,
      estimatedDurationMs: check.target === "extra" ? 300 : 90000
    }))
    // Frozen with the original per-candidate sort. The failing unit check ranks
    // behind e2e by probability but ahead of it by risk density.
    for (const rows of [[...checks, ...rerun], [...rerun, ...checks], [...rerun, ...checks].reverse()]) {
      const policy = freezePolicyCutoffs(rows)
      expect(policy).toMatchObject({ weeklyScoreCutoff: 0.17, facebookScoreCutoff: 0.17, facebookCountCutoff: 0 })
      expect(policy.curveCutoffs[0]).toEqual({
        targetRecall: 0.9,
        maxComputeGoal: 0.05,
        scoreCutoff: 1,
        densityCutoff: 0.121395,
        countCutoff: 0,
        densityExponent: 0.4
      })
    }
  })

  it("uses the half-second floor for both ranking and the inclusive density cutoff", () => {
    const runs = groupSamplesByRun([
      sample("zero", { estimatedDurationMs: 0, probability: 0.25 }),
      sample("fraction", { estimatedDurationMs: 0.25, probability: 0.25, failed: true })
    ])
    expect(evaluateCutoffs(runs, 1, 0.5, 0, 1).selectionRate).toBe(1)
    expect(evaluateCutoffs(runs, 1, 0.500001, 0, 1).selectionRate).toBe(0)
    // Equal density and probability leave the target name to break the tie.
    expect(evaluateCutoffs(runs, 1, 0.500001, 1, 1)).toMatchObject({ selectionRate: 0.5, testRecall: 1 })
  })

  it("resets the safety floor for reruns of one commit, excluding mandatory checks from its quota", () => {
    const checks = [
      sample("required", { probability: 0.7, mandatory: true }),
      sample("caught", { probability: 0.6, failed: true }),
      sample("missed", { probability: 0.2, failed: true }),
      sample("caught", { runKey: "rerun", probability: 0.6 }),
      sample("missed", { runKey: "rerun", probability: 0.2, failed: true })
    ]
    const stats = evaluateCutoffs(groupSamplesByRun(checks), 1, 0, 1, 0)
    expect(stats).toEqual({
      failures: 3,
      failedChanges: 2,
      caughtChanges: 1,
      testRecall: 1 / 3,
      changeRecall: 1 / 2,
      selectionRate: 3 / 5,
      computeFraction: 3 / 5
    })
  })

  it("uses estimates to pick checks even when the fastest predicted check turns out to be slowest", () => {
    const quick = sample("quick", { probability: 0.5, estimatedDurationMs: 500, failed: true })
    const slow = sample("slow", { probability: 0.9, estimatedDurationMs: 2000 })
    const evaluate = (quickMs: number, slowMs: number) =>
      evaluateCutoffs(
        groupSamplesByRun([
          { ...quick, actualDurationMs: quickMs },
          { ...slow, actualDurationMs: slowMs }
        ]),
        1,
        0,
        1,
        1
      )
    const expected = { testRecall: 1, changeRecall: 1, selectionRate: 0.5 }
    expect(evaluate(100, 900)).toMatchObject({ ...expected, computeFraction: 0.1 })
    expect(evaluate(900, 100)).toMatchObject({ ...expected, computeFraction: 0.9 })
  })

  it("breaks equal density by probability, then by target name regardless of input order", () => {
    const checks = [
      sample("a", { probability: 0.25, estimatedDurationMs: 500 }),
      sample("z", { probability: 0.5 }),
      sample("b", { probability: 0.5, failed: true })
    ]
    for (const ordered of [checks, [...checks].reverse()]) {
      expect(evaluateCutoffs(groupSamplesByRun(ordered), 1, 0, 1, 1)).toMatchObject({
        testRecall: 1,
        selectionRate: 1 / 3
      })
    }
  })

  it("leaves the frozen policy alone when holdout failures move to a low-risk check", () => {
    const calibration = [
      sample("unit", { failed: true, probability: 0.9 }),
      sample("lint", { probability: 0.001 })
    ]
    const evaluate = (failure: string) =>
      calibrateStage(
        "pr",
        calibration,
        calibration.map((check) => ({
          ...check,
          runKey: "holdout",
          commit: "b".repeat(40),
          failed: check.target === failure
        }))
      )
    const caught = evaluate("unit")
    const missed = evaluate("lint")
    expect(caught).toMatchObject({
      calibrationTestRecall: 1,
      calibrationChangeRecall: 1,
      calibrationSelectionRate: 0.5
    })
    expect(missed).toMatchObject({
      scoreCutoff: caught.scoreCutoff,
      densityCutoff: caught.densityCutoff,
      countCutoff: caught.countCutoff,
      calibrationTestRecall: 0,
      calibrationChangeRecall: 0,
      calibrationSelectionRate: 0.5,
      meetsStageBar: false
    })
  })
})

describe("frozen evaluation and the production evidence gate", () => {
  const frozen: FrozenPolicyCutoffs = {
    weeklyScoreCutoff: 0.5,
    facebookScoreCutoff: 0.5,
    facebookCountCutoff: 0,
    curveCutoffs: []
  }

  it.each([
    // Weekly requires recall >= 90% with selection < 30%. The other bar requires > 95% with selection < 33%.
    { failures: 10, picked: 9, weekly: true, facebook: false },
    { failures: 20, picked: 19, weekly: true, facebook: false },
    { failures: 20, picked: 20, weekly: true, facebook: true },
    { failures: 20, picked: 30, weekly: false, facebook: true },
    { failures: 20, picked: 33, weekly: false, facebook: false },
    { failures: 0, picked: 1, weekly: false, facebook: false }
  ])("agrees at the decision boundary with $failures failures and $picked of 100 selected", ({
    failures,
    picked,
    weekly,
    facebook
  }) => {
    const holdout = Array.from({ length: 100 }, (_, i) =>
      sample("check-" + i, {
        failed: i < failures,
        probability: i < picked ? 0.5 : 0.49
      }))
    const report = evaluateFrozenCurveAndBars(holdout, frozen)
    const gate = evaluateEvidenceGate(holdout, frozen, "real-production-ci")
    expect(report.weekly.pointEstimateWithinTarget).toBe(weekly)
    expect(report.facebook.pointEstimateWithinTarget).toBe(facebook)
    expect(gate).toMatchObject({
      weeklyPointEstimateWithinTarget: weekly,
      facebookPointEstimateWithinTarget: facebook,
      shadowDaysObserved: 0,
      eligibleStages: []
    })
  })

  it("applies only the frozen density threshold, even for a slow check with probability one", () => {
    const estimates = [
      sample("short", { failed: true, probability: 0.25, estimatedDurationMs: 500 }),
      sample("long", { probability: 1, estimatedDurationMs: 4000, actualDurationMs: 9000 })
    ]
    const { curve } = evaluateFrozenCurveAndBars(estimates, {
      ...frozen,
      curveCutoffs: [{
        targetRecall: 1,
        maxComputeGoal: 0.1,
        scoreCutoff: 1,
        densityCutoff: 0.5,
        countCutoff: 0,
        densityExponent: 1
      }]
    })
    expect(curve[0]).toMatchObject({
      achievedRecall: 1,
      achievedChangeRecall: 1,
      achievedComputeFraction: 0.1,
      achievedSelectionRate: 0.5,
      pointEstimateWithinTarget: true
    })
  })
})
