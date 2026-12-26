import * as Schema from "effect/Schema"

/** Why a move was refused. Every refusal leaves both databases as they were. */
export const Code = Schema.Literals([
  /** This database holds no such run. */
  "not_found",
  /** A run outside the tree started this one; move the root instead. */
  "not_root",
  /** A step was still running when `within` ended. */
  "busy",
  /** The tree holds rows this capsule format does not carry. */
  "unsupported_state",
  /** A compensable step's snapshot lives in this host's repository. */
  "workspace_bound",
  /** A file the run recorded is not in the artifact store. */
  "artifacts_unavailable",
  /** The run is not where this operation needs it to be. */
  "wrong_state",
  /** The destination already holds a different run under this id. */
  "run_exists",
  /** The capsule names another database as its destination. */
  "wrong_destination",
  /** A later move of this run is already recorded here. */
  "stale",
  /** The destination's schema is older than the capsule's. */
  "schema_mismatch",
  /** The capsule is damaged, oversized, or not one. */
  "invalid_capsule",
  /** The database refused. */
  "persistence_failed"
])

export class HandoffError extends Schema.TaggedError<HandoffError>()("port-4402/HandoffError", {
  code: Code,
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown)
}) {}

export const refuse = (code: typeof Code.Type, message: string, cause?: unknown) =>
  new HandoffError({ code, message, ...(cause === undefined ? {} : { cause }) })
