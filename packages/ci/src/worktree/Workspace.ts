/**
 * Detached Git worktrees with a single immutable checkout per commit and
 * copy-on-write private files. All command state lives in Git's common dir.
 *
 * @since 1.0.0
 */

import { bind } from "./Local.vibe"

/**
 * Disk figures describe logical file bytes, not blocks owned exclusively by
 * this worktree. Changed files can still share untouched extents with the base.
 *
 * @category models
 * @since 1.0.0
 */
export interface View {
  readonly name: string
  readonly path: string
  readonly base: string
  readonly started: boolean
  readonly edits: number
  readonly changedBytes: number
  readonly ignoredBytes: number
  readonly ignoredFiles: number
  readonly sharedSourceBytes: number
  readonly removable: boolean
}

/**
 * Create independent editable views of committed files in trusted local Git
 * repositories. No push, fetch, checkout of the caller's edits or cloud session.
 *
 * @category constructors
 * @since 1.0.0
 */
export const workspace = bind
