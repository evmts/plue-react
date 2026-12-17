/**
 * Wire format of the ImportClosure target.
 *
 * @since 1.0.0
 */

import * as Schema from "effect/Schema"

/**
 * One file of a resolved import closure: a workspace-relative path and its
 * content digest.
 *
 * @category schemas
 * @since 0.1.0
 */
export const ClosureFile = Schema.Struct({
  path: Schema.String,
  digest: Schema.String
})

/**
 * One file of a resolved import closure.
 *
 * @category models
 * @since 0.1.0
 */
export type ClosureFile = typeof ClosureFile.Type

/**
 * One import a closure could not settle: the file that declared it and the
 * specifier as written (for a dynamic expression, its bounded source text).
 *
 * @category schemas
 * @since 0.1.0
 */
export const ClosureIssue = Schema.Struct({
  file: Schema.String,
  specifier: Schema.String
})

/**
 * One import a closure could not settle.
 *
 * @category models
 * @since 0.1.0
 */
export type ClosureIssue = typeof ClosureIssue.Type

/**
 * A resolved import closure: the sorted reachable file set with digests, the
 * sorted set of node_modules packages the closure imports, and the explicit
 * unresolved and dynamic rows. Unresolved and dynamic outcomes are carried on
 * the result, never dropped: consumers that need a complete file set fail
 * closed on them.
 *
 * @category schemas
 * @since 0.1.0
 */
export const ClosureResult = Schema.Struct({
  files: Schema.Array(ClosureFile),
  packages: Schema.Array(Schema.String),
  unresolved: Schema.Array(ClosureIssue),
  dynamic: Schema.Array(ClosureIssue)
})

/**
 * A resolved import closure.
 *
 * @category models
 * @since 0.1.0
 */
export type ClosureResult = typeof ClosureResult.Type
