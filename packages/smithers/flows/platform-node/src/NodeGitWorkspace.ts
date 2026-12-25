/**
 * Named copy-on-write Git views for trusted local repositories. Creating a
 * view requires APFS or Linux reflinks. Commands run only through the local
 * isolation facility. Existing views retain their .git/smithers-ci catalog.
 *
 * @since 1.0.0
 */

import * as NamedWorkspace from "@smthrs/sandbox/NamedWorkspace"
import * as Layer from "effect/Layer"
import { open, type TrustedRepository } from "./internal/GitWorkspace.vibe"

export { open, type TrustedRepository, workspace } from "./internal/GitWorkspace.vibe"
export { canRemove } from "./internal/GitWorkspaceHost.ts"
export { macBaseProfile } from "./internal/GitWorkspaceSandbox.ts"

/**
 * The inspected state of a named view.
 *
 * @category models
 * @since 1.0.0
 */
export type View = NamedWorkspace.View

/**
 * Service tag shared by the CLI and host applications.
 *
 * @category services
 * @since 1.0.0
 */
export const Worktrees = NamedWorkspace.Service

/**
 * A refused or failed workspace operation.
 *
 * @category errors
 * @since 1.0.0
 */
export const WorkspaceFailure = NamedWorkspace.WorkspaceFailure

/** Bind the durable local catalog to the host-selected trusted checkout.
 * @category layers
 * @since 1.0.0
 */
export const layer = (repository: TrustedRepository) => Layer.effect(Worktrees, open(repository))
