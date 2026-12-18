/**
 * Failures raised by the synchronous Git host and asynchronous SFS operations.
 * @since 1.0.0
 */

type WorkspaceHostTag =
  | "GitConflict"
  | "GitIdentity"
  | "GitIsolation"
  | "GitLock"
  | "GitMissing"
  | "GitName"
  | "GitPatch"
  | "GitStorage"
  | "GitSubmodule"
  | "GitVolume"
  | "SfsCleanup"
  | "SfsConflict"
  | "SfsDaemon"
  | "SfsDelta"
  | "SfsDiscard"
  | "SfsIdentity"
  | "SfsJournal"
  | "SfsMount"
  | "SfsParent"
  | "SfsSeal"
  | "SfsSnapshot"
  | "SfsTransport"
  | "SfsView"

/**
 * A host failure before the workspace service maps it to its public error.
 * Keep the native Error name, cause and serialization of diagnostic fields.
 *
 * @category errors
 * @since 1.0.0
 */
export class WorkspaceHostError extends Error {
  readonly #tag: WorkspaceHostTag

  constructor(tag: WorkspaceHostTag, message: string, options?: ErrorOptions) {
    super(message, options)
    this.#tag = tag
  }

  get _tag(): WorkspaceHostTag {
    return this.#tag
  }
}
