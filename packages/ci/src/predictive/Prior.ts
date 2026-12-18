/**
 * Cold-start structural prior, probability math, strictly monotonic Platt
 * calibration, Brier scoring and top feature attribution formatting.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { FeatureContribution } from "./Contract.ts"
import { FEATURE_COUNT, FEATURE_NAMES, FI } from "./Signals.ts"

/**
 * Strictly monotonic Platt probability calibrator: `sigmoid(slope * margin + intercept)`.
 *
 * @category models
 * @since 1.0.0
 */
export interface PlattCalibrator {
  readonly slope: number
  readonly intercept: number
}

/**
 * Numerically stable logistic sigmoid bounded to `[1e-9, 1 - 1e-9]`.
 *
 * @category math
 * @since 1.0.0
 * @throws {never}
 */
export const sigmoid = (value: number): number => {
  if (value >= 20) return 1 - 1e-9
  if (value <= -20) return 1e-9
  const prob = 1 / (1 + Math.exp(-value))
  return Math.max(1e-9, Math.min(1 - 1e-9, prob))
}

/**
 * Log-odds inverse of `sigmoid`, clamped safely away from infinities.
 *
 * @category math
 * @since 1.0.0
 * @throws {never}
 */
export const logit = (probability: number): number => {
  const clamped = Math.max(1e-6, Math.min(1 - 1e-6, probability))
  return Math.log(clamped / (1 - clamped))
}

/**
 * Zero-history structural prior combining dependency distance, lexical/path
 * affinity, docs-only detection, build/config escalation and online Bayesian
 * co-failure signals.
 *
 * @category modeling
 * @since 1.0.0
 * @throws {never}
 */
export const structuralPrior = (
  features: Float64Array
): { readonly logOdds: number; readonly contributions: Float64Array } => {
  const contributions = new Float64Array(FEATURE_COUNT)
  let margin = -3.4
  const add = (index: number, delta: number): void => {
    contributions[index] = contributions[index]! + delta
    margin += delta
  }

  const reachable = features[FI.graphReachable] ?? 0
  const distNorm = features[FI.graphDistanceNorm] ?? 1
  const sameProject = features[FI.sameProject] ?? 0
  const dirPrefix = features[FI.maxDirPrefixRatio] ?? 0
  const tokenDice = features[FI.tokenOverlapDice] ?? 0
  const directTest = features[FI.directTestFileMatch] ?? 0
  const kindPrior = features[FI.targetKindPrior] ?? 0.55
  const docsOnly = features[FI.docsOnlyChange] ?? 0
  const docsMatch = features[FI.docsTargetMatch] ?? 0
  const configChange = features[FI.configBuildChange] ?? 0

  if (docsOnly > 0.5 && configChange < 0.5) {
    if (docsMatch > 0.5) add(FI.docsTargetMatch, 3.0)
    else add(FI.docsOnlyChange, -2.0)
  }
  if (configChange > 0.5) add(FI.configBuildChange, 2.3)
  if (directTest > 0.5) add(FI.directTestFileMatch, 2.4)
  if (sameProject > 0.5) add(FI.sameProject, 1.8)
  if (reachable > 0.5) {
    add(FI.graphDistanceNorm, 1.5 * (1 - distNorm))
  } else if (sameProject < 0.5 && dirPrefix < 0.05 && tokenDice < 0.05 && configChange < 0.5) {
    add(FI.graphReachable, -2.1)
  }
  if (dirPrefix > 0) add(FI.maxDirPrefixRatio, 1.2 * dirPrefix)
  if (tokenDice > 0) add(FI.tokenOverlapDice, 1.4 * tokenDice)
  add(FI.targetKindPrior, (kindPrior - 0.5) * 1.6)

  // Compiler/AST, import-closure, target-graph and test-unit signals (critical for newly-red checks)
  const directInput = features[FI.directInputMatch] ?? 0
  const affectedInputRatio = features[FI.affectedInputRatio] ?? 0
  const conservativeSel = features[FI.conservativeSelection] ?? 0
  const importReachable = features[FI.importReachable] ?? 0
  const importDistNorm = features[FI.importDistanceNorm] ?? 1
  const symbolOverlap = features[FI.symbolOverlapRatio] ?? 0
  const affectedTestRatio = features[FI.affectedTestFileRatio] ?? 0
  const exportSigChange = features[FI.exportedSignatureChange] ?? 0
  const runtimeBody = features[FI.runtimeBodyChange] ?? 0
  const typeOnly = features[FI.typeOnlyChange] ?? 0
  const commentOnly = features[FI.commentOnlyChange] ?? 0
  const openImport = features[FI.hasOpenImport] ?? 0
  const directSrcToTest = features[FI.directSourceToTestHit] ?? 0

  if (directInput > 0.5) add(FI.directInputMatch, 1.5)
  if (affectedInputRatio > 0) add(FI.affectedInputRatio, 0.9 * affectedInputRatio)
  if (importReachable > 0.5) {
    add(FI.importReachable, 1.1)
    add(FI.importDistanceNorm, 2.2 * (1 - importDistNorm))
  }
  if (directSrcToTest > 0.5) add(FI.directSourceToTestHit, 1.8)
  if (symbolOverlap > 0) add(FI.symbolOverlapRatio, 2.2 * symbolOverlap)
  if (affectedTestRatio > 0) add(FI.affectedTestFileRatio, 0.9 * affectedTestRatio)
  if (exportSigChange > 0.5) add(FI.exportedSignatureChange, 1.5)
  if (runtimeBody > 0.5) add(FI.runtimeBodyChange, 0.8)
  if (openImport > 0.5) add(FI.hasOpenImport, 0.4)
  if (commentOnly > 0.5 && configChange < 0.5) {
    if (kindPrior > 0.45) add(FI.commentOnlyChange, -3.6)
  }
  if (typeOnly > 0.5) {
    if (kindPrior >= 0.45 && kindPrior <= 0.65) add(FI.typeOnlyChange, 1.1)
    else add(FI.typeOnlyChange, -1.2)
  }
  if (conservativeSel > 0.5 && importReachable < 0.5 && directInput < 0.5) {
    add(FI.conservativeSelection, -1.7)
  }

  const fileMax = features[FI.fileTargetMaxRate] ?? 0
  const fileNoisyOr = features[FI.fileTargetNoisyOr] ?? 0
  const fileEver = features[FI.fileTargetEverFailed] ?? 0
  const fileRecency = features[FI.fileTargetRecency] ?? 0
  const dirMax = features[FI.dirTargetMaxRate] ?? 0
  const extMax = features[FI.extTargetMaxRate] ?? 0
  const projPair = features[FI.projectPairRate] ?? 0
  const fail7 = features[FI.targetFailRate7d] ?? 0
  const failDecayed = features[FI.targetFailRateDecayed] ?? 0
  const streak = features[FI.targetFailStreakLog] ?? 0
  const flake28 = features[FI.targetFlakeRate28d] ?? 0
  const novelty = features[FI.targetNovelty] ?? 0
  const transitionRate = features[FI.targetTransitionRate] ?? 0
  const surfaceAffinity = features[FI.surfaceAffinity] ?? 0

  if (fileMax > 0) add(FI.fileTargetMaxRate, 3.4 * fileMax)
  if (fileNoisyOr > 0) add(FI.fileTargetNoisyOr, 1.6 * fileNoisyOr)
  if (fileEver > 0.5) add(FI.fileTargetEverFailed, 1.1)
  if (fileRecency > 0) add(FI.fileTargetRecency, 1.3 * fileRecency)
  if (dirMax > 0) add(FI.dirTargetMaxRate, 2.0 * dirMax)
  if (extMax > 0) add(FI.extTargetMaxRate, 1.0 * extMax)
  if (projPair > 0) add(FI.projectPairRate, 1.4 * projPair)
  if (fail7 > 0) add(FI.targetFailRate7d, 1.8 * fail7)
  if (failDecayed > 0) add(FI.targetFailRateDecayed, 2.2 * failDecayed)
  if (streak > 0) add(FI.targetFailStreakLog, 0.5 * streak)
  if (transitionRate > 0) add(FI.targetTransitionRate, 1.6 * transitionRate)
  if (surfaceAffinity > 0) add(FI.surfaceAffinity, 1.8 * surfaceAffinity)
  if (flake28 > 0.2 && fail7 < 0.05) add(FI.targetFlakeRate28d, -0.5 * flake28)
  if (novelty > 0.5) add(FI.targetNovelty, 0.6 * novelty)

  return { logOdds: margin, contributions }
}

/**
 * Compute smooth shrinkage blend weight between trained GBDT (`1`) and
 * cold-start structural prior (`0`).
 *
 * @category modeling
 * @since 1.0.0
 * @throws {never}
 */
export const gbdtBlendWeight = (genuineFailures: number, treeCount: number): number => {
  if (treeCount === 0 || genuineFailures <= 0) return 0
  return genuineFailures / (genuineFailures + 15)
}

/**
 * Fit a strictly monotonic L2-regularized Platt calibrator via damped
 * Newton-Raphson on a strictly chronological calibration slice.
 *
 * @category calibration
 * @since 1.0.0
 * @throws {never}
 */
export const fitPlattCalibrator = (
  rawMargins: ReadonlyArray<number>,
  labels: Uint8Array
): PlattCalibrator => {
  const n = rawMargins.length
  if (n === 0) return { slope: 1, intercept: 0 }
  let positives = 0
  for (let i = 0; i < n; i++) if (labels[i] === 1) positives += 1
  if (positives === 0 || positives === n) {
    return { slope: 1, intercept: logit((positives + 0.5) / (n + 1)) }
  }

  const targetPos = (positives + 1) / (positives + 2)
  const targetNeg = 1 / (n - positives + 2)
  const reg = 0.1
  const loss = (aVal: number, bVal: number): number => {
    let sum = 0.5 * reg * ((aVal - 1) * (aVal - 1) + bVal * bVal)
    for (let i = 0; i < n; i++) {
      const z = aVal * rawMargins[i]! + bVal
      const t = labels[i] === 1 ? targetPos : targetNeg
      sum += (z >= 0 ? z + Math.log1p(Math.exp(-z)) : Math.log1p(Math.exp(z))) - t * z
    }
    return sum
  }

  let a = 1
  let b = 0
  let curLoss = loss(a, b)

  for (let iter = 0; iter < 30; iter++) {
    let gA = reg * (a - 1)
    let gB = reg * b
    let hAA = reg
    let hBB = reg
    let hAB = 0
    for (let i = 0; i < n; i++) {
      const x = rawMargins[i]!
      const t = labels[i] === 1 ? targetPos : targetNeg
      const p = sigmoid(a * x + b)
      const diff = p - t
      const w = Math.max(1e-6, p * (1 - p))
      gA += diff * x
      gB += diff
      hAA += w * x * x
      hBB += w
      hAB += w * x
    }
    const det = hAA * hBB - hAB * hAB
    const stepA = (hBB * gA - hAB * gB) / det
    const stepB = (hAA * gB - hAB * gA) / det
    let scale = 1
    let improved = false
    while (scale >= 1e-4) {
      const nextA = Math.max(0.05, Math.min(8, a - scale * stepA))
      const nextB = Math.max(-12, Math.min(12, b - scale * stepB))
      const nextLoss = loss(nextA, nextB)
      if (nextLoss < curLoss - 1e-9) {
        a = nextA
        b = nextB
        curLoss = nextLoss
        improved = true
        break
      }
      scale *= 0.5
    }
    if (!improved) break
  }
  return { slope: a, intercept: b }
}

/**
 * Extract the top `limit` feature attributions ordered by absolute magnitude.
 *
 * @category explainability
 * @since 1.0.0
 * @throws {never}
 */
export const topFeatureSignals = (
  features: Float64Array,
  contributions: Float64Array,
  limit = 3
): ReadonlyArray<FeatureContribution> => {
  const ranked: Array<{ readonly index: number; readonly abs: number; readonly contribution: number }> = []
  for (let f = 0; f < FEATURE_COUNT; f++) {
    const contribution = contributions[f]!
    const abs = Math.abs(contribution)
    if (abs > 1e-6) ranked.push({ index: f, abs, contribution })
  }
  ranked.sort((a, b) => b.abs - a.abs || a.index - b.index)
  return ranked.slice(0, limit).map((item) => ({
    feature: FEATURE_NAMES[item.index]!,
    value: Number(features[item.index]!.toFixed(6)),
    contribution: Number(item.contribution.toFixed(6)),
    direction: item.contribution > 0 ? "increases-risk" : "decreases-risk"
  }))
}

/**
 * Compute Brier score (mean squared probability error) for calibration quality.
 *
 * @category calibration
 * @since 1.0.0
 * @throws {never}
 */
export const brierScore = (probabilities: ReadonlyArray<number>, labels: Uint8Array): number => {
  if (probabilities.length === 0) return 0
  let total = 0
  for (let i = 0; i < probabilities.length; i++) {
    const diff = probabilities[i]! - labels[i]!
    total += diff * diff
  }
  return total / probabilities.length
}

/**
 * Compute a 10-bin normalized probability histogram for PSI drift monitoring.
 *
 * @category calibration
 * @since 1.0.0
 * @throws {never}
 */
export const scoreHistogram = (probabilities: ReadonlyArray<number>): ReadonlyArray<number> => {
  const bins = Array.from({ length: 10 }, () => 0)
  if (probabilities.length === 0) return bins.map(() => 0.1)
  for (const p of probabilities) {
    const index = Math.max(0, Math.min(9, Math.floor(p * 10)))
    bins[index] = bins[index]! + 1
  }
  return bins.map((count) => count / probabilities.length)
}
