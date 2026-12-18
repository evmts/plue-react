/**
 * Pure-TypeScript histogram Newton Gradient Boosted Decision Trees (GBDT)
 * with exact tree-path feature attribution and deterministic model digests.
 *
 * @throws {never}
 * @since 1.0.0
 */

import {
  type DatasetProvenance,
  type DriftState,
  type EvidenceVerdict,
  FEATURE_VERSION,
  type FeatureContribution,
  type FrozenPolicyCutoffs,
  type ReproducibilityReceipt,
  SCHEMA_VERSION,
  type Stage,
  type StageCalibration
} from "./Contract.ts"
import type { SerializedHistorySummary } from "./Features.ts"
import { logit, type PlattCalibrator, sigmoid, structuralPrior, topFeatureSignals } from "./Prior.ts"
import { canonicalDigest } from "./Rules.ts"
import { FEATURE_COUNT, FI } from "./Signals.ts"

const EXCLUDED_GBDT_FEATURES = new Set<number>([
  FI.targetDurationLog,
  FI.targetNovelty,
  FI.priorTargetFailed
])

const MONOTONE_CONSTRAINTS: Int8Array = (() => {
  const m = new Int8Array(FEATURE_COUNT)
  const inc = [
    FI.graphReachable,
    FI.sameProject,
    FI.maxDirPrefixRatio,
    FI.tokenOverlapDice,
    FI.directTestFileMatch,
    FI.targetKindPrior,
    FI.docsTargetMatch,
    FI.configBuildChange,
    FI.fileTargetMaxRate,
    FI.fileTargetNoisyOr,
    FI.fileTargetEverFailed,
    FI.fileTargetRecency,
    FI.dirTargetMaxRate,
    FI.extTargetMaxRate,
    FI.projectPairRate,
    FI.targetFailRate7d,
    FI.targetFailRate14d,
    FI.targetFailRate28d,
    FI.targetFailRate56d,
    FI.targetFailRateDecayed,
    FI.targetFailStreakLog,
    FI.directInputMatch,
    FI.affectedInputRatio,
    FI.importReachable,
    FI.symbolOverlapRatio,
    FI.affectedTestFilesLog,
    FI.affectedTestFileRatio,
    FI.exportedSignatureChange,
    FI.runtimeBodyChange,
    FI.directSourceToTestHit,
    FI.targetTransitionRate,
    FI.surfaceAffinity
  ]
  for (const f of inc) m[f] = 1
  const dec = [
    FI.graphDistanceNorm,
    FI.importDistanceNorm,
    FI.commentOnlyChange
  ]
  for (const f of dec) m[f] = -1
  return m
})()

/**
 * Compact flat-array binary regression tree storing regularized node values at
 * both internal and leaf nodes for O(depth) Saabas tree-path attribution.
 *
 * @category models
 * @since 1.0.0
 */
export interface DecisionTree {
  readonly feature: ReadonlyArray<number>
  readonly threshold: ReadonlyArray<number>
  readonly left: ReadonlyArray<number>
  readonly right: ReadonlyArray<number>
  readonly value: ReadonlyArray<number>
}

/**
 * Training hyperparameters for histogram Newton GBDT.
 *
 * @category models
 * @since 1.0.0
 */
export interface TrainOptions {
  readonly numTrees: number
  readonly maxDepth: number
  readonly learningRate: number
  readonly lambda: number
  readonly minChildWeight: number
  readonly minGain: number
  readonly maxBins: number
  readonly maxPosWeight: number
  readonly subsample: number
  readonly colsample: number
  readonly seed: number
}

/**
 * Default GBDT training parameters tuned for sparse CI failure prediction.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultTrainOptions: TrainOptions = {
  numTrees: 48,
  maxDepth: 4,
  learningRate: 0.1,
  lambda: 3,
  minChildWeight: 2,
  minGain: 0.05,
  maxBins: 24,
  maxPosWeight: 12,
  subsample: 0.85,
  colsample: 0.8,
  seed: 20261214
}

/**
 * Serializable Predictive CI model artifact containing the trained GBDT
 * ensemble, calibrator, blend weight, history summary, per-stage calibrations,
 * evidence verdict and reproducibility receipt.
 *
 * @category models
 * @since 1.0.0
 */
export interface PredictiveModel {
  readonly schemaVersion: number
  readonly featureVersion: string
  readonly provenance: DatasetProvenance
  readonly seed: number
  readonly baseLogOdds: number
  readonly gbdtWeight: number
  readonly trees: ReadonlyArray<DecisionTree>
  readonly calibrator: PlattCalibrator
  readonly history: SerializedHistorySummary
  readonly stageCalibrations: Readonly<Record<Stage, StageCalibration>>
  readonly frozenCutoffs: FrozenPolicyCutoffs
  readonly evidence: EvidenceVerdict
  readonly baselineBrier: number
  readonly calibrationHistogram: ReadonlyArray<number>
  readonly drift: DriftState
  readonly receipt: ReproducibilityReceipt
}

/**
 * Single-target estimate with exact additive feature attributions.
 *
 * @category models
 * @since 1.0.0
 */
export interface PredictionDetail {
  readonly probability: number
  readonly rawLogOdds: number
  readonly contributions: Float64Array
  readonly topSignals: ReadonlyArray<FeatureContribution>
}

const createPrng = (seed: number): () => number => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

interface Binning {
  readonly thresholds: ReadonlyArray<Float64Array>
  readonly binCounts: Int32Array
  readonly matrix: Uint8Array
}

const buildBins = (vectors: ReadonlyArray<Float64Array>, maxBins: number): Binning => {
  const n = vectors.length
  const thresholds: Array<Float64Array> = []
  const binCounts = new Int32Array(FEATURE_COUNT)
  const matrix = new Uint8Array(n * FEATURE_COUNT)
  const scratch = new Float64Array(n)

  for (let f = 0; f < FEATURE_COUNT; f++) {
    for (let i = 0; i < n; i++) scratch[i] = vectors[i]![f]!
    scratch.sort()
    const cuts: Array<number> = []
    if (n > 1 && scratch[0]! < scratch[n - 1]!) {
      const step = Math.max(1, Math.floor(n / maxBins))
      let last = scratch[0]!
      for (let i = step; i < n; i += step) {
        const val = scratch[i]!
        if (val > last) {
          cuts.push((last + val) * 0.5)
          last = val
          if (cuts.length >= maxBins - 1) break
        }
      }
      if (cuts.length === 0) cuts.push((scratch[0]! + scratch[n - 1]!) * 0.5)
    }
    const cutArr = Float64Array.from(cuts)
    thresholds.push(cutArr)
    binCounts[f] = cutArr.length + 1
    for (let i = 0; i < n; i++) {
      const v = vectors[i]![f]!
      let lo = 0
      let hi = cutArr.length
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (v <= cutArr[mid]!) hi = mid
        else lo = mid + 1
      }
      matrix[i * FEATURE_COUNT + f] = lo
    }
  }
  return { thresholds, binCounts, matrix }
}

const clampValue = (v: number, minVal: number, maxVal: number): number => Math.max(minVal, Math.min(maxVal, v))

const leafObjective = (g: number, h: number, lambda: number, val: number): number =>
  -(g * val + 0.5 * (h + lambda) * val * val)

const fitTree = (
  binning: Binning,
  indices: Int32Array,
  gradients: Float64Array,
  hessians: Float64Array,
  selectedFeatures: ReadonlyArray<number>,
  options: TrainOptions
): DecisionTree => {
  const feature: Array<number> = []
  const threshold: Array<number> = []
  const left: Array<number> = []
  const right: Array<number> = []
  const value: Array<number> = []
  const histG = new Float64Array(options.maxBins)
  const histH = new Float64Array(options.maxBins)

  const buildNode = (nodeIndices: Int32Array, depth: number, minVal: number, maxVal: number): number => {
    let sumG = 0
    let sumH = 0
    for (let i = 0; i < nodeIndices.length; i++) {
      const idx = nodeIndices[i]!
      sumG += gradients[idx]!
      sumH += hessians[idx]!
    }
    const nodeVal = clampValue(-sumG / (sumH + options.lambda), minVal, maxVal)
    const nodeId = feature.length
    feature.push(-1)
    threshold.push(0)
    left.push(-1)
    right.push(-1)
    value.push(nodeVal)

    if (depth >= options.maxDepth || nodeIndices.length < 4 || sumH < options.minChildWeight * 2) return nodeId

    const parentObj = leafObjective(sumG, sumH, options.lambda, nodeVal)
    let bestGain = options.minGain
    let bestFeature = -1
    let bestBin = -1
    let bestLeftVal = nodeVal
    let bestRightVal = nodeVal

    for (let fi = 0; fi < selectedFeatures.length; fi++) {
      const f = selectedFeatures[fi]!
      const bins = binning.binCounts[f]!
      if (bins <= 1) continue
      const mono = MONOTONE_CONSTRAINTS[f]!
      histG.fill(0, 0, bins)
      histH.fill(0, 0, bins)
      for (let i = 0; i < nodeIndices.length; i++) {
        const idx = nodeIndices[i]!
        const bin = binning.matrix[idx * FEATURE_COUNT + f]!
        histG[bin] = histG[bin]! + gradients[idx]!
        histH[bin] = histH[bin]! + hessians[idx]!
      }
      let leftG = 0
      let leftH = 0
      for (let b = 0; b < bins - 1; b++) {
        leftG += histG[b]!
        leftH += histH[b]!
        const rightH = sumH - leftH
        if (leftH < options.minChildWeight || rightH < options.minChildWeight) continue
        const rightG = sumG - leftG
        const leftVal = clampValue(-leftG / (leftH + options.lambda), minVal, maxVal)
        const rightVal = clampValue(-rightG / (rightH + options.lambda), minVal, maxVal)
        if (mono === 1 && leftVal > rightVal) continue
        if (mono === -1 && leftVal < rightVal) continue
        const gain = leafObjective(leftG, leftH, options.lambda, leftVal) +
          leafObjective(rightG, rightH, options.lambda, rightVal) -
          parentObj
        if (gain > bestGain) {
          bestGain = gain
          bestFeature = f
          bestBin = b
          bestLeftVal = leftVal
          bestRightVal = rightVal
        }
      }
    }

    if (bestFeature === -1) return nodeId

    let leftCount = 0
    for (let i = 0; i < nodeIndices.length; i++) {
      if (binning.matrix[nodeIndices[i]! * FEATURE_COUNT + bestFeature]! <= bestBin) leftCount += 1
    }
    const leftIdx = new Int32Array(leftCount)
    const rightIdx = new Int32Array(nodeIndices.length - leftCount)
    let li = 0
    let ri = 0
    for (let i = 0; i < nodeIndices.length; i++) {
      const idx = nodeIndices[i]!
      if (binning.matrix[idx * FEATURE_COUNT + bestFeature]! <= bestBin) leftIdx[li++] = idx
      else rightIdx[ri++] = idx
    }

    const bestMono = MONOTONE_CONSTRAINTS[bestFeature]!
    const mid = 0.5 * (bestLeftVal + bestRightVal)
    const leftMin = bestMono === -1 ? mid : minVal
    const leftMax = bestMono === 1 ? mid : maxVal
    const rightMin = bestMono === 1 ? mid : minVal
    const rightMax = bestMono === -1 ? mid : maxVal

    feature[nodeId] = bestFeature
    threshold[nodeId] = binning.thresholds[bestFeature]![bestBin]!
    left[nodeId] = buildNode(leftIdx, depth + 1, leftMin, leftMax)
    right[nodeId] = buildNode(rightIdx, depth + 1, rightMin, rightMax)
    return nodeId
  }

  buildNode(indices, 0, -Infinity, Infinity)
  return { feature, threshold, left, right, value }
}

/**
 * Train a deterministic monotone-constrained histogram Newton GBDT classifier
 * on dense feature vectors and binary genuine-failure labels.
 *
 * @category training
 * @since 1.0.0
 * @throws {never}
 */
export const trainGbdt = (
  vectors: ReadonlyArray<Float64Array>,
  labels: Uint8Array,
  overrides: Partial<TrainOptions> = {},
  sampleWeights?: Float64Array
): { readonly baseLogOdds: number; readonly trees: ReadonlyArray<DecisionTree> } => {
  const options: TrainOptions = { ...defaultTrainOptions, ...overrides }
  const n = vectors.length
  if (n === 0) return { baseLogOdds: -4, trees: [] }

  let positives = 0
  for (let i = 0; i < n; i++) if (labels[i] === 1) positives += 1
  const negatives = n - positives
  const baseLogOdds = logit((positives + 0.5) / (n + 1))
  if (positives === 0 || negatives === 0) return { baseLogOdds, trees: [] }

  const posWeight = Math.max(1, Math.min(options.maxPosWeight, Math.sqrt(negatives / positives)))
  const effectiveOptions: TrainOptions = {
    ...options,
    minChildWeight: Math.max(options.minChildWeight, posWeight * 1.5),
    lambda: Math.max(options.lambda, 4)
  }
  const binning = buildBins(vectors, effectiveOptions.maxBins)
  const margins = new Float64Array(n).fill(baseLogOdds)
  const gradients = new Float64Array(n)
  const hessians = new Float64Array(n)
  const trees: Array<DecisionTree> = []
  const rand = createPrng(effectiveOptions.seed)

  const allFeatures: Array<number> = []
  for (let index = 0; index < FEATURE_COUNT; index++) {
    if (!EXCLUDED_GBDT_FEATURES.has(index)) allFeatures.push(index)
  }
  const colCount = Math.max(
    4,
    Math.min(allFeatures.length, Math.round(allFeatures.length * effectiveOptions.colsample))
  )

  for (let t = 0; t < effectiveOptions.numTrees; t++) {
    for (let i = 0; i < n; i++) {
      const p = sigmoid(margins[i]!)
      const y = labels[i]!
      const rowW = sampleWeights !== undefined ? sampleWeights[i]! : 1
      const w = rowW * (y === 1 ? posWeight : 1)
      gradients[i] = w * (p - y)
      hessians[i] = Math.max(1e-6, w * p * (1 - p))
    }

    const sampled: Array<number> = []
    for (let i = 0; i < n; i++) {
      if (labels[i] === 1 || rand() <= effectiveOptions.subsample) sampled.push(i)
    }
    const shuffled = [...allFeatures]
    for (let i = shuffled.length - 1; i > 0; i--) {
      const swap = Math.floor(rand() * (i + 1))
      const tmp = shuffled[i]!
      shuffled[i] = shuffled[swap]!
      shuffled[swap] = tmp
    }

    const tree = fitTree(
      binning,
      Int32Array.from(sampled),
      gradients,
      hessians,
      shuffled.slice(0, colCount),
      effectiveOptions
    )
    if (tree.feature.length <= 1) break
    trees.push(tree)

    for (let i = 0; i < n; i++) {
      const v = vectors[i]!
      let node = 0
      while (tree.feature[node]! !== -1) {
        node = v[tree.feature[node]!]! <= tree.threshold[node]! ? tree.left[node]! : tree.right[node]!
      }
      margins[i] = margins[i]! + effectiveOptions.learningRate * tree.value[node]!
    }
  }

  return {
    baseLogOdds,
    trees: trees.map((tree) => ({ ...tree, value: tree.value.map((v) => v * effectiveOptions.learningRate) }))
  }
}

/**
 * Evaluate raw blended log-odds and exact additive feature attributions for one
 * feature vector.
 *
 * @category inference
 * @since 1.0.0
 * @throws {never}
 */
export const evaluateEnsemble = (
  baseLogOdds: number,
  trees: ReadonlyArray<DecisionTree>,
  gbdtWeight: number,
  features: Float64Array
): { readonly rawLogOdds: number; readonly contributions: Float64Array } => {
  const prior = structuralPrior(features)
  if (gbdtWeight <= 0 || trees.length === 0) return { rawLogOdds: prior.logOdds, contributions: prior.contributions }

  const treeContrib = new Float64Array(FEATURE_COUNT)
  let treeMargin = baseLogOdds
  for (let t = 0; t < trees.length; t++) {
    const tree = trees[t]!
    const limit = tree.feature.length
    let node = 0
    let steps = 0
    while (steps < limit && tree.feature[node]! !== -1) {
      const f = tree.feature[node]!
      const next = features[f]! <= tree.threshold[node]! ? tree.left[node]! : tree.right[node]!
      if (next <= node || next >= limit) break
      treeContrib[f] = treeContrib[f]! + (tree.value[next]! - tree.value[node]!)
      node = next
      steps += 1
    }
    treeMargin += tree.value[node]!
  }

  const priorWeight = 1 - gbdtWeight
  const blended = new Float64Array(FEATURE_COUNT)
  for (let f = 0; f < FEATURE_COUNT; f++) {
    blended[f] = gbdtWeight * treeContrib[f]! + priorWeight * prior.contributions[f]!
  }
  return { rawLogOdds: gbdtWeight * treeMargin + priorWeight * prior.logOdds, contributions: blended }
}

/**
 * Estimate calibrated failure probability and top feature signals for one vector.
 *
 * @category inference
 * @since 1.0.0
 * @throws {never}
 */
export const predictVector = (
  model: Pick<PredictiveModel, "baseLogOdds" | "trees" | "gbdtWeight" | "calibrator">,
  features: Float64Array
): PredictionDetail => {
  const { contributions, rawLogOdds } = evaluateEnsemble(model.baseLogOdds, model.trees, model.gbdtWeight, features)
  const scaled = new Float64Array(FEATURE_COUNT)
  for (let f = 0; f < FEATURE_COUNT; f++) scaled[f] = contributions[f]! * model.calibrator.slope
  return {
    probability: sigmoid(model.calibrator.slope * rawLogOdds + model.calibrator.intercept),
    rawLogOdds,
    contributions: scaled,
    topSignals: topFeatureSignals(features, scaled, 3)
  }
}

/**
 * Compute deterministic SHA-256 model digest binding trained parameters,
 * provenance, history summary, stage calibrations, frozen cutoffs and evidence.
 *
 * @category hashing
 * @since 1.0.0
 * @throws {never}
 */
export const modelDigestOf = (
  model: Pick<
    PredictiveModel,
    | "provenance"
    | "seed"
    | "baseLogOdds"
    | "trees"
    | "gbdtWeight"
    | "calibrator"
    | "history"
    | "stageCalibrations"
    | "frozenCutoffs"
    | "evidence"
    | "baselineBrier"
    | "calibrationHistogram"
  >
): string =>
  canonicalDigest({
    schemaVersion: SCHEMA_VERSION,
    featureVersion: FEATURE_VERSION,
    provenance: model.provenance,
    seed: model.seed,
    baseLogOdds: model.baseLogOdds,
    gbdtWeight: model.gbdtWeight,
    calibrator: model.calibrator,
    trees: model.trees,
    history: model.history,
    stageCalibrations: model.stageCalibrations,
    frozenCutoffs: model.frozenCutoffs,
    evidence: model.evidence,
    baselineBrier: model.baselineBrier,
    calibrationHistogram: model.calibrationHistogram
  })
