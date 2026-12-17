/**
 * Platform-neutral SFS Copy-on-Write workspace service contract.
 *
 * Exposes one Effect service shared across local CI, hosted CI, cloud forks,
 * and detached/attached subagent sandboxes without importing any host/platform
 * modules (`node:*`, `Bun.*`, sockets, or filesystem).
 *
 * Host implementations (such as `@smthrs/platform-node`'s `NodeSfsWorkspace`)
 * pin immutable lowers, fork private CoW views, verify real mount identity,
 * collect non-authoritative shadow observation journals, and enforce cautious
 * teardown (draining handles, verifying mount ownership, quarantining failed
 * unmounts, and never recursively deleting a live mount).
 *
 * @since 1.0.0
 */

import * as Context from "effect/Context"
import * as Data from "effect/Data"
import type * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"

/**
 * Actual backing transport backing a workspace lease.
 *
 * `"clone-fallback"` is reported honestly whenever the host cannot mount SFS
 * (for example stock macOS where non-root `mount_nfs` returns `EACCES`) and
 * is never labeled `"fuse"` or `"nfs"`.
 *
 * @category models
 * @since 1.0.0
 */
export type BackendKind = "fuse" | "nfs" | "clone-fallback"

/**
 * Opt-in selection mode for SFS workspaces.
 *
 * - `"off"`: never use SFS (default).
 * - `"auto"`: use mounted SFS when verified available, else fall back cleanly
 *   to native clone/copy with `"clone-fallback"` reported honestly.
 * - `"required"`: fail visibly if a verified SFS mount cannot be established.
 * - `"shadow"`: mount SFS with shadow observation journaling alongside the
 *   existing kernel recorder; shadow evidence is never authoritative.
 *
 * @category models
 * @since 1.0.0
 */
export type Mode = "off" | "auto" | "required" | "shadow"

/**
 * Parses `SMTHRS_SFS` (or explicit setting) into a normalized {@link Mode}.
 * Defaults to `"off"` when unset or unrecognized.
 *
 * @category config
 * @since 1.0.0
 */
export const parseMode = (raw: string | undefined): Mode => {
  switch (raw?.trim().toLowerCase()) {
    case "1":
    case "true":
    case "auto":
      return "auto"
    case "required":
    case "strict":
      return "required"
    case "shadow":
      return "shadow"
    default:
      return "off"
  }
}

/**
 * Read-only host capability verdict emitted by `sfs doctor --json`.
 *
 * @category models
 * @since 1.0.0
 */
export interface DoctorReport {
  readonly platform: string
  readonly arch: string
  readonly uid: number
  readonly binarySha256: string
  readonly devFuseRw: boolean
  readonly fusermount3: boolean
  readonly noNewPrivs: boolean
  readonly mountNfs: boolean
  readonly macUsermount: number
  readonly fuseUsable: boolean
  readonly nfsUsable: boolean
  readonly recommendedBackend: BackendKind
  readonly shadowEvidenceOnly: true
  readonly reason?: string | undefined
}

/**
 * Pinned immutable snapshot registered in the daemon's local snapshot registry.
 *
 * @category models
 * @since 1.0.0
 */
export interface SnapshotRef {
  readonly snapshotId: string
  readonly manifestDigest: string
  readonly entryCount: number
  readonly blobCount: number
  readonly bytesCaptured: number
}

/**
 * Immutable provenance pinned at workspace acquisition or fork time.
 *
 * @category models
 * @since 1.0.0
 */
export interface BasePin {
  readonly tenant?: string | undefined
  readonly repo?: string | undefined
  readonly sourceRevision?: string | undefined
  readonly treeDigest: string
  readonly environmentImage?: string | undefined
  readonly generation?: number | undefined
  readonly parentSnapshotDigest?: string | undefined
}

/**
 * An acquired private workspace lease bound to a durable idempotency key.
 *
 * @category models
 * @since 1.0.0
 */
export interface Lease {
  readonly leaseId: string
  readonly idempotencyKey: string
  readonly viewId: string
  readonly root: string
  readonly backend: BackendKind
  readonly mountIdentity?: string | undefined
  readonly instanceId?: number | undefined
  readonly baseDigest: string
  readonly challenge?: string | undefined
  readonly observed: boolean
  /** Shadow evidence is explicitly non-authoritative until proven end-to-end. */
  readonly authoritative: false
  readonly pin?: BasePin | undefined
  readonly quarantined?: boolean | undefined
}

/**
 * One reply-boundary event from an SFS view's shadow observation journal.
 *
 * @category models
 * @since 1.0.0
 */
export interface ShadowEvent {
  readonly seq: number
  readonly kind:
    | "lookup_found"
    | "lookup_missing"
    | "getattr_found"
    | "getattr_missing"
    | "readlink"
    | "open_read"
    | "read_data"
    | "readdir"
    | "access"
    | "mutation_preimage"
  readonly path: string
  readonly entryKind: "file" | "dir" | "symlink" | null
  readonly mode: number
  readonly size: number
  readonly sha256: string
  readonly detail: string
}

/**
 * Bounded, hash-chained shadow observation journal exported from a view.
 *
 * @category models
 * @since 1.0.0
 */
export interface ShadowJournal {
  readonly format: "sfs-shadow-journal/1"
  readonly authoritative: false
  readonly viewId: string
  readonly instanceId: number
  readonly baseDigest: string
  readonly sealed: boolean
  readonly incomplete: boolean
  readonly overflowReason?: string | undefined
  readonly entryCount: number
  readonly chainSha256: string
  readonly receiptSha256: string
  readonly events: ReadonlyArray<ShadowEvent>
}

/**
 * Sealed receipt returned when freezing a view after handle drain / unmount.
 *
 * @category models
 * @since 1.0.0
 */
export interface SealReceipt {
  readonly viewId: string
  readonly sealed: true
  readonly authoritative: false
  readonly instanceId: number
  readonly baseDigest: string
  readonly entryCount?: number | undefined
  readonly incomplete?: boolean | undefined
  readonly receiptSha256?: string | undefined
}

/**
 * One dirty upper entry exported from a view (optionally including scratch paths).
 *
 * @category models
 * @since 1.0.0
 */
export interface DeltaEntry {
  readonly path: string
  readonly op: "put" | "mkdir" | "symlink" | "tombstone"
  readonly mode: number
  readonly size: number
  readonly sha256: string
  readonly target: string
}

/**
 * Dirty delta exported from a workspace view.
 *
 * @category models
 * @since 1.0.0
 */
export interface ViewDelta {
  readonly viewId: string
  readonly includeScratch: boolean
  readonly entries: ReadonlyArray<DeltaEntry>
}

/**
 * Options for pinning an immutable local directory snapshot.
 *
 * @category models
 * @since 1.0.0
 */
export interface PinLocalSnapshotOptions {
  readonly sourceDir: string
  readonly snapshotId?: string | undefined
  readonly exclude?: ReadonlyArray<string> | undefined
}

/**
 * Options for acquiring a private CoW workspace lease.
 *
 * @category models
 * @since 1.0.0
 */
export interface AcquireLeaseOptions {
  /** Durable idempotency key for this job, machine, or child execution. */
  readonly idempotencyKey: string
  readonly snapshotId?: string | undefined
  readonly parentViewId?: string | undefined
  readonly repoId?: string | undefined
  readonly sourceDir?: string | undefined
  readonly exclude?: ReadonlyArray<string> | undefined
  readonly includeDirty?: boolean | undefined
  readonly includeScratch?: boolean | undefined
  readonly writable?: boolean | undefined
  readonly ephemeral?: boolean | undefined
  readonly observed?: boolean | undefined
  readonly mode?: Mode | undefined
  readonly pin?: BasePin | undefined
}

/**
 * Options for forking a child lease from an existing lease's frozen state.
 *
 * @category models
 * @since 1.0.0
 */
export interface ForkLeaseOptions {
  readonly idempotencyKey: string
  readonly includeDirty?: boolean | undefined
  readonly includeScratch?: boolean | undefined
  readonly writable?: boolean | undefined
  readonly ephemeral?: boolean | undefined
  readonly observed?: boolean | undefined
}

/**
 * Typed failure raised by the SFS workspace service.
 *
 * @category errors
 * @since 1.0.0
 */
export class WorkspaceError extends Data.TaggedError("@smthrs/sandbox/SfsWorkspace/WorkspaceError")<{
  readonly code:
    | "unavailable"
    | "mount_failed"
    | "identity_mismatch"
    | "unmount_quarantined"
    | "snapshot_failed"
    | "view_failed"
    | "seal_failed"
  readonly message: string
  readonly cause?: unknown
}> {}

/**
 * Service shape for SFS private Copy-on-Write workspace lifecycle.
 *
 * @category services
 * @since 1.0.0
 */
export interface SfsWorkspaceService {
  readonly doctor: () => Effect.Effect<DoctorReport, WorkspaceError>
  readonly pinLocalSnapshot: (options: PinLocalSnapshotOptions) => Effect.Effect<SnapshotRef, WorkspaceError>
  readonly acquireLease: (options: AcquireLeaseOptions) => Effect.Effect<Lease, WorkspaceError, Scope.Scope>
  readonly forkLease: (parent: Lease, options: ForkLeaseOptions) => Effect.Effect<Lease, WorkspaceError, Scope.Scope>
  readonly sealLease: (lease: Lease) => Effect.Effect<SealReceipt, WorkspaceError>
  readonly readJournal: (lease: Lease) => Effect.Effect<ShadowJournal, WorkspaceError>
  readonly exportDelta: (
    lease: Lease,
    options?: { readonly includeScratch?: boolean | undefined }
  ) => Effect.Effect<ViewDelta, WorkspaceError>
  readonly releaseLease: (lease: Lease) => Effect.Effect<void, WorkspaceError>
}

/**
 * Effect service tag for SFS CoW workspaces.
 *
 * @category services
 * @since 1.0.0
 */
export class SfsWorkspace extends Context.Service<SfsWorkspace, SfsWorkspaceService>()(
  "@smthrs/sandbox/SfsWorkspace"
) {}

/**
 * Derives a deterministic, identifier-safe view ID from a durable idempotency key.
 * Keeps characters inside SFS's `isSafeIdentifier` set (`[A-Za-z0-9._-]`, <= 128 chars).
 *
 * @category utils
 * @since 1.0.0
 */
export const viewIdFromKey = (idempotencyKey: string, prefix = "view"): string => {
  // Deterministic 64-bit FNV-1a (two independent 32-bit lanes) so this stays 100% browser-safe.
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b9
  for (let i = 0; i < idempotencyKey.length; i += 1) {
    const code = idempotencyKey.charCodeAt(i)
    h1 ^= code
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= code + i
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  const hex = `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`
  const safePrefix = prefix.replaceAll(/[^A-Za-z0-9_-]/g, "-").slice(0, 24) || "view"
  const safeStem = idempotencyKey.replaceAll(/[^A-Za-z0-9_-]/g, "-").replaceAll(/^-+|-+$/g, "").slice(0, 48)
  return safeStem.length > 0 ? `${safePrefix}-${safeStem}-${hex}` : `${safePrefix}-${hex}`
}
