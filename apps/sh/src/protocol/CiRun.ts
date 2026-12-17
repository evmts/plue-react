import { Schema } from "effect"

const Milliseconds = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

export const CiResult = Schema.Struct({
  label: Schema.String,
  needs: Schema.optionalKey(Schema.Array(Schema.String)),
  status: Schema.Literals(["waiting", "running", "ran", "hit", "failed", "skipped"]),
  durationMs: Schema.optionalKey(Milliseconds),
  reason: Schema.optionalKey(Schema.String),
  /** Recorded cost of the reused work, never the current lookup or wall time. */
  savedMs: Schema.optionalKey(Milliseconds),
})
export type CiResult = typeof CiResult.Type

export const CiRun = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  status: Schema.Literals(["running", "passed", "failed", "interrupted"]),
  durationMs: Milliseconds,
  revision: Schema.optionalKey(Schema.Number),
  results: Schema.Array(CiResult),
})
export type CiRun = typeof CiRun.Type
