/**
 * Portable evidence for candidate targets before execution.
 *
 * @since 1.0.0
 */

import * as Schema from "effect/Schema"

const nonNegInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const nonNegFinite = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const unitInterval = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(1))

/**
 * Pre-dispatch compiler, import-closure, target-graph and test-file impact
 * evidence for one candidate target. All fields are bounded numeric or boolean
 * summaries with no raw source text or credentials.
 *
 * @category schemas
 * @since 1.0.0
 */
export const TargetImpact = Schema.Struct({
  directInputMatch: Schema.Boolean,
  affectedInputRatio: unitInterval,
  conservativeSelection: Schema.Boolean,
  importReachable: Schema.Boolean,
  importDistance: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  symbolOverlapRatio: unitInterval,
  affectedTestFiles: nonNegInt,
  affectedTestFileRatio: unitInterval,
  exportedSignatureChange: Schema.Boolean,
  runtimeBodyChange: Schema.Boolean,
  typeOnlyChange: Schema.Boolean,
  commentOnlyChange: Schema.Boolean,
  hasOpenImport: Schema.Boolean,
  unitGranularity: Schema.Boolean
})

/**
 * A decoded `TargetImpact`.
 *
 * @category models
 * @since 1.0.0
 */
export type TargetImpact = typeof TargetImpact.Type

/**
 * Candidate target evaluated for a pending change before execution.
 *
 * @category schemas
 * @since 1.0.0
 */
export const CandidateTarget = Schema.Struct({
  target: Schema.NonEmptyString,
  project: Schema.String,
  graphDistance: Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1)),
  testCount: Schema.optionalKey(nonNegInt),
  expectedDurationMs: Schema.optionalKey(nonNegFinite),
  rule: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  mandatory: Schema.optionalKey(Schema.Boolean),
  dependencyCount: Schema.optionalKey(nonNegInt),
  dependentCount: Schema.optionalKey(nonNegInt),
  dependencies: Schema.optionalKey(Schema.Array(Schema.String)),
  impact: Schema.optionalKey(TargetImpact),
  affectedTestPaths: Schema.optionalKey(Schema.Array(Schema.String))
})

/**
 * A decoded `CandidateTarget`.
 *
 * @category models
 * @since 1.0.0
 */
export type CandidateTarget = typeof CandidateTarget.Type
