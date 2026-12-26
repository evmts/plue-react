import { describe, expect, it } from "vitest"
import { auditEvidence, evaluateColdStartCurve } from "../../src/predictive/Audit.ts"
import { groupChronologically, toPendingChange } from "../../src/predictive/Chronology.ts"
import type { FrozenPolicyCutoffs, PredictiveObservation, Stage } from "../../src/predictive/Contract.ts"
import { evaluateFrozenCurveAndBars } from "../../src/predictive/Curve.ts"
import {
  type ChronologicalReport,
  compareChronologicalReports,
  evaluateChronological,
  percentile,
  simulateParallelRun,
  SIMULATION_ASSUMPTIONS
} from "../../src/predictive/Evaluate.ts"
import { planChange } from "../../src/predictive/Policy.ts"
import { renderChangePlan, renderChronologicalReport, renderPairedComparison } from "../../src/predictive/Report.ts"
import { defaultPredictiveConfig } from "../../src/predictive/Rules.ts"
import { DAY_MS } from "../../src/predictive/Signals.ts"

const makeDataset = (commits: number, days = 40): Array<PredictiveObservation> => {
  const out: Array<PredictiveObservation> = []
  const start = 1_700_000_000_000
  const stepMs = commits > 1 ? Math.floor((days * DAY_MS) / (commits - 1)) : 0
  const pkgs = Array.from({ length: 10 }, (_, i) => `pkg/p${i}`)
  for (let c = 0; c < commits; c++) {
    const at = start + c * stepMs
    const commit = `rev-${String(c).padStart(4, "0")}`
    const targetIdx = c % pkgs.length
    const isFail = c % 4 === 0
    const isFlaky = c % 9 === 2
    const activePkg = pkgs[targetIdx]!
    const files = [`${activePkg}/src/index.ts`]
    for (let p = 0; p < pkgs.length; p++) {
      const pkg = pkgs[p]!
      const failed = isFail && p === targetIdx
      const flaky = !failed && isFlaky && p === (targetIdx + 1) % pkgs.length
      out.push({
        commit,
        at: p === 0 ? at + 100 : at,
        target: `//${pkg}:unit`,
        project: pkg,
        files,
        attempts: failed ? [false] : flaky ? [false, true] : [true],
        failed,
        flaky,
        durationMs: p === targetIdx ? 600 : 3000,
        graphDistance: p === targetIdx ? 0 : 2,
        testCount: 8,
        changedLines: 12,
        authorHash: "a1",
        rule: "unit",
        tags: [],
        mandatory: false,
        dependencyCount: 1,
        dependentCount: 1,
        repository: "demo/repo",
        ecosystem: "typescript"
      })
    }
  }
  return out
}

it("excludes an unfinished training run at a holdout boundary, even for equal timestamps", () => {
  const [a, b, c] = makeDataset(1)
  for (const end of [200, 300]) {
    const report = evaluateChronological([
      { ...a!, commit: "A", runId: "1", at: 100 },
      { ...b!, commit: "A", runId: "1", at: end },
      { ...c!, commit: "B", runId: "2", at: 200 }
    ], { holdoutFraction: 0.5 })
    expect(report.historyChanges).toBe(0)
    expect(report.receipt.trainingObservations).toBe(0)
    expect(report.holdoutChanges).toBe(1)
  }
})

describe("Predictive CI frozen-policy chronological simulation, curves, audit and reporting", () => {
  it("simulates parallel workers, computes percentiles, and applies frozen cutoffs without holdout search", () => {
    expect(percentile([], 0.5)).toBe(0)
    expect(percentile([10, 20, 30, 40], 0.5)).toBe(20)
    expect(percentile([10, 20, 30, 40], 0.95)).toBe(40)

    const timing = simulateParallelRun(
      [
        { durationMs: 500, failed: false },
        { durationMs: 200, failed: true },
        { durationMs: 100, failed: true }
      ],
      2,
      50
    )
    expect(timing.wallMs).toBe(550)
    expect(timing.runnerMs).toBe(850)
    expect(timing.firstFailureMs).toBe(250)

    const green = simulateParallelRun([{ durationMs: 100, failed: false }], 2)
    expect(green.firstFailureMs).toBeUndefined()

    const frozen: FrozenPolicyCutoffs = {
      weeklyScoreCutoff: 0.5,
      facebookScoreCutoff: 0.5,
      facebookCountCutoff: 0,
      curveCutoffs: [
        {
          targetRecall: 0.9,
          maxComputeGoal: 0.2,
          scoreCutoff: 0.5,
          densityCutoff: 0,
          countCutoff: 0,
          densityExponent: 0.4
        },
        {
          targetRecall: 0.99,
          maxComputeGoal: 0.4,
          scoreCutoff: 1,
          densityCutoff: 0.5,
          countCutoff: 0,
          densityExponent: 0.4
        },
        { targetRecall: 1, maxComputeGoal: 1, scoreCutoff: 0, densityCutoff: 0, countCutoff: 0, densityExponent: 0 }
      ]
    }
    const emptyCurve = evaluateFrozenCurveAndBars([], frozen)
    expect(emptyCurve.weekly.pointEstimateWithinTarget).toBe(false)
    expect(emptyCurve.facebook.pointEstimateWithinTarget).toBe(false)
    expect(emptyCurve.curve).toHaveLength(3)
    for (const point of emptyCurve.curve) {
      expect(point.achievedRecall).toBeUndefined()
      expect(point.achievedChangeRecall).toBeUndefined()
      expect(point.pointEstimateWithinTarget).toBe(false)
    }

    const estimates = [
      {
        runKey: "r1",
        commit: "c1",
        target: "//a:fail",
        probability: 0.95,
        estimatedDurationMs: 400,
        actualDurationMs: 400,
        failed: true,
        mandatory: false
      },
      {
        runKey: "r1",
        commit: "c1",
        target: "//b:safe",
        probability: 0.01,
        estimatedDurationMs: 5000,
        actualDurationMs: 5000,
        failed: false,
        mandatory: false
      },
      {
        runKey: "r1",
        commit: "c1",
        target: "//c:sec",
        probability: 0.01,
        estimatedDurationMs: 500,
        actualDurationMs: 500,
        failed: false,
        mandatory: true
      },
      {
        runKey: "r1",
        commit: "c1",
        target: "//d:safe",
        probability: 0.01,
        estimatedDurationMs: 5000,
        actualDurationMs: 5000,
        failed: false,
        mandatory: false
      },
      {
        runKey: "r1",
        commit: "c1",
        target: "//e:safe",
        probability: 0.01,
        estimatedDurationMs: 5000,
        actualDurationMs: 5000,
        failed: false,
        mandatory: false
      },
      {
        runKey: "r1",
        commit: "c1",
        target: "//f:safe",
        probability: 0.01,
        estimatedDurationMs: 5000,
        actualDurationMs: 5000,
        failed: false,
        mandatory: false
      },
      {
        runKey: "r1",
        commit: "c1",
        target: "//g:safe",
        probability: 0.01,
        estimatedDurationMs: 5000,
        actualDurationMs: 5000,
        failed: false,
        mandatory: false
      }
    ]
    const greenCurve = evaluateFrozenCurveAndBars(estimates.slice(1, 3), frozen)
    expect(greenCurve.weekly.testRecall).toBeUndefined()
    expect(greenCurve.weekly.selectionRate).toBe(0.5)
    expect(greenCurve.curve[0]!.achievedComputeFraction).toBeCloseTo(500 / 5500)
    expect(greenCurve.curve[0]!.pointEstimateWithinTarget).toBe(false)
    const curveRes = evaluateFrozenCurveAndBars(estimates, frozen)
    expect(curveRes.weekly.pointEstimateWithinTarget).toBe(true)
    expect(curveRes.facebook.pointEstimateWithinTarget).toBe(true)
    expect(curveRes.curve[0]!.pointEstimateWithinTarget).toBe(true)
    expect(curveRes.curve[1]!.pointEstimateWithinTarget).toBe(true)
  })

  it("evaluates frozen holdouts without duration leakage, blinds skipped targets, penalizes misses and catches critical skips", () => {
    const emptyReport = evaluateChronological([])
    expect(emptyReport.totalChanges).toBe(0)
    expect(emptyReport.simulationAssumptions).toBe(SIMULATION_ASSUMPTIONS)
    expect(emptyReport.stages.pr.changeRecall).toBeUndefined()
    expect(emptyReport.stages.pr.netComputeSavedFraction).toBe(0)
    expect(evaluateColdStartCurve([])).toHaveLength(5)
    expect(evaluateColdStartCurve([]).every((p) => !p.simulated)).toBe(true)

    const dataset = makeDataset(140, 45)
    const buckets = groupChronologically(dataset)
    expect(buckets).toHaveLength(140)
    expect(toPendingChange(buckets[0]!).candidates).toHaveLength(10)

    // P1-6 regression: mutating realized durationMs of the final holdout run cannot change its selection decisions!
    const reportA = evaluateChronological(dataset, {
      provenance: "controlled-synthetic",
      holdoutFraction: 0.25,
      trainOptions: { numTrees: 10, seed: 42 }
    })
    const lastCommit = buckets.at(-1)!.commit
    const altered = dataset.map((
      obs
    ) => (obs.commit === lastCommit ? { ...obs, durationMs: obs.durationMs * 100 } : obs))
    const reportB = evaluateChronological(altered, {
      provenance: "controlled-synthetic",
      holdoutFraction: 0.25,
      trainOptions: { numTrees: 10, seed: 42 }
    })
    expect(reportA.stages.pr.skippedTargets).toBe(reportB.stages.pr.skippedTargets)
    expect(reportA.stages.pr.caughtFailures).toBe(reportB.stages.pr.caughtFailures)
    expect(reportA.stages.release.skippedTargets).toBe(0)
    expect(reportA.stages.pr.meetsRecallGoal).toBe(false)
    expect(reportA.stages.pr.criticalSkips).toBe(0)

    // Cold-start curve simulates 0 and 100 checkpoints using frozen pre-holdout policy; marks 1k/10k/100k unavailable
    const cold = evaluateColdStartCurve(
      dataset,
      defaultPredictiveConfig,
      { numTrees: 8, seed: 42 },
      "controlled-synthetic"
    )
    expect(cold[0]!.simulated).toBe(true)
    expect(cold[1]!.simulated).toBe(true)
    expect(cold[2]!.simulated).toBe(false)

    // Cold-start on a novel shift after commit 100 exercises missed-failure accounting in evaluateColdStartCurve
    const shifted = dataset.map((obs) => {
      const idx = Number(obs.commit.slice(4))
      if (idx === 105 && obs.target === "//pkg/p9:unit") {
        return { ...obs, attempts: [false], failed: true, flaky: false, graphDistance: -1 }
      }
      return obs
    })
    const coldShift = evaluateColdStartCurve(
      shifted,
      defaultPredictiveConfig,
      { numTrees: 8, seed: 42 },
      "controlled-synthetic"
    )
    expect(coldShift[1]!.simulated).toBe(true)
    expect(coldShift[1]!.changeRecall).toBeLessThan(1)

    // Cold-start on zero-failure dataset covers undefined recall path
    const allGreen = makeDataset(30, 10).map((obs) => ({ ...obs, attempts: [true], failed: false, flaky: false }))
    const coldGreen = evaluateColdStartCurve(allGreen, defaultPredictiveConfig, { numTrees: 4 })
    expect(coldGreen[0]!.simulated).toBe(true)
    expect(coldGreen[0]!.changeRecall).toBeUndefined()

    // Zero price-per-change and kill-switch disabled branches
    const zeroPriceReport = evaluateChronological(dataset.slice(0, 80), {
      config: {
        ...defaultPredictiveConfig,
        enabled: false,
        economics: { ...defaultPredictiveConfig.economics, pricePerChangeUsd: 0 }
      },
      trainOptions: { numTrees: 4, seed: 1 }
    })
    expect(zeroPriceReport.stages.pr.savingsVsPriceRatio).toBe(0)
    expect(zeroPriceReport.stages.pr.skippedTargets).toBe(0)
    const disabled = zeroPriceReport.stages.pr
    expect(disabled.normalRunnerMs).toBeGreaterThan(0)
    expect(disabled.predictiveRunnerMs).toBeCloseTo(disabled.normalRunnerMs + disabled.overheadMs)
    expect(disabled.netComputeSavedFraction).toBeLessThanOrEqual(0)

    // Faulty planner that skips every target (including mandatory & failing) triggers criticalSkips > 0 and missedFailedChanges penalty
    const faultyReport = evaluateChronological(dataset.slice(0, 160), {
      trainOptions: { numTrees: 4, seed: 1 },
      planner: (change, model, opts) => {
        const base = planChange(change, model, opts)
        return {
          ...base,
          decisions: base.decisions.map((d, idx) => ({
            ...d,
            mandatory: idx === 0 ? true : d.mandatory,
            decision: "skip",
            shadowDecision: "skip"
          }))
        }
      }
    })
    expect(faultyReport.stages.pr.criticalSkips).toBeGreaterThan(0)
    expect(faultyReport.stages.pr.missedFailedChanges).toBeGreaterThan(0)
    const missed = faultyReport.stages.pr
    const fallback = groupChronologically(dataset.slice(0, 160)).slice(12)
      .filter((bucket) => bucket.items.some((row) => row.failed))
      .flatMap((bucket) => bucket.items).reduce((sum, row) => sum + row.durationMs, 0)
    expect(missed.predictiveRunnerMs).toBeCloseTo(missed.overheadMs + fallback)
    expect(missed.netComputeSavedFraction).toBeCloseTo(1 - (missed.overheadMs + fallback) / missed.normalRunnerMs)
    expect(faultyReport.stages.pr.firstFailureSpeedup).toBeLessThan(1.01)

    // Render offline simulation report and live change plan text honestly
    const audit = auditEvidence([reportA])
    expect(audit.productionSkippingAllowed).toBe(false)
    const renderedReport = renderChronologicalReport(
      { ...reportA, latency: { ...reportA.latency, totalReportMs: 1500 } },
      [
        ...cold.slice(0, 1),
        { ...cold[1]!, pointEstimateWithinTarget: true },
        ...cold.slice(2)
      ],
      audit
    )
    expect(renderedReport).toContain("offline frozen-policy simulation")
    expect(renderedReport).toContain("NOT realized billing")
    expect(renderedReport).toContain("Evidence audit: production skipping BLOCKED")
    expect(renderedReport).toContain("unavailable (insufficient history)")
    expect(renderedReport).toContain("· within range on this sample")
    expect(renderedReport).toContain("· outside range or insufficient data")

    const renderedEmpty = renderChronologicalReport(emptyReport)
    expect(renderedEmpty).toContain("outside range or insufficient data")
    expect(renderedEmpty).toContain("n/a")

    const samplePlan = planChange(toPendingChange(buckets[0]!), undefined, { stage: "pr", mode: "select" })
    const withPaths = samplePlan.decisions.map((item) => ({ ...item, affectedTestPaths: ["src/a.test.ts"] }))
    expect(renderChangePlan({ ...samplePlan, decisions: withPaths })).toContain("src/a.test.ts")
    const renderedPlan = renderChangePlan(samplePlan)
    expect(renderedPlan).toContain("Fallback:")
    expect(renderedPlan).toContain("shadow counterfactual")
    expect(renderChangePlan({ ...samplePlan, fallback: false, fallbackReason: undefined })).not.toContain("Fallback:")
  })

  it("requires enough failing runs and both recall bounds before reporting success", () => {
    const rows = makeDataset(200, 45).filter((_, i) => i % 10 === 0).map((row) => ({
      ...row,
      attempts: [false],
      failed: true,
      flaky: false,
      mandatory: true
    }))
    const { stages } = evaluateChronological(rows, { holdoutFraction: 0.5, provenance: "controlled-synthetic" })
    expect(stages.agent.caughtChanges).toBe(100)
    expect(stages.agent.meetsRecallGoal).toBe(true)
    expect(stages.pr.meetsRecallGoal).toBe(false)
  })

  it("never treats a historical holdout or declared provenance as prospective shadow evidence", () => {
    const emptyAudit = auditEvidence([])
    expect(emptyAudit.productionSkippingAllowed).toBe(false)
    expect(emptyAudit.blockers.length).toBeGreaterThan(5)

    const base = evaluateChronological(makeDataset(20, 35), {
      provenance: "real-production-ci",
      trainOptions: { numTrees: 4, seed: 1 }
    })
    const makePassingRepo = (idx: number): ChronologicalReport => {
      const stages = Object.fromEntries(
        (["agent", "local", "draft", "pr", "merge", "release"] as ReadonlyArray<Stage>).map((stage) => [
          stage,
          {
            ...base.stages[stage],
            caughtChanges: 700,
            failedChanges: 700,
            missedFailedChanges: 0,
            criticalSkips: 0,
            meetsRecallGoal: true,
            netComputeSavedFraction: stage === "release" ? 0 : 0.7
          }
        ])
      ) as ChronologicalReport["stages"]
      return {
        ...base,
        repository: `org/repo-${idx}`,
        ecosystem: `eco-${idx % 8}`,
        provenance: "real-production-ci",
        totalChanges: 25_000,
        totalObservations: 2_500_000,
        holdoutGenuineFailingChanges: 700,
        holdoutDays: 35,
        stages
      }
    }
    const fiftyReal = Array.from({ length: 50 }, (_, i) => makePassingRepo(i))
    const historicalAudit = auditEvidence(fiftyReal)
    expect(historicalAudit.productionSkippingAllowed).toBe(false)
    expect(historicalAudit.minShadowDays).toBe(0)
    expect(historicalAudit.blockers.join(" ")).toContain("live shadow checks")
    expect(historicalAudit.wilsonChangeRecallLower95).toBeGreaterThan(0.999)
    expect(renderChronologicalReport(fiftyReal[0]!, undefined, historicalAudit)).toContain("BLOCKED")

    const withCritSkip: ChronologicalReport = {
      ...fiftyReal[0]!,
      stages: {
        ...fiftyReal[0]!.stages,
        pr: { ...fiftyReal[0]!.stages.pr, criticalSkips: 1 }
      }
    }
    const failedCrit = auditEvidence([withCritSkip, ...fiftyReal.slice(1)])
    expect(failedCrit.productionSkippingAllowed).toBe(false)
    expect(failedCrit.zeroCriticalSkips).toBe(false)
  })

  it("counts multiple failures once per change and distinguishes absent order from disabled ranking", () => {
    const changes = makeDataset(12).map((o) =>
      o.commit === "rev-0011" ? { ...o, failed: true, flaky: false, attempts: [false], durationMs: 1 } : o
    )
    const disabled = evaluateChronological(changes, { config: { ...defaultPredictiveConfig, enabled: false } })
    expect(disabled.stages.pr.workFractionToFirstFailureP50).toBeCloseTo(0.1)
    expect(disabled.stages.pr.recallAtWorkBudget.w10.changeRecall).toBe(1)
    const incomplete = evaluateChronological(changes, {
      planner: (change, model, opts) => ({ ...planChange(change, model, opts), priorityOrder: [] })
    })
    expect(incomplete.stages.pr.workFractionToFirstFailureP50).toBeUndefined()
    expect(incomplete.stages.pr.recallAtWorkBudget.w10.changeRecall).toBe(0)
  })

  it("renders signed percentage-point differences and distinguishes zero from unavailable data", () => {
    // Measured prediction latency can move simulated savings in either direction.
    const report = evaluateChronological([])
    const withSavings = (netComputeSavedFraction: number): ChronologicalReport => ({
      ...report,
      stages: { ...report.stages, pr: { ...report.stages.pr, netComputeSavedFraction } }
    })
    const baseline = withSavings(0.25)
    const render = (savings: number) =>
      renderPairedComparison(compareChronologicalReports(baseline, withSavings(savings)))

    expect(render(0.125)).toContain("25.00% -> 12.50% (-12.50pp)")
    expect(render(0.375)).toContain("25.00% -> 37.50% (+12.50pp)")
    const unchanged = render(0.25)
    expect(unchanged).toContain("25.00% -> 25.00% (+0.00pp)")
    expect(unchanged).toContain("n/a -> n/a (n/a)")
  })

  it("reports fixed-work ranking, newly-red exposure, all-green savings, frozen history mode and paired comparisons", () => {
    const baselineObs = makeDataset(40, 30).map((obs) => ({ ...obs, graphDistance: -1 }))
    const reversed = evaluateChronological(baselineObs, {
      planner(change, model, opts) {
        const plan = planChange(change, model, opts)
        return { ...plan, priorityOrder: ["//unobserved:test", ...plan.priorityOrder.toReversed()] }
      }
    })
    expect(reversed.stages.pr.newlyRedFailures).toBeGreaterThan(0)
    const enrichedObs = makeDataset(40, 30).map((obs) => {
      const same = obs.files.some((f) => f.startsWith(`${obs.project}/`))
      return {
        ...obs,
        dependencies: [],
        impact: {
          directInputMatch: same,
          affectedInputRatio: same ? 1 : 0,
          conservativeSelection: !same,
          importReachable: same,
          importDistance: same ? 1 : -1,
          symbolOverlapRatio: same ? 1 : 0,
          affectedTestFiles: same ? 1 : 0,
          affectedTestFileRatio: same ? 0.5 : 0,
          exportedSignatureChange: same,
          runtimeBodyChange: same,
          typeOnlyChange: false,
          commentOnlyChange: false,
          hasOpenImport: false,
          unitGranularity: false
        }
      }
    })
    const baseReport = evaluateChronological(baselineObs, {
      holdoutFraction: 0.3,
      historyMode: "frozen",
      trainOptions: { numTrees: 6, seed: 7 }
    })
    const candReport = evaluateChronological(enrichedObs, {
      holdoutFraction: 0.3,
      historyMode: "streaming",
      trainOptions: { numTrees: 6, seed: 7 }
    })
    expect(candReport.stages.pr.newlyRedFailures).toBeGreaterThan(0)
    expect(candReport.stages.pr.workFractionToFirstFailureP50).toBeLessThan(0.25)
    expect(candReport.stages.pr.recallAtWorkBudget.w10.changeRecall).toBeGreaterThanOrEqual(0.5)
    expect(candReport.stages.pr.allGreenChanges).toBeGreaterThan(0)
    expect(candReport.stages.pr.allGreenSimulatedSavedFraction).toBeDefined()

    expect(baseReport.stages.pr.newlyRedFailures).toBe(candReport.stages.pr.newlyRedFailures)
    const unrelated = evaluateChronological(enrichedObs.map((item) => ({ ...item, commit: item.commit + "-other" })), {
      holdoutFraction: 0.3,
      trainOptions: { numTrees: 6, seed: 7 }
    })
    expect(() => compareChronologicalReports(baseReport, unrelated, "pr")).toThrow(/identical runs/)
    const paired = compareChronologicalReports(baseReport, candReport, "pr")
    expect(paired.holdoutChangesMatch).toBe(true)
    expect(paired.holdoutFailuresMatch).toBe(true)
    expect(renderPairedComparison(paired)).toContain("work-to-first-failure p50")
    expect(renderChronologicalReport(candReport)).toContain("newly-red failures")

    // Empty paired comparison safely formats undefined metrics
    const emptyBase = evaluateChronological([], { holdoutFraction: 0.3 })
    const emptyPaired = compareChronologicalReports(emptyBase, emptyBase, "pr")
    expect(emptyPaired.deltas.changeRecall).toBeUndefined()
    expect(renderPairedComparison(emptyPaired)).toContain("n/a")
  })
})

it("releases in-flight prefix outcomes only to later streaming decisions", () => {
  const row = makeDataset(1)[0]!
  const rows = [0, 1, 2, 4].map((at, i) => ({
    ...row, commit: String(i), at, completedAt: i === 1 ? 3 : at,
    target: i === 1 ? "//:late" : "//:ordinary"
  }))
  for (const historyMode of ["streaming", "frozen"] as const) {
    const seen: Array<number> = []
    evaluateChronological(rows, {
      holdoutFraction: 0.5, historyMode,
      planner: (change, model, opts) => {
        if (opts.stage === "pr" && opts.mode === "shadow") seen.push(opts.index!.priorFailStreak("//:late"))
        return planChange(change, model, opts)
      }
    })
    expect(seen).toEqual(historyMode === "streaming" ? [0, 1] : [0, 0])
  }
})

it("spans holdout through the latest completion, including one long run", () => {
  const row = makeDataset(1)[0]!
  const runs = [0, 1, 2, 3].map((day) => ({
    ...row, commit: String(day), at: day * DAY_MS, completedAt: (day === 2 ? 7 : day + 1) * DAY_MS
  }))
  const days = (rows: typeof runs) => evaluateChronological(rows, { holdoutFraction: 0.5 }).holdoutDays
  expect(days(runs)).toBe(5)
  expect(days(runs.slice(1, 3))).toBe(5)
  expect(days([])).toBe(0)
})
