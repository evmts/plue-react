/**
 * Strict structural, acyclicity, finiteness and SHA-256 digest validation for
 * persisted `PredictiveModel` artifacts.
 *
 * Prevents corrupt or tampered models from hanging inference, producing NaNs
 * or bypassing evidence/threshold integrity.
 *
 * @throws {never}
 * @since 1.0.0
 */

import * as Schema from "effect/Schema"
import {
  DatasetProvenance,
  DriftState,
  EvidenceVerdict,
  FEATURE_VERSION,
  FrozenPolicyCutoffs,
  ReproducibilityReceipt,
  SCHEMA_VERSION,
  type Stage,
  StageCalibration
} from "./Contract.ts"
import { type DecisionTree, modelDigestOf, type PredictiveModel } from "./Gbdt.ts"
import { FEATURE_COUNT } from "./Signals.ts"

const STAGES: ReadonlyArray<Stage> = ["agent", "local", "draft", "pr", "merge", "release"]
const MAX_TREES = 512
const MAX_TREE_NODES = 2048
const verifiedFrozenModels = new WeakSet<object>()

const deepFreeze = <T>(value: T): T => {
  if (value === null || typeof value !== "object") return value
  for (const item of Object.values(value)) deepFreeze(item)
  return Object.freeze(value)
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const isFiniteNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value)

const isSchema = <A>(schema: Schema.Top, value: unknown): value is A => Schema.is(schema)(value)

/**
 * Validate that `tree` is a bounded, strictly forward-indexed acyclic decision
 * tree with valid feature indices and finite weights.
 *
 * @category validation
 * @since 1.0.0
 * @throws {never}
 */
export const validateDecisionTree = (tree: unknown): tree is DecisionTree => {
  if (!isRecord(tree)) return false
  const { feature, left, right, threshold, value } = tree
  if (
    !Array.isArray(feature) ||
    !Array.isArray(threshold) ||
    !Array.isArray(left) ||
    !Array.isArray(right) ||
    !Array.isArray(value)
  ) {
    return false
  }
  const len = feature.length
  if (
    len === 0 ||
    len > MAX_TREE_NODES ||
    threshold.length !== len ||
    left.length !== len ||
    right.length !== len ||
    value.length !== len
  ) {
    return false
  }
  for (let i = 0; i < len; i++) {
    const f = feature[i]
    const th = threshold[i]
    const l = left[i]
    const r = right[i]
    const v = value[i]
    if (!Number.isInteger(f) || !isFiniteNum(th) || !isFiniteNum(v)) return false
    if (f === -1) continue
    if (f < 0 || f >= FEATURE_COUNT) return false
    if (!Number.isInteger(l) || !Number.isInteger(r) || l <= i || r <= i || l >= len || r >= len) return false
  }
  return true
}

const isHistorySummary = (value: unknown): boolean => {
  if (!isRecord(value)) return false
  return isFiniteNum(value["totalRuns"]) &&
    isFiniteNum(value["totalFails"]) &&
    isFiniteNum(value["totalFlakes"]) &&
    isFiniteNum(value["lastObservedAt"]) &&
    isRecord(value["targets"]) &&
    isRecord(value["fileTargets"]) &&
    isRecord(value["dirTargets"]) &&
    isRecord(value["extTargets"]) &&
    isRecord(value["projectPairs"]) &&
    isRecord(value["fileCommits"]) &&
    (value["coFailPairs"] === undefined || isRecord(value["coFailPairs"]))
}

/**
 * Deeply validate a decoded `PredictiveModel` artifact including tree
 * acyclicity/bounds, stage calibrations, frozen cutoffs, history envelope and
 * exact SHA-256 digest integrity.
 *
 * @category validation
 * @since 1.0.0
 * @throws {never}
 */
export const validatePredictiveModel = (value: unknown): value is PredictiveModel => {
  if (!isRecord(value)) return false
  if (verifiedFrozenModels.has(value)) return true
  if (value["schemaVersion"] !== SCHEMA_VERSION || value["featureVersion"] !== FEATURE_VERSION) return false
  if (!isSchema(DatasetProvenance, value["provenance"])) return false
  if (!Number.isInteger(value["seed"]) || !isFiniteNum(value["baseLogOdds"])) return false
  if (!isFiniteNum(value["gbdtWeight"]) || value["gbdtWeight"] < 0 || value["gbdtWeight"] > 1) return false
  if (!isFiniteNum(value["baselineBrier"]) || value["baselineBrier"] < 0) return false

  const cal = value["calibrator"]
  if (!isRecord(cal) || !isFiniteNum(cal["slope"]) || cal["slope"] < 0 || !isFiniteNum(cal["intercept"])) return false

  const trees = value["trees"]
  if (!Array.isArray(trees) || trees.length > MAX_TREES || !trees.every(validateDecisionTree)) return false

  const hist = value["calibrationHistogram"]
  if (!Array.isArray(hist) || hist.length !== 10 || !hist.every((b) => isFiniteNum(b) && b >= 0)) return false

  if (!isHistorySummary(value["history"])) return false
  if (!isSchema(FrozenPolicyCutoffs, value["frozenCutoffs"])) return false
  if (!isSchema(EvidenceVerdict, value["evidence"])) return false
  if (!isSchema(DriftState, value["drift"])) return false
  if (!isSchema(ReproducibilityReceipt, value["receipt"])) return false

  const stageCals = value["stageCalibrations"]
  if (!isRecord(stageCals) || !STAGES.every((stage) => isSchema(StageCalibration, stageCals[stage]))) return false

  const candidate = value as unknown as PredictiveModel
  return candidate.provenance === candidate.receipt.provenance &&
    modelDigestOf(candidate) === candidate.receipt.modelDigest
}

/**
 * Validate `value` and, when valid, deep-freeze and cache its verified identity
 * so repeated in-memory scoring avoids redundant SHA-256 hashing without
 * allowing post-validation mutation.
 *
 * @category validation
 * @since 1.0.0
 * @throws {never}
 */
export const sealVerifiedModel = (value: unknown): PredictiveModel | undefined => {
  if (!validatePredictiveModel(value)) return undefined
  const frozen = deepFreeze(value)
  verifiedFrozenModels.add(frozen)
  return frozen
}

/**
 * Deep-freeze a freshly constructed model and register it if valid.
 *
 * @category validation
 * @since 1.0.0
 * @throws {never}
 */
export const markTrustedModel = (model: PredictiveModel): PredictiveModel => {
  const frozen = deepFreeze(model)
  if (validatePredictiveModel(frozen)) verifiedFrozenModels.add(frozen)
  return frozen
}
