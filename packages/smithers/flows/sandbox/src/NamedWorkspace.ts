/**
 * Persistent editable views of a trusted repository. A view can outlive the
 * scope that created it. It is distinct from a sandbox provider or SFS lease.
 *
 * @since 1.0.0
 */

import * as Context from "effect/Context"
import * as Data from "effect/Data"
import type * as Effect from "effect/Effect"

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
 * A named view operation could not complete on this host.
 * @category errors
 * @since 1.0.0
 */
export class WorkspaceFailure extends Data.TaggedError("WorkspaceFailure")<{ readonly message: string }> {}

/**
 * A verified working-tree patch against an immutable base.
 * @category models
 * @since 1.0.0
 */
export interface Patch {
  readonly output: string
  readonly base: string
  readonly ignoredFiles: number
}

/**
 * A trusted local workspace catalog. Creation detaches a new view from a
 * committed revision. Commands require explicit isolated session startup.
 * Stopping a session preserves edits. Removal revalidates the view first.
 * @category models
 * @since 1.0.0
 */
export interface Catalog {
  readonly create: (name: string, from: string) => Effect.Effect<View, WorkspaceFailure>
  readonly list: () => Effect.Effect<ReadonlyArray<View>, WorkspaceFailure>
  readonly inspect: (name: string) => Effect.Effect<View, WorkspaceFailure>
  readonly remove: (name: string) => Effect.Effect<void, WorkspaceFailure>
  readonly exportPatch: (name: string, out: string) => Effect.Effect<Patch, WorkspaceFailure>
  readonly start: (name: string, workers: number) => Effect.Effect<void, WorkspaceFailure>
  readonly exec: (name: string, command: ReadonlyArray<string>) => Effect.Effect<number, WorkspaceFailure>
  readonly stop: (name: string) => Effect.Effect<void, WorkspaceFailure>
}

/**
 * Inject the repository selected by the host.
 * @category services
 * @since 1.0.0
 */
export class Service extends Context.Service<Service, Catalog>()("@smthrs/sandbox/NamedWorkspace") {}
