import { describe, expect, it } from "vitest"
import { trainPredictiveModel } from "../../src/predictive/Calibrate.ts"
import {
  defaultTrainOptions,
  evaluateEnsemble,
  modelDigestOf,
  predictVector,
  trainGbdt
} from "../../src/predictive/Gbdt.ts"
import {
  brierScore,
  fitPlattCalibrator,
  gbdtBlendWeight,
  logit,
  scoreHistogram,
  sigmoid,
  structuralPrior,
  topFeatureSignals
} from "../../src/predictive/Prior.ts"
import { defaultPredictiveConfig } from "../../src/predictive/Rules.ts"
import { DAY_MS, FEATURE_COUNT, FI } from "../../src/predictive/Signals.ts"
import {
  markTrustedModel,
  sealVerifiedModel,
  validateDecisionTree,
  validatePredictiveModel
} from "../../src/predictive/Validate.ts"

describe("Predictive CI structural prior, Platt calibration, GBDT and model validation", () => {
  it("computes bounded sigmoid, logit, blend weight, Brier score and score histograms", () => {
    expect(sigmoid(25)).toBe(1 - 1e-9)
    expect(sigmoid(-25)).toBe(1e-9)
    expect(sigmoid(0)).toBeCloseTo(0.5, 6)
    expect(logit(0.5)).toBeCloseTo(0, 6)
    expect(logit(0)).toBeCloseTo(Math.log(1e-6 / (1 - 1e-6)), 4)
    expect(logit(1)).toBeCloseTo(Math.log((1 - 1e-6) / 1e-6), 4)
    expect(gbdtBlendWeight(0, 10)).toBe(0)
    expect(gbdtBlendWeight(10, 0)).toBe(0)
    expect(gbdtBlendWeight(15, 5)).toBeCloseTo(0.5, 6)
    expect(brierScore([], new Uint8Array())).toBe(0)
    expect(brierScore([0.2, 0.8], Uint8Array.from([0, 1]))).toBeCloseTo(0.04, 6)
    expect(scoreHistogram([])).toEqual(Array.from({ length: 10 }, () => 0.1))
    const hist = scoreHistogram([0, 0.05, 0.99, 1])
    expect(hist[0]).toBe(0.5)
    expect(hist[9]).toBe(0.5)
  })

  it("ranks high-risk code changes far above docs-only and unreachable targets in cold-start prior", () => {
    const emptyPrior = structuralPrior(new Float64Array(0))
    expect(emptyPrior.logOdds).toBeLessThan(-3)

    const docsCode = new Float64Array(FEATURE_COUNT)
    docsCode[FI.docsOnlyChange] = 1
    docsCode[FI.docsTargetMatch] = 0
    docsCode[FI.graphReachable] = 0
    docsCode[FI.targetKindPrior] = 0.75

    const docsTarget = new Float64Array(FEATURE_COUNT)
    docsTarget[FI.docsOnlyChange] = 1
    docsTarget[FI.docsTargetMatch] = 1
    docsTarget[FI.graphReachable] = 1
    docsTarget[FI.targetKindPrior] = 0.2

    const hotTarget = new Float64Array(FEATURE_COUNT)
    hotTarget[FI.graphReachable] = 1
    hotTarget[FI.graphDistanceNorm] = 0
    hotTarget[FI.sameProject] = 1
    hotTarget[FI.maxDirPrefixRatio] = 1
    hotTarget[FI.tokenOverlapDice] = 0.8
    hotTarget[FI.directTestFileMatch] = 1
    hotTarget[FI.configBuildChange] = 1
    hotTarget[FI.targetKindPrior] = 0.75
    hotTarget[FI.fileTargetMaxRate] = 0.6
    hotTarget[FI.fileTargetNoisyOr] = 0.7
    hotTarget[FI.fileTargetEverFailed] = 1
    hotTarget[FI.fileTargetRecency] = 0.9
    hotTarget[FI.dirTargetMaxRate] = 0.4
    hotTarget[FI.extTargetMaxRate] = 0.2
    hotTarget[FI.projectPairRate] = 0.3
    hotTarget[FI.targetFailRate7d] = 0.5
    hotTarget[FI.targetFailRateDecayed] = 0.4
    hotTarget[FI.targetFailStreakLog] = Math.log1p(2)
    hotTarget[FI.targetNovelty] = 1

    const flakyTarget = new Float64Array(FEATURE_COUNT)
    flakyTarget[FI.graphReachable] = 1
    flakyTarget[FI.targetFlakeRate28d] = 0.5
    flakyTarget[FI.targetFailRate7d] = 0

    expect(structuralPrior(hotTarget).logOdds).toBeGreaterThan(structuralPrior(docsTarget).logOdds)
    expect(structuralPrior(docsTarget).logOdds).toBeGreaterThan(structuralPrior(docsCode).logOdds)
    expect(structuralPrior(flakyTarget).contributions[FI.targetFlakeRate28d]).toBeLessThan(0)

    // Newly-red checks with direct import/symbol/signature evidence outrank comment-only and conservative targets
    const newlyRedDirect = new Float64Array(FEATURE_COUNT)
    newlyRedDirect[FI.targetKindPrior] = 0.75
    newlyRedDirect[FI.directInputMatch] = 1
    newlyRedDirect[FI.affectedInputRatio] = 0.5
    newlyRedDirect[FI.importReachable] = 1
    newlyRedDirect[FI.importDistanceNorm] = 0.5
    newlyRedDirect[FI.symbolOverlapRatio] = 0.8
    newlyRedDirect[FI.affectedTestFileRatio] = 0.3
    newlyRedDirect[FI.exportedSignatureChange] = 1
    newlyRedDirect[FI.runtimeBodyChange] = 1
    newlyRedDirect[FI.hasOpenImport] = 1
    newlyRedDirect[FI.directSourceToTestHit] = 1

    const commentOnlyUnit = new Float64Array(FEATURE_COUNT)
    commentOnlyUnit[FI.targetKindPrior] = 0.75
    commentOnlyUnit[FI.commentOnlyChange] = 1
    commentOnlyUnit[FI.conservativeSelection] = 1
    const commentOnlyDocs = commentOnlyUnit.slice()
    commentOnlyDocs[FI.targetKindPrior] = 0.2
    expect(structuralPrior(commentOnlyDocs).contributions[FI.commentOnlyChange]).toBe(0)

    const typeOnlyCheck = new Float64Array(FEATURE_COUNT)
    typeOnlyCheck[FI.targetKindPrior] = 0.65
    typeOnlyCheck[FI.typeOnlyChange] = 1
    const typeOnlyUnit = new Float64Array(FEATURE_COUNT)
    typeOnlyUnit[FI.targetKindPrior] = 0.75
    typeOnlyUnit[FI.typeOnlyChange] = 1

    expect(structuralPrior(newlyRedDirect).logOdds).toBeGreaterThan(structuralPrior(commentOnlyUnit).logOdds + 6)
    expect(structuralPrior(typeOnlyCheck).logOdds).toBeGreaterThan(structuralPrior(typeOnlyUnit).logOdds + 1.5)

    const signals = topFeatureSignals(docsCode, structuralPrior(docsCode).contributions, 3)
    expect(signals.some((signal) => signal.direction === "decreases-risk")).toBe(true)
    const tieContribs = new Float64Array(FEATURE_COUNT)
    tieContribs[0] = 0.5
    tieContribs[1] = -0.5
    expect(topFeatureSignals(docsCode, tieContribs, 2).map((s) => s.feature)).toEqual([
      "graph_distance_norm",
      "graph_reachable"
    ])
  })

  it("fits strictly monotonic Platt calibrators across degenerate and separable distributions", () => {
    expect(fitPlattCalibrator([], new Uint8Array())).toEqual({ slope: 1, intercept: 0 })
    const allNeg = fitPlattCalibrator([-2, -1], Uint8Array.from([0, 0]))
    expect(allNeg.slope).toBe(1)
    expect(allNeg.intercept).toBeLessThan(0)
    const allPos = fitPlattCalibrator([1, 2], Uint8Array.from([1, 1]))
    expect(allPos.intercept).toBeGreaterThan(0)

    const margins = [-4, -3, -2, -1, 1, 2, 3, 4]
    const labels = Uint8Array.from([0, 0, 0, 0, 1, 1, 1, 1])
    const cal = fitPlattCalibrator(margins, labels)
    expect(cal.slope).toBeGreaterThan(0)
    expect(sigmoid(cal.slope * 4 + cal.intercept)).toBeGreaterThan(sigmoid(cal.slope * -4 + cal.intercept))
  })

  it("trains deterministic GBDT ensembles with exact additive Saabas attributions and bounded traversal", () => {
    expect(trainGbdt([], new Uint8Array()).trees).toEqual([])
    const one = new Float64Array(FEATURE_COUNT)
    expect(trainGbdt([one, one], Uint8Array.from([0, 0])).trees).toEqual([])
    expect(trainGbdt([one, one], Uint8Array.from([1, 1])).trees).toEqual([])
    expect(
      trainGbdt(Array.from({ length: 12 }, () => one), Uint8Array.from([0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1])).trees
    ).toEqual([])

    const vectors: Array<Float64Array> = []
    const labels = new Uint8Array(120)
    for (let i = 0; i < 120; i++) {
      const v = new Float64Array(FEATURE_COUNT)
      const isFail = i % 4 === 0
      labels[i] = isFail ? 1 : 0
      v[FI.sameProject] = isFail ? 1 : 0
      v[FI.fileTargetMaxRate] = isFail ? 0.5 + (i % 10) * 0.04 : (i % 10) * 0.01
      v[FI.targetDurationLog] = i / 120
      v[FI.directTestFileMatch] = i === 119 ? 1 : 0
      v[FI.graphReachable] = 1
      vectors.push(v)
    }

    const opts = { ...defaultTrainOptions, numTrees: 12, maxDepth: 3, maxBins: 8, seed: 1337 }
    const first = trainGbdt(vectors, labels, opts)
    const second = trainGbdt(vectors, labels, opts)
    expect(first.trees.length).toBeGreaterThan(0)
    expect(first).toEqual(second)

    const coldEval = evaluateEnsemble(first.baseLogOdds, first.trees, 0, vectors[0]!)
    expect(coldEval.rawLogOdds).toBeCloseTo(structuralPrior(vectors[0]!).logOdds, 6)

    const fullTree = evaluateEnsemble(first.baseLogOdds, first.trees, 1, vectors[0]!)
    const rootSum = first.trees.reduce((sum, tree) => sum + tree.value[0]!, 0)
    const contribSum = fullTree.contributions.reduce((sum, value) => sum + value, 0)
    expect(first.baseLogOdds + rootSum + contribSum).toBeCloseTo(fullTree.rawLogOdds, 6)

    // P1-8 regression: cyclic corrupt tree cannot hang evaluateEnsemble
    const cyclicTree = { feature: [0], threshold: [1], left: [0], right: [0], value: [0.5] }
    expect(evaluateEnsemble(0, [cyclicTree], 1, vectors[0]!).rawLogOdds).toBe(0.5)

    const model = {
      baseLogOdds: first.baseLogOdds,
      trees: first.trees,
      gbdtWeight: 0.8,
      calibrator: { slope: 1.1, intercept: 0 }
    }
    const posPred = predictVector(model, vectors[0]!)
    const negPred = predictVector(model, vectors[1]!)
    expect(posPred.probability).toBeGreaterThan(negPred.probability)
    expect(posPred.topSignals.length).toBeGreaterThan(0)
  })

  it("deeply validates trees, full model schemas and SHA-256 tamper digests (P1-8)", () => {
    expect(validateDecisionTree(null)).toBe(false)
    expect(validateDecisionTree({ feature: "bad" })).toBe(false)
    expect(validateDecisionTree({ feature: [], threshold: [], left: [], right: [], value: [] })).toBe(false)
    expect(validateDecisionTree({ feature: [-1], threshold: [Number.NaN], left: [-1], right: [-1], value: [0] })).toBe(
      false
    )
    expect(validateDecisionTree({ feature: [999], threshold: [0], left: [1], right: [1], value: [0] })).toBe(false)
    // Cyclic / backward child indices rejected
    expect(
      validateDecisionTree({ feature: [0, -1], threshold: [0, 0], left: [0, -1], right: [1, -1], value: [0, 0] })
    ).toBe(false)
    expect(
      validateDecisionTree({ feature: [0, -1], threshold: [0, 0], left: [1, -1], right: [9, -1], value: [0, 0] })
    ).toBe(false)
    expect(
      validateDecisionTree({
        feature: [0, -1, -1],
        threshold: [0.5, 0, 0],
        left: [1, -1, -1],
        right: [2, -1, -1],
        value: [0, -0.2, 0.3]
      })
    ).toBe(true)

    const obs = Array.from({ length: 12 }, (_, i) => ({
      commit: `c-${i}`,
      at: 1_700_000_000_000 + i * DAY_MS,
      target: "//pkg/a:unit",
      project: "pkg/a",
      files: ["pkg/a/src/a.ts"],
      attempts: i % 2 === 0 ? [false] : [true],
      failed: i % 2 === 0,
      flaky: false,
      durationMs: 500,
      graphDistance: 0
    }))
    const valid = trainPredictiveModel(obs, defaultPredictiveConfig, { numTrees: 4, seed: 11 })
    expect(validatePredictiveModel(valid)).toBe(true)

    // Mutating thresholds, provenance, history or evidence breaks SHA-256 digest validation
    expect(validatePredictiveModel(null)).toBe(false)
    expect(validatePredictiveModel({ ...valid, schemaVersion: 999 })).toBe(false)
    expect(validatePredictiveModel({ ...valid, provenance: "bad" })).toBe(false)
    expect(validatePredictiveModel({ ...valid, seed: 1.5 })).toBe(false)
    expect(validatePredictiveModel({ ...valid, gbdtWeight: 2 })).toBe(false)
    expect(validatePredictiveModel({ ...valid, baselineBrier: -1 })).toBe(false)
    expect(validatePredictiveModel({ ...valid, calibrator: { slope: -1, intercept: 0 } })).toBe(false)
    expect(
      validatePredictiveModel({
        ...valid,
        trees: [{ feature: [0], threshold: [0], left: [0], right: [0], value: [0] }]
      })
    ).toBe(false)
    expect(validatePredictiveModel({ ...valid, calibrationHistogram: [0.5] })).toBe(false)
    expect(validatePredictiveModel({ ...valid, history: null })).toBe(false)
    expect(validatePredictiveModel({ ...valid, frozenCutoffs: {} })).toBe(false)
    expect(validatePredictiveModel({ ...valid, evidence: {} })).toBe(false)
    expect(validatePredictiveModel({ ...valid, drift: {} })).toBe(false)
    expect(validatePredictiveModel({ ...valid, receipt: {} })).toBe(false)
    expect(validatePredictiveModel({ ...valid, stageCalibrations: {} })).toBe(false)

    // Tampering with thresholds or evidence without recomputing digest fails validation
    const tamperedStage = {
      ...valid,
      stageCalibrations: {
        ...valid.stageCalibrations,
        pr: { ...valid.stageCalibrations.pr, scoreCutoff: 0.99 }
      }
    }
    expect(modelDigestOf(tamperedStage)).not.toBe(valid.receipt.modelDigest)
    expect(validatePredictiveModel(tamperedStage)).toBe(false)
    expect(sealVerifiedModel(tamperedStage)).toBeUndefined()
    const sealedCopy = sealVerifiedModel(structuredClone(valid))
    expect(sealedCopy).toBeDefined()
    expect(Object.isFrozen(sealedCopy)).toBe(true)
    expect(validatePredictiveModel(sealedCopy)).toBe(true)
    const untrustedMarked = markTrustedModel(tamperedStage)
    expect(validatePredictiveModel(untrustedMarked)).toBe(false)
  })
})
