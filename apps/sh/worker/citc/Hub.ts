/**
 * Layer 1 (`@smithers/hub`): Platform-agnostic CitC VCS Hub.
 *
 * Production invariants (formally specified & proven in `formal/HubFormal/StateMachine.lean`):
 * 1. Main-branch write protection: only maintainers can write or land onto `defaultBranch`.
 * 2. Tenant blob isolation: private-repo blobs cannot be hash-probed or exfiltrated via failed writes,
 *    overlays, forks, or package stores. Provenance is verified BEFORE any scope grant is published.
 * 3. Atomic CAS ref/stack/sandbox publication: concurrent writers against the same head yield
 *    exactly one winner and `HubConflictError` for all others across Memory and Cloudflare DO SQLite.
 * 4. Collision-free commit identity: commits are keyed per-repo (`repoId:commitId`) with SHA-256
 *    identity covering `repoId`, canonical `manifestSha256`, parents, author, timestamp, and message.
 * 5. Create-if-absent identities: duplicate `createRepo`, `createSandbox`, `forkSandbox`, `createStack`
 *    return `HubConflictError` rather than clobbering existing state.
 * 6. 3-way stack rebase: preserves explicit directories and detects both content and file/dir conflicts.
 * 7. Private-by-default peer sync with write-auth, CAS, and integrity verification.
 */
import { Clock, Context, Effect, Exit, Layer, Random } from "effect"
import {
  HubConflictError,
  type HubError,
  HubInvalidInputError,
  HubNotFoundError,
  HubPermissionError,
  HubStorageError,
} from "./Errors.ts"
import { computeGitCommitOid, computeGitTreeOid, hashGitBlob, sha256Hex } from "./GitFormat.ts"
import {
  applyManifestDelta,
  canonicalizeTreeEntries,
  decodeSfs1Manifest,
  encodeSfs1Manifest,
  normalizeManifestPath,
  type ManifestDeltaEntry,
  type TreeEntry,
} from "./Manifest.ts"
import { threeWayMergeTrees } from "./Merge.ts"
import {
  type CommitRecord,
  type MetadataTransaction,
  MetadataStore,
  type OverlayEntryRecord,
  type PackageStoreRecord,
  type RefRecord,
  type RepoRecord,
  type RepoRole,
  type SandboxMountRecord,
  type SandboxRecord,
  type StackRecord,
} from "./MetadataStore.ts"
import { ObjectStore } from "./ObjectStore.ts"

export type DeltaEntry = ManifestDeltaEntry

export interface SharedMainWrite {
  readonly sandboxId: string
  readonly isTrustedOwner: (owner: string) => boolean
}

export interface CommitInput {
  /** Injected from authenticated delegation, never accepted from request JSON. */
  readonly sandboxScope?: string
  /** Reject before publication unless the immutable candidate is this exact Git tree. */
  readonly expectedGitTreeOid?: string
  /** Required for delegated commits; protects atomic target-overlay reconciliation. */
  readonly expectedGeneration?: number
  readonly sharedMain?: SharedMainWrite
  readonly actor: string
  readonly repoId: string
  readonly baseCommitId?: string
  readonly expectedHeadCommitId?: string
  readonly targetRef: string
  readonly message: string
  readonly delta: ReadonlyArray<DeltaEntry>
  readonly email?: string
  readonly allowedRepos?: ReadonlyArray<string>
}

export interface ResolvedRef {
  readonly repoId: string
  readonly ref: string
  readonly commitId: string
  readonly role: RepoRole
  readonly writable: boolean
}

export interface ChangesetSnapshot {
  readonly snapshotId: string
  readonly repoId: string
  readonly sandboxId: string
  readonly sourceRef: string
  readonly baseCommitId: string
  readonly headCommitId: string
  readonly parentSnapshotId?: string
}

export interface ChangesetLandReceipt {
  readonly operationId: string
  readonly repoId: string
  readonly snapshotId: string
  readonly sandboxId: string
  readonly baseCommitId: string
  readonly headCommitId: string
  readonly previousMainCommitId: string
  readonly landedCommitId: string
  readonly gitTreeOid: string
  readonly manifestSha256: string
}

export interface BatchBlobEntry {
  readonly sha256: string
  readonly bytes: Uint8Array
}

export interface PeerHubClient {
  readonly resolveRef: (
    actor: string,
    repoId: string,
    ref: string,
  ) => Effect.Effect<ResolvedRef, HubError>
  readonly getCommit: (
    actor: string,
    repoId: string,
    commitId: string,
  ) => Effect.Effect<CommitRecord, HubError>
  readonly getTreeSfs1: (
    actor: string,
    repoId: string,
    commitId: string,
  ) => Effect.Effect<Uint8Array, HubError>
  readonly getBlob: (actor: string, sha256: string) => Effect.Effect<Uint8Array, HubError>
}

/** Trusted server integration input; deliberately absent from the HTTP dispatcher. */
export interface SourceSnapshotInput {
  readonly actor: string
  readonly repoId: string
  readonly canonicalRepo: string
  readonly defaultBranch: string
  readonly sourceCommitOid: string
  readonly expectedTreeOid: string
  readonly bootstrapCommitId?: string
  readonly entries: ReadonlyArray<TreeEntry>
  readonly sharedMain: SharedMainWrite
}
export interface SourceSnapshotReceipt {
  readonly repoId: string
  readonly canonicalRepo: string
  readonly defaultBranch: string
  readonly sourceCommitOid: string
  readonly gitTreeOid: string
  readonly commitId: string
  readonly manifestSha256: string
}

export interface HubService {
  readonly getSourceSnapshot: (actor: string, repoId: string) => Effect.Effect<SourceSnapshotReceipt | undefined, HubError>
  readonly installSourceSnapshot: (input: SourceSnapshotInput) => Effect.Effect<SourceSnapshotReceipt, HubError>
  readonly readmitSourceSnapshot: (input: {
    readonly actor: string
    readonly repoId: string
    readonly receipt: SourceSnapshotReceipt
    readonly sharedMain: SharedMainWrite
  }) => Effect.Effect<SourceSnapshotReceipt, HubError>
  readonly isAncestor: (actor: string, repoId: string, ancestorCommitId: string, descendantCommitId: string) => Effect.Effect<boolean, HubError>
  readonly captureChangeset: (input: { readonly actor: string; readonly repoId: string; readonly sandboxId: string; readonly snapshotId: string; readonly parentSnapshotId?: string }) => Effect.Effect<ChangesetSnapshot, HubError>
  readonly landChangeset: (input: { readonly actor: string; readonly repoId: string; readonly snapshotId: string; readonly operationId: string; readonly mainSandboxId: string; readonly isTrustedMainOwner: (owner: string) => boolean; readonly message?: string }) => Effect.Effect<ChangesetLandReceipt, HubError>
  readonly createRepo: (input: {
    readonly actor: string
    readonly org: string
    readonly name: string
    readonly visibility?: "public" | "private"
    readonly defaultBranch?: string
  }) => Effect.Effect<RepoRecord, HubError>

  readonly grantRole: (input: {
    readonly actor: string
    readonly repoId: string
    readonly targetActor: string
    readonly role: RepoRole
  }) => Effect.Effect<void, HubError>

  readonly getRole: (actor: string, repoId: string) => Effect.Effect<RepoRole | undefined, HubError>

  readonly getRepo: (
    actor: string,
    repoId: string,
    allowedRepos?: ReadonlyArray<string>,
  ) => Effect.Effect<RepoRecord, HubError>

  readonly listRepos: (
    actor: string,
    allowedRepos?: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<RepoRecord>, HubError>

  readonly resolveRef: (
    actor: string,
    repoId: string,
    ref: string,
  ) => Effect.Effect<ResolvedRef, HubError>

  readonly getCommit: (
    actor: string,
    repoId: string,
    commitId: string,
  ) => Effect.Effect<CommitRecord, HubError>

  readonly getTree: (
    actor: string,
    repoId: string,
    commitId: string,
  ) => Effect.Effect<ReadonlyArray<TreeEntry>, HubError>

  readonly getTreeSfs1: (
    actor: string,
    repoId: string,
    commitId: string,
  ) => Effect.Effect<Uint8Array, HubError>

  readonly putBlob: (
    actor: string,
    bytes: Uint8Array,
    expectedSha256?: string,
    sandboxScope?: string,
  ) => Effect.Effect<string, HubError>

  readonly checkBlobPutAccess?: (
    actor: string,
    sandboxScope?: string,
  ) => Effect.Effect<void, HubError>

  readonly checkBlobReadAccess?: (
    actor: string,
    sha256: string,
    allowedRepos?: ReadonlyArray<string>,
    sandboxScope?: string,
    isRepoAllowed?: (repo: RepoRecord) => boolean,
  ) => Effect.Effect<void, HubError>

  readonly recordVerifiedBlob?: (
    actor: string,
    input: {
      readonly sha256: string
      readonly gitOid: string
      readonly byteLength: number
      readonly sandboxScope?: string
    },
  ) => Effect.Effect<void, HubError>

  readonly getBlob: (
    actor: string,
    sha256: string,
    allowedRepos?: ReadonlyArray<string>,
    sandboxScope?: string,
    isRepoAllowed?: (repo: RepoRecord) => boolean,
  ) => Effect.Effect<Uint8Array, HubError>

  readonly getBlobsBatch: (
    actor: string,
    sha256s: ReadonlyArray<string>,
    allowedRepos?: ReadonlyArray<string>,
    sandboxScope?: string,
    isRepoAllowed?: (repo: RepoRecord) => boolean,
  ) => Effect.Effect<ReadonlyArray<BatchBlobEntry>, HubError>

  readonly commit: (input: CommitInput) => Effect.Effect<CommitRecord & { readonly sandboxGeneration?: number }, HubError>

  readonly createStack: (input: {
    readonly actor: string
    readonly repoId: string
    readonly baseRef?: string
    readonly name?: string
  }) => Effect.Effect<StackRecord, HubError>

  readonly getStack: (
    actor: string,
    repoId: string,
    stackId: string,
  ) => Effect.Effect<StackRecord, HubError>

  readonly rebaseStack: (input: {
    readonly actor: string
    readonly repoId: string
    readonly stackId: string
  }) => Effect.Effect<StackRecord, HubError>

  readonly landStack: (input: {
    readonly sharedMain?: SharedMainWrite
    readonly actor: string
    readonly repoId: string
    readonly stackId: string
    readonly message?: string
  }) => Effect.Effect<CommitRecord, HubError>

  readonly createSandbox: (input: {
    readonly actor: string
    readonly sandboxId?: string
    readonly mounts?: ReadonlyArray<{ readonly repoId: string; readonly ref?: string; readonly commitId?: string }>
    readonly allowedActors?: ReadonlyArray<string>
    readonly allowedRepos?: ReadonlyArray<string>
  }) => Effect.Effect<SandboxRecord, HubError>

  readonly getSandbox: (
    actor: string,
    sandboxId: string,
    allowedRepos?: ReadonlyArray<string>,
  ) => Effect.Effect<SandboxRecord, HubError>

  /** Public committed projection only: excludes owner, ACL, refs and unpublished overlays. */
  readonly getPublicSandboxCommit: (actor: string, sandboxId: string, repoId: string, validation?: {
    readonly isTrustedOwner?: (owner: string) => boolean
    readonly expectedRef?: string
  }) => Effect.Effect<{ readonly repoId: string; readonly commitId: string }, HubError>

  readonly forkSandbox: (input: {
    readonly actor: string
    readonly sourceSandboxId: string
    readonly newSandboxId?: string
    readonly allowedRepos?: ReadonlyArray<string>
    readonly independentRef?: boolean
    /** Opt-in: inherit source sandbox's private dirty overlay onto the new independent fork (owner-only, CAS-checked). */
    readonly includeDirty?: boolean
    /** Optional generation CAS guard (recommended whenever `includeDirty: true`). */
    readonly expectedGeneration?: number
  }) => Effect.Effect<SandboxRecord, HubError>

  readonly saveOverlay: (input: {
    readonly actor: string
    readonly sandboxId: string
    readonly mounts?: ReadonlyArray<SandboxMountRecord>
    readonly overlay: ReadonlyArray<OverlayEntryRecord>
    readonly expectedGeneration?: number
    readonly allowedRepos?: ReadonlyArray<string>
    readonly sandboxScope?: string
  }) => Effect.Effect<SandboxRecord, HubError>

  readonly registerPackageStore: (input: {
    readonly actor?: string
    readonly manager: "pnpm" | "bun"
    readonly key: string
    readonly os: string
    readonly arch: string
    readonly lockfileHash: string
    readonly entries: ReadonlyArray<TreeEntry>
  }) => Effect.Effect<PackageStoreRecord, HubError>

  readonly getPackageStoreSfs1: (
    manager: "pnpm" | "bun",
    key?: string,
  ) => Effect.Effect<Uint8Array, HubError>

  readonly syncFromPeer: (input: {
    readonly sharedMain?: SharedMainWrite
    readonly actor: string
    readonly peer: PeerHubClient
    readonly repoId: string
    readonly ref: string
    readonly visibility?: "public" | "private"
    readonly expectedHeadCommitId?: string
  }) => Effect.Effect<CommitRecord, HubError>
}

export class Hub extends Context.Service<Hub, HubService>()("@smthrs/sh/citc/Hub") {}

const NS_REPO = "repo"
const NS_ACL = "acl"
const NS_COMMIT = "commit"
const NS_REF = "ref"
const NS_STACK = "stack"
const NS_SANDBOX = "sandbox"
const NS_STORE = "pkgstore"
const NS_BLOB_GIT_OID = "blob_git_oid"
const NS_VERIFIED_BLOB = "verified_git_blob"
interface VerifiedGitBlob { readonly sha256: string; readonly gitOid: string; readonly byteLength: number }
const NS_BLOB_SCOPE = "blob_scope"

const MAX_BATCH_BLOBS = 128
const MAX_BATCH_BYTES = 8 * 1024 * 1024
const CAS_MAX_RETRIES = 16

interface BlobScopeRecord {
  readonly publicStore: boolean
  readonly repos: ReadonlyArray<string>
  readonly uploaders: ReadonlyArray<string>
  readonly sandboxes: ReadonlyArray<string>
  readonly sandboxUploads: ReadonlyArray<string>
}

const repoKey = (org: string, name: string): string => `${org}/${name}`
const aclKey = (repoId: string, actor: string): string => `${repoId}:${actor}`
const commitKey = (repoId: string, commitId: string): string => `${repoId}:${commitId}`
const refKey = (repoId: string, ref: string): string => `${repoId}:${ref}`
const stackKey = (repoId: string, stackId: string): string => `${repoId}:${stackId}`
const storeKey = (manager: string, key: string): string => `${manager}:${key}`

function canWriteRef(actor: string, role: RepoRole, defaultBranch: string, ref: string): boolean {
  if (role === "maintainer") return true
  if (ref === defaultBranch || ref === `refs/heads/${defaultBranch}`) return false
  if (ref.startsWith("stacks/")) {
    return ref.startsWith(`stacks/${actor}/`)
  }
  return role === "contributor"
}

function validateIdentifier(field: string, value: string): Effect.Effect<void, HubInvalidInputError> {
  if (value.length > 0 && value.length <= 128 && /^[A-Za-z0-9._-]+$/.test(value)) {
    return Effect.void
  }
  return Effect.fail(new HubInvalidInputError({ field, message: `invalid ${field}: "${value}"` }))
}

function nextId(prefix: string): Effect.Effect<string> {
  return Effect.gen(function* () {
    const hi = yield* Random.nextIntBetween(0, 0x7fffffff)
    const lo = yield* Random.nextIntBetween(0, 0x7fffffff)
    return `${prefix}_${hi.toString(16).padStart(8, "0")}${lo.toString(16).padStart(8, "0")}`
  })
}

function computeSnapshotCommitId(params: {
  readonly repoId: string
  readonly manifestSha256: string
  readonly parentIds: ReadonlyArray<string>
  readonly author: string
  readonly email: string
  readonly timestampSec: number
  readonly message: string
}): string {
  const payload = `sfs-commit-v1\0${params.repoId}\0${params.manifestSha256}\0${params.parentIds.join(",")}\0${params.author}\0${params.email}\0${params.timestampSec}\0${params.message}`
  return sha256Hex(new TextEncoder().encode(payload)).slice(0, 40)
}

function parseBlobScope(raw: string | undefined): BlobScopeRecord {
  if (raw === undefined) {
    return { publicStore: false, repos: [], uploaders: [], sandboxes: [], sandboxUploads: [] }
  }
  const parsed = JSON.parse(raw) as Partial<BlobScopeRecord>
  return {
    publicStore: parsed.publicStore ?? false,
    repos: parsed.repos ?? [],
    uploaders: parsed.uploaders ?? [],
    sandboxes: parsed.sandboxes ?? [],
    sandboxUploads: parsed.sandboxUploads ?? [],
  }
}

export const HubLive: Layer.Layer<Hub, never, ObjectStore | MetadataStore> = Layer.effect(
  Hub,
  Effect.gen(function* () {
    const objects = yield* ObjectStore
    const meta = yield* MetadataStore

    const loadRepo = (repoId: string): Effect.Effect<RepoRecord, HubError> =>
      Effect.gen(function* () {
        const raw = yield* meta.get(NS_REPO, repoId)
        if (raw === undefined) {
          return yield* Effect.fail(
            new HubNotFoundError({ kind: "repo", id: repoId, message: `repo ${repoId} not found` }),
          )
        }
        return JSON.parse(raw) as RepoRecord
      })

    const resolveActorRole = (
      actor: string,
      repo: RepoRecord,
    ): Effect.Effect<RepoRole | undefined, HubError> =>
      Effect.gen(function* () {
        const explicit = yield* meta.get(NS_ACL, aclKey(repo.id, actor))
        if (explicit !== undefined) {
          return (JSON.parse(explicit) as { role: RepoRole }).role
        }
        return repo.visibility === "public" ? "viewer" : undefined
      })

    const assertRepoInTokenScope = (
      actor: string,
      repoId: string,
      allowedRepos?: ReadonlyArray<string>,
    ): Effect.Effect<void, HubError> => {
      if (allowedRepos !== undefined && !allowedRepos.includes(repoId)) {
        return Effect.fail(
          new HubPermissionError({
            actor,
            repo: repoId,
            action: "read",
            message: `token scope does not permit access to ${repoId}`,
          }),
        )
      }
      return Effect.void
    }

    const requireRead = (
      actor: string,
      repoId: string,
      allowedRepos?: ReadonlyArray<string>,
    ): Effect.Effect<{ readonly repo: RepoRecord; readonly role: RepoRole }, HubError> =>
      Effect.gen(function* () {
        yield* assertRepoInTokenScope(actor, repoId, allowedRepos)
        const repo = yield* loadRepo(repoId)
        const role = yield* resolveActorRole(actor, repo)
        if (role === undefined) {
          return yield* Effect.fail(
            new HubPermissionError({
              actor,
              repo: repoId,
              action: "read",
              message: `${actor} cannot read ${repoId}`,
            }),
          )
        }
        return { repo, role }
      })

    const loadCommitRecord = (
      repoId: string,
      commitId: string,
    ): Effect.Effect<CommitRecord, HubError> =>
      Effect.gen(function* () {
        const raw = yield* meta.get(NS_COMMIT, commitKey(repoId, commitId))
        if (raw === undefined) {
          return yield* Effect.fail(
            new HubNotFoundError({
              kind: "commit",
              id: commitId,
              message: `commit ${commitId} not found in ${repoId}`,
            }),
          )
        }
        const rec = JSON.parse(raw) as CommitRecord
        if (rec.repoId !== repoId) {
          return yield* Effect.fail(
            new HubNotFoundError({
              kind: "commit",
              id: commitId,
              message: `commit ${commitId} does not belong to ${repoId}`,
            }),
          )
        }
        return rec
      })

    const recordBlobScope = (
      sha256: string,
      patch: {
        readonly publicStore?: boolean
        readonly repoId?: string
        readonly uploader?: string
        readonly sandboxId?: string
        readonly sandboxUploader?: string
      },
    ): Effect.Effect<void, HubError> =>
      Effect.gen(function* () {
        for (let attempt = 0; attempt < CAS_MAX_RETRIES; attempt++) {
          const prevRaw = yield* meta.get(NS_BLOB_SCOPE, sha256)
          const c = parseBlobScope(prevRaw)
          const repos =
            patch.repoId !== undefined && !c.repos.includes(patch.repoId)
              ? [...c.repos, patch.repoId]
              : c.repos
          const uploaders =
            patch.uploader !== undefined && !c.uploaders.includes(patch.uploader)
              ? [...c.uploaders, patch.uploader]
              : c.uploaders
          const sandboxes =
            patch.sandboxId !== undefined && !c.sandboxes.includes(patch.sandboxId)
              ? [...c.sandboxes, patch.sandboxId]
              : c.sandboxes
          const nextJson = JSON.stringify({
            publicStore: c.publicStore || (patch.publicStore ?? false),
            repos,
            uploaders,
            sandboxes,
            sandboxUploads: patch.sandboxUploader !== undefined && !c.sandboxUploads.includes(patch.sandboxUploader)
              ? [...c.sandboxUploads, patch.sandboxUploader] : c.sandboxUploads,
          } satisfies BlobScopeRecord)
          if (prevRaw === nextJson) return
          const swapped = yield* meta.compareAndSwap(NS_BLOB_SCOPE, sha256, prevRaw, nextJson)
          if (swapped) return
        }
        return yield* Effect.fail(
          new HubStorageError({
            operation: "blobScope.cas",
            message: `failed to update blob scope for ${sha256.slice(0, 12)} after ${CAS_MAX_RETRIES} retries`,
          }),
        )
      })

    const canAccessSandbox = (actor: string, sbx: SandboxRecord): boolean =>
      actor === sbx.owner || sbx.allowedActors.includes(actor)

    const requireBlobReadAccess = (
      actor: string,
      sha256: string,
      allowedRepos?: ReadonlyArray<string>,
      sandboxScope?: string,
      isRepoAllowed?: (repo: RepoRecord) => boolean,
    ): Effect.Effect<void, HubError> =>
      Effect.gen(function* () {
        const clean = sha256.toLowerCase()
        if (!/^[0-9a-f]{64}$/.test(clean)) {
          return yield* Effect.fail(new HubInvalidInputError({ field: "sha256", message: `invalid sha256 hex digest: ${sha256}` }))
        }
        const repoCache = new Map<string, RepoRecord | null>()
        const loadOptionalRepo = (repoId: string): Effect.Effect<RepoRecord | null, HubError> =>
          Effect.gen(function* () {
            if (repoCache.has(repoId)) return repoCache.get(repoId)!
            const rawRepo = yield* meta.get(NS_REPO, repoId)
            const parsed = rawRepo === undefined ? null : (JSON.parse(rawRepo) as RepoRecord)
            repoCache.set(repoId, parsed)
            return parsed
          })
        const checkRepoAllowed = (repoId: string): Effect.Effect<RepoRecord | null, HubError> =>
          Effect.gen(function* () {
            if (allowedRepos !== undefined && !allowedRepos.includes(repoId)) return null
            const repo = yield* loadOptionalRepo(repoId)
            if (repo === null) return null
            if (isRepoAllowed !== undefined && !isRepoAllowed(repo)) return null
            return repo
          })

        const raw = yield* meta.get(NS_BLOB_SCOPE, clean)
        const scope = parseBlobScope(raw)
        if (scope.publicStore) return
        if (sandboxScope !== undefined) {
          const sandboxRaw = yield* meta.get(NS_SANDBOX, sandboxScope)
          const sandbox = sandboxRaw === undefined ? undefined : JSON.parse(sandboxRaw) as SandboxRecord
          if (sandbox && canAccessSandbox(actor, sandbox)) {
            if (scope.sandboxUploads.includes(sandboxScope)) return
            for (const entry of sandbox.overlay) {
              if (entry.op !== "put" || entry.sha256 !== clean) continue
              if ((yield* checkRepoAllowed(entry.repoId)) !== null) return
            }
            for (const mount of sandbox.mounts) {
              if ((yield* checkRepoAllowed(mount.repoId)) === null) continue
              for (const commitId of new Set([mount.baseCommitId, ...Object.values(sandbox.commitReceipts ?? {})])) {
                const rawCommit = yield* meta.get(NS_COMMIT, commitKey(mount.repoId, commitId))
                if (rawCommit === undefined) continue
                const commit = JSON.parse(rawCommit) as CommitRecord
                if (commit.manifestSha256 === clean) return
                const entries = yield* decodeCommitEntries(mount.repoId, commitId)
                if (entries.some((entry) => entry.sha256 === clean)) return
              }
            }
          }
          return yield* Effect.fail(new HubPermissionError({
            actor, repo: "blob", action: "read", message: "Blob is outside the delegated sandbox.",
          }))
        }
        if (scope.uploaders.includes(actor)) {
          if (allowedRepos === undefined && isRepoAllowed === undefined) return
          if (scope.repos.length === 0 && scope.sandboxes.length === 0) return
          for (const repoId of scope.repos) {
            if ((yield* checkRepoAllowed(repoId)) !== null) return
          }
        }
        for (const repoId of scope.repos) {
          const repo = yield* checkRepoAllowed(repoId)
          if (repo === null) continue
          const role = yield* resolveActorRole(actor, repo)
          if (role !== undefined) return
        }
        for (const sbxId of scope.sandboxes) {
          const sbxRaw = yield* meta.get(NS_SANDBOX, sbxId)
          if (sbxRaw === undefined) continue
          const sbx = JSON.parse(sbxRaw) as SandboxRecord
          if (!canAccessSandbox(actor, sbx)) continue
          const hit = sbx.overlay.find((e) => e.op === "put" && e.sha256 === clean)
          if (hit === undefined) continue
          const repo = yield* checkRepoAllowed(hit.repoId)
          if (repo === null) continue
          const role = yield* resolveActorRole(actor, repo)
          if (role !== undefined) return
        }
        return yield* Effect.fail(
          new HubPermissionError({
            actor,
            repo: "blob",
            action: "read",
            message: `${actor} is not authorized to read blob ${sha256.slice(0, 12)}`,
          }),
        )
      })

    const storeBlobWithGitOid = (
      bytes: Uint8Array,
      opts: {
        readonly expectedSha256?: string
        readonly uploader?: string
        readonly repoId?: string
        readonly publicStore?: boolean
        readonly sandboxUploader?: string
      },
    ): Effect.Effect<string, HubError> =>
      Effect.gen(function* () {
        const sha256 = yield* objects.put(bytes, opts.expectedSha256)
        const oid = hashGitBlob(bytes)
        const verified: VerifiedGitBlob = { sha256, gitOid: oid, byteLength: bytes.byteLength }
        const verifiedJson = JSON.stringify(verified)
        const existing = yield* meta.get(NS_BLOB_GIT_OID, sha256)
        const previousVerified = yield* meta.get(NS_VERIFIED_BLOB, sha256)
        if ((existing !== undefined && existing !== JSON.stringify(oid)) || (previousVerified !== undefined && previousVerified !== verifiedJson) || sha256Hex(bytes) !== sha256) return yield* Effect.fail(new HubStorageError({ operation: "blob.verify", message: "Immutable blob identity conflict" }))
        yield* meta.createIfAbsent(NS_BLOB_GIT_OID, sha256, JSON.stringify(oid))
        yield* meta.createIfAbsent(NS_VERIFIED_BLOB, sha256, verifiedJson)
        if (opts.uploader !== undefined || opts.repoId !== undefined || opts.publicStore === true || opts.sandboxUploader !== undefined) {
          yield* recordBlobScope(sha256, {
            ...(opts.uploader !== undefined ? { uploader: opts.uploader } : {}),
            ...(opts.sandboxUploader !== undefined ? { sandboxUploader: opts.sandboxUploader } : {}),
            ...(opts.repoId !== undefined ? { repoId: opts.repoId } : {}),
            ...(opts.publicStore !== undefined ? { publicStore: opts.publicStore } : {}),
          })
        }
        return sha256
      })

    const resolveRefInternal = (
      actor: string,
      repoId: string,
      ref: string,
    ): Effect.Effect<ResolvedRef, HubError> =>
      Effect.gen(function* () {
        const { repo, role } = yield* requireRead(actor, repoId)
        const raw = yield* meta.get(NS_REF, refKey(repoId, ref))
        if (raw === undefined) {
          return yield* Effect.fail(
            new HubNotFoundError({
              kind: "ref",
              id: `${repoId}:${ref}`,
              message: `ref ${ref} not found in ${repoId}`,
            }),
          )
        }
        const rec = JSON.parse(raw) as RefRecord
        return {
          repoId,
          ref,
          commitId: rec.commitId,
          role,
          writable: canWriteRef(actor, role, repo.defaultBranch, ref),
        }
      })

    const readTreeSfs1Internal = (
      actor: string,
      repoId: string,
      commitId: string,
    ): Effect.Effect<Uint8Array, HubError> =>
      Effect.gen(function* () {
        yield* requireRead(actor, repoId)
        const commitRec = yield* loadCommitRecord(repoId, commitId)
        return yield* objects.get(commitRec.manifestSha256)
      })

    const decodeCommitEntries = (
      repoId: string,
      commitId: string,
    ): Effect.Effect<ReadonlyArray<TreeEntry>, HubError> =>
      Effect.gen(function* () {
        const rec = yield* loadCommitRecord(repoId, commitId)
        const manifestBytes = yield* objects.get(rec.manifestSha256)
        return yield* Effect.try({
          try: () => decodeSfs1Manifest(manifestBytes),
          catch: (cause) =>
            new HubStorageError({
              operation: "commit.decodeManifest",
              message: String(cause),
              cause,
            }),
        })
      })

    const publishCommitAtomic = (params: {
      readonly actor: string
      readonly email?: string
      readonly repoId: string
      readonly parentIds: ReadonlyArray<string>
      readonly entries: ReadonlyArray<TreeEntry>
      readonly message: string
      readonly targetRef: string
      readonly expectedRefRaw: string | undefined
      readonly expectedGitTreeOid?: string
      readonly gitBaseEntries?: ReadonlyArray<TreeEntry>
      readonly verifyBlobProvenance: boolean
      /** Internal source publication supplies identities verified at immutable upload. */
      readonly verifiedBlobOids?: ReadonlyMap<string, string>
      readonly allowedRepos?: ReadonlyArray<string>
      readonly publication?: {
        readonly checks: MetadataTransaction["checks"]
        readonly writes: (commit: CommitRecord) => MetadataTransaction["writes"]
      }
    }): Effect.Effect<CommitRecord, HubError> =>
      Effect.gen(function* () {
        const oidByPath = new Map<string, string>()
        const verifiedEntries: Array<TreeEntry> = []
        const fileShas: Array<string> = []

        for (const entry of params.entries) {
          if (entry.kind === "file") {
            if (params.verifyBlobProvenance) {
              yield* requireBlobReadAccess(params.actor, entry.sha256, params.allowedRepos)
            }
            const stagedOid = params.verifiedBlobOids?.get(entry.path)
            if (params.verifiedBlobOids !== undefined && stagedOid === undefined) return yield* Effect.fail(new HubStorageError({ operation: "commit.source", message: "Missing verified source blob identity" }))
            const blobBytes = stagedOid === undefined ? yield* objects.get(entry.sha256) : undefined
            oidByPath.set(entry.path, stagedOid ?? hashGitBlob(blobBytes!))
            fileShas.push(entry.sha256)
            verifiedEntries.push({ ...entry, size: blobBytes?.byteLength ?? entry.size })
          } else {
            if (entry.kind === "symlink") {
              oidByPath.set(entry.path, hashGitBlob(new TextEncoder().encode(entry.target ?? "")))
            }
            verifiedEntries.push(entry)
          }
        }

        const canonical = yield* Effect.try({
          try: () => canonicalizeTreeEntries(verifiedEntries),
          catch: (cause) => new HubInvalidInputError({ field: "entries", message: String(cause) }),
        })

        if (params.expectedGitTreeOid !== undefined) {
          const baseByPath = new Map((params.gitBaseEntries ?? []).map((entry) => [entry.path, entry]))
          const populatedDirectories = new Set<string>()
          for (const entry of canonical) {
            let slash = entry.path.indexOf("/")
            while (slash !== -1) {
              populatedDirectories.add(entry.path.slice(0, slash))
              slash = entry.path.indexOf("/", slash + 1)
            }
          }
          for (const entry of canonical) {
            const previous = baseByPath.get(entry.path)
            if (!previous || previous.kind !== entry.kind || previous.mode !== entry.mode) {
              const canonicalMode = entry.kind === "dir" ? 0o040755 : entry.kind === "symlink" ? 0o120777 : (entry.mode & 0o111) !== 0 ? 0o100755 : 0o100644
              // Git attests only its two canonical regular-file modes. A change
              // from inherited 0600 to 0755 also grants read permissions absent
              // from the Git tree, even though the executable bit changes.
              const changedInheritedMode = previous?.kind === entry.kind
              const canonicalFileTransition = entry.kind === "file" && previous?.kind === "file" &&
                (previous.mode === 0o100644 || previous.mode === 0o100755) &&
                (entry.mode === 0o100644 || entry.mode === 0o100755) &&
                ((previous.mode & ~0o111) === (entry.mode & ~0o111))
              if (entry.mode !== canonicalMode || (changedInheritedMode && !canonicalFileTransition)) return yield* Effect.fail(new HubInvalidInputError({ code: "verified_tree_candidate_rejected", field: "expectedGitTreeOid", message: "Candidate changes metadata not represented by the committed Git tree." }))
            }
            const type = entry.mode & 0o170000
            const representable = entry.kind === "file" ? (type === 0 || type === 0o100000) : entry.kind === "symlink" ? (type === 0 || type === 0o120000) : (type === 0 || type === 0o040000) && populatedDirectories.has(entry.path)
            if (entry.kind === "symlink" && (entry.target === undefined || entry.target.includes("\0") || new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new TextEncoder().encode(entry.target)) !== entry.target)) return yield* Effect.fail(new HubInvalidInputError({ code: "verified_tree_candidate_rejected", field: "expectedGitTreeOid", message: "Candidate symlink cannot be represented." }))
            if (!representable) return yield* Effect.fail(new HubInvalidInputError({ code: "verified_tree_candidate_rejected", field: "expectedGitTreeOid", message: "Candidate contains a feature not representable in the committed Git tree." }))
          }
        }
        const treeOid = computeGitTreeOid(canonical, oidByPath)
        if (params.expectedGitTreeOid !== undefined && params.expectedGitTreeOid !== treeOid) return yield* Effect.fail(new HubInvalidInputError({ code: "verified_tree_candidate_rejected", field: "expectedGitTreeOid", message: "Candidate manifest does not match the committed Git tree." }))
        const encodedManifest = yield* Effect.try({
          try: () => encodeSfs1Manifest(canonical),
          catch: (cause) =>
            new HubStorageError({
              operation: "commit.encodeManifest",
              message: String(cause),
              cause,
            }),
        })
        const manifestSha256 = yield* objects.put(encodedManifest)

        const nowMs = yield* Clock.currentTimeMillis
        const timestampSec = Math.floor(nowMs / 1000)
        const parentGitOids: Array<string> = []
        for (const pid of params.parentIds) {
          const pRec = yield* loadCommitRecord(params.repoId, pid)
          parentGitOids.push(pRec.gitCommitOid)
        }

        const authorEmail = params.email ?? `${params.actor}@smithers.sh`
        const commitOid = computeGitCommitOid({
          treeOid,
          parentOids: parentGitOids,
          author: params.actor,
          email: authorEmail,
          timestampSec,
          message: params.message,
        })

        const commitId = computeSnapshotCommitId({
          repoId: params.repoId,
          manifestSha256,
          parentIds: params.parentIds,
          author: params.actor,
          email: authorEmail,
          timestampSec,
          message: params.message,
        })

        const commitRecord: CommitRecord = {
          commitId,
          repoId: params.repoId,
          parentIds: params.parentIds,
          manifestSha256,
          gitTreeOid: treeOid,
          gitCommitOid: commitOid,
          author: params.actor,
          message: params.message,
          timestampSec,
        }

        const immutableKey = commitKey(params.repoId, commitRecord.commitId)
        const immutableJson = JSON.stringify(commitRecord)
        const immutableRaw = params.publication ? yield* meta.get(NS_COMMIT, immutableKey) : undefined
        if (immutableRaw !== undefined && immutableRaw !== immutableJson) return yield* Effect.fail(new HubStorageError({ operation: "commit.publish", message: "Immutable commit identity conflict" }))
        if (!params.publication) yield* meta.createIfAbsent(NS_COMMIT, immutableKey, immutableJson)

        const nextRef: RefRecord = {
          repoId: params.repoId,
          name: params.targetRef,
          commitId: commitRecord.commitId,
          updatedAt: nowMs,
        }
        if (params.publication) {
          yield* recordBlobScope(manifestSha256, { repoId: params.repoId })
          for (const sha of fileShas) yield* recordBlobScope(sha, { repoId: params.repoId })
        }
        const casOk = yield* (params.publication ? meta.atomic({
          checks: [{ namespace: NS_COMMIT, key: immutableKey, expectedJson: immutableRaw }, { namespace: NS_REF, key: refKey(params.repoId, params.targetRef), expectedJson: params.expectedRefRaw }, ...params.publication.checks],
          writes: [{ namespace: NS_COMMIT, key: immutableKey, valueJson: immutableJson }, { namespace: NS_REF, key: refKey(params.repoId, params.targetRef), valueJson: JSON.stringify(nextRef) }, ...params.publication.writes(commitRecord)],
        }) : meta.compareAndSwap(
          NS_REF,
          refKey(params.repoId, params.targetRef),
          params.expectedRefRaw,
          JSON.stringify(nextRef),
        ))
        if (!casOk) {
          const currentRaw = yield* meta.get(NS_REF, refKey(params.repoId, params.targetRef))
          const actualHead =
            currentRaw !== undefined ? (JSON.parse(currentRaw) as RefRecord).commitId : undefined
          return yield* Effect.fail(
            new HubConflictError({
              repo: params.repoId,
              ref: params.targetRef,
              ...(params.expectedRefRaw !== undefined
                ? { expected: (JSON.parse(params.expectedRefRaw) as RefRecord).commitId }
                : {}),
              ...(actualHead !== undefined ? { actual: actualHead } : {}),
              message: `atomic CAS conflict publishing ${params.repoId}:${params.targetRef}`,
            }),
          )
        }

        if (!params.publication) {
          yield* recordBlobScope(manifestSha256, { repoId: params.repoId })
          for (const sha of fileShas) {
            yield* recordBlobScope(sha, { repoId: params.repoId })
          }
        }
        return commitRecord
      })

    const snapshotKey = (repoId: string, id: string) => `${repoId}:${id}`
    const snapshotNs = "changeset_snapshot"
    const operationNs = "changeset_land_operation"
    const landedNs = "changeset_landed_snapshot"
    const conflict = (repo: string, message: string) => new HubConflictError({ repo, message })
    const descendsFrom = (repoId: string, head: string, ancestor: string): Effect.Effect<boolean, HubError> => Effect.gen(function* () {
      const pending = [head]
      const seen = new Set<string>()
      while (pending.length > 0) {
        const id = pending.pop()!
        if (id === ancestor) return true
        if (seen.has(id)) continue
        if (seen.size >= 10000) return yield* Effect.fail(conflict(repoId, "Commit ancestry exceeds verification bound"))
        seen.add(id)
        const commit = yield* loadCommitRecord(repoId, id)
        pending.push(...commit.parentIds)
      }
      return false
    })
    const sharedMainPublication = (repo: RepoRecord, targetRef: string, targetCommitId: string | undefined, binding: SharedMainWrite | undefined) => Effect.gen(function* () {
      if (!binding) return undefined
      if (targetRef !== repo.defaultBranch || targetCommitId === undefined || binding.sandboxId !== `main-${repo.org}-${repo.name}`) return yield* Effect.fail(conflict(repo.id, "Protected main write has no authoritative target"))
      const raw = yield* meta.get(NS_SANDBOX, binding.sandboxId)
      if (raw === undefined) return yield* Effect.fail(conflict(repo.id, "Protected main backing is missing"))
      const main = JSON.parse(raw) as SandboxRecord
      const mount = main.mounts[0]
      if (!binding.isTrustedOwner(main.owner) || main.mounts.length !== 1 || !mount || mount.repoId !== repo.id || mount.ref !== repo.defaultBranch || main.overlay.length !== 0) return yield* Effect.fail(conflict(repo.id, "Protected main backing is unsafe to advance"))
      if (!(yield* descendsFrom(repo.id, targetCommitId, mount.baseCommitId))) return yield* Effect.fail(conflict(repo.id, "Pinned main does not belong to current default history"))
      const now = yield* Clock.currentTimeMillis
      return {
        checks: [{ namespace: NS_SANDBOX, key: binding.sandboxId, expectedJson: raw }],
        writes: (commit: CommitRecord): MetadataTransaction["writes"] => [{ namespace: NS_SANDBOX, key: binding.sandboxId, valueJson: JSON.stringify({ ...main, generation: main.generation + 1, updatedAt: now, mounts: [{ ...mount, baseCommitId: commit.commitId }] } satisfies SandboxRecord) }],
      }
    })

    const sourceState = (actor: string, repoId: string, sandboxId: string) => Effect.gen(function* () {
      const { repo, role } = yield* requireRead(actor, repoId)
      if (repo.visibility !== "public") return yield* Effect.fail(new HubPermissionError({ actor, repo: repoId, action: "read", message: "Changeset capture requires a public repository" }))
      const raw = yield* meta.get(NS_SANDBOX, sandboxId)
      if (raw === undefined) return yield* Effect.fail(new HubNotFoundError({ kind: "sandbox", id: sandboxId, message: "Changeset source sandbox is missing" }))
      const sandbox = JSON.parse(raw) as SandboxRecord
      if (role !== "maintainer" && !canAccessSandbox(actor, sandbox)) return yield* Effect.fail(new HubPermissionError({ actor, repo: repoId, action: "read", message: "Changeset source access is denied" }))
      const mount = sandbox.mounts[0]
      if (sandbox.mounts.length !== 1 || !mount || mount.repoId !== repoId || mount.ref !== `stacks/${sandbox.owner}/${sandboxId}` || !mount.forkBaseCommitId) {
        return yield* Effect.fail(conflict(repoId, "Changeset source has no verified independent fork base and ref"))
      }
      const refRaw = yield* meta.get(NS_REF, refKey(repoId, mount.ref))
      if (refRaw === undefined) return yield* Effect.fail(conflict(repoId, "Changeset source ref is missing"))
      const ref = JSON.parse(refRaw) as RefRecord
      if (ref.repoId !== repoId || ref.name !== mount.ref) return yield* Effect.fail(conflict(repoId, "Changeset source ref does not match its sandbox"))
      return { repo, sandbox, mount, raw, ref, refRaw }
    })

    return {
      isAncestor: (actor, repoId, ancestorCommitId, descendantCommitId) => Effect.gen(function* () {
        yield* requireRead(actor, repoId)
        yield* loadCommitRecord(repoId, ancestorCommitId)
        yield* loadCommitRecord(repoId, descendantCommitId)
        return yield* descendsFrom(repoId, descendantCommitId, ancestorCommitId)
      }).pipe(Effect.withSpan("Hub.isAncestor")),

      captureChangeset: (input) => Effect.gen(function* () {
        yield* validateIdentifier("snapshotId", input.snapshotId)
        const source = yield* sourceState(input.actor, input.repoId, input.sandboxId)
        const key = snapshotKey(input.repoId, input.snapshotId)
        const existing = yield* meta.get(snapshotNs, key)
        if (existing !== undefined) {
          const snapshot = JSON.parse(existing) as ChangesetSnapshot
          if (snapshot.repoId !== input.repoId || snapshot.snapshotId !== input.snapshotId || snapshot.sandboxId !== input.sandboxId || snapshot.parentSnapshotId !== input.parentSnapshotId) return yield* Effect.fail(conflict(input.repoId, "Snapshot identity is already bound to different input"))
          return snapshot
        }
        const baseCommitId = source.mount.forkBaseCommitId!
        const headCommitId = source.ref.commitId
        const base = yield* loadCommitRecord(input.repoId, baseCommitId)
        const head = yield* loadCommitRecord(input.repoId, headCommitId)
        if (base.manifestSha256 === head.manifestSha256) return yield* Effect.fail(conflict(input.repoId, "Changeset has no committed file changes"))
        if (!(yield* descendsFrom(input.repoId, headCommitId, baseCommitId))) return yield* Effect.fail(conflict(input.repoId, "Source head is not descended from its immutable fork base"))
        const checks: Array<MetadataTransaction["checks"][number]> = [
          { namespace: snapshotNs, key, expectedJson: undefined },
          { namespace: NS_SANDBOX, key: input.sandboxId, expectedJson: source.raw },
          { namespace: NS_REF, key: refKey(input.repoId, source.mount.ref), expectedJson: source.refRaw },
        ]
        if (input.parentSnapshotId) {
          const parentKey = snapshotKey(input.repoId, input.parentSnapshotId)
          const parentRaw = yield* meta.get(snapshotNs, parentKey)
          if (parentRaw === undefined || (JSON.parse(parentRaw) as ChangesetSnapshot).headCommitId !== baseCommitId) return yield* Effect.fail(conflict(input.repoId, "Child fork base does not match the immutable parent head"))
          checks.push({ namespace: snapshotNs, key: parentKey, expectedJson: parentRaw })
        }
        const snapshot: ChangesetSnapshot = { snapshotId: input.snapshotId, repoId: input.repoId, sandboxId: input.sandboxId, sourceRef: source.mount.ref, baseCommitId, headCommitId, ...(input.parentSnapshotId ? { parentSnapshotId: input.parentSnapshotId } : {}) }
        const stored = yield* meta.atomic({ checks, writes: [{ namespace: snapshotNs, key, valueJson: JSON.stringify(snapshot) }] })
        if (!stored) return yield* Effect.fail(conflict(input.repoId, "Source changed while capturing changeset"))
        return snapshot
      }).pipe(Effect.withSpan("Hub.captureChangeset")),

      landChangeset: (input) => Effect.gen(function* () {
        yield* validateIdentifier("operationId", input.operationId)
        const repo = yield* loadRepo(input.repoId)
        const grantKey = aclKey(input.repoId, input.actor)
        const grant = yield* meta.get(NS_ACL, grantKey)
        if (repo.visibility !== "public" || !grant || (JSON.parse(grant) as { role: RepoRole }).role !== "maintainer") {
          return yield* Effect.fail(new HubPermissionError({ actor: input.actor, repo: input.repoId, action: "land", message: "Only an authenticated repository maintainer can land public changesets" }))
        }
        const opKey = snapshotKey(input.repoId, input.operationId)
        const key = snapshotKey(input.repoId, input.snapshotId)
        const prior = yield* meta.get(operationNs, opKey)
        if (prior !== undefined) {
          const receipt = JSON.parse(prior) as ChangesetLandReceipt
          if (receipt.snapshotId !== input.snapshotId || receipt.repoId !== input.repoId) return yield* Effect.fail(conflict(input.repoId, "Landing operation is bound to a different snapshot"))
          return receipt
        }
        const priorSnapshot = yield* meta.get(landedNs, key)
        if (priorSnapshot !== undefined) {
          const receipt = JSON.parse(priorSnapshot) as ChangesetLandReceipt
          if (receipt.operationId !== input.operationId || receipt.repoId !== input.repoId || receipt.snapshotId !== input.snapshotId) {
            return yield* Effect.fail(conflict(input.repoId, "Snapshot already landed under a different operation"))
          }
          return receipt
        }
        const snapshotRaw = yield* meta.get(snapshotNs, key)
        if (snapshotRaw === undefined) return yield* Effect.fail(conflict(input.repoId, "Changeset has no verified immutable snapshot"))
        const snapshot = JSON.parse(snapshotRaw) as ChangesetSnapshot
        if (snapshot.repoId !== input.repoId || snapshot.snapshotId !== input.snapshotId) return yield* Effect.fail(conflict(input.repoId, "Snapshot record does not match its identity"))
        const source = yield* sourceState(input.actor, input.repoId, snapshot.sandboxId)
        if (source.mount.ref !== snapshot.sourceRef || source.mount.forkBaseCommitId !== snapshot.baseCommitId || source.ref.commitId !== snapshot.headCommitId) return yield* Effect.fail(conflict(input.repoId, "Changeset source changed after capture"))
        const targetRaw = yield* meta.get(NS_REF, refKey(input.repoId, repo.defaultBranch))
        if (targetRaw === undefined) return yield* Effect.fail(conflict(input.repoId, "Main ref is missing"))
        const target = JSON.parse(targetRaw) as RefRecord
        const checks: Array<MetadataTransaction["checks"][number]> = [
          { namespace: NS_ACL, key: grantKey, expectedJson: grant },
          { namespace: operationNs, key: opKey, expectedJson: undefined }, { namespace: landedNs, key, expectedJson: undefined },
          { namespace: snapshotNs, key, expectedJson: snapshotRaw },
          { namespace: NS_SANDBOX, key: snapshot.sandboxId, expectedJson: source.raw },
          { namespace: NS_REF, key: refKey(input.repoId, snapshot.sourceRef), expectedJson: source.refRaw },
        ]
        if (snapshot.parentSnapshotId) {
          const parentKey = snapshotKey(input.repoId, snapshot.parentSnapshotId)
          const parentRaw = yield* meta.get(landedNs, parentKey)
          if (parentRaw === undefined) return yield* Effect.fail(conflict(input.repoId, "Parent changeset must land first"))
          const parent = JSON.parse(parentRaw) as ChangesetLandReceipt
          if (!(yield* descendsFrom(input.repoId, target.commitId, parent.landedCommitId))) return yield* Effect.fail(conflict(input.repoId, "Main no longer contains the landed parent"))
          checks.push({ namespace: landedNs, key: parentKey, expectedJson: parentRaw })
        }
        const mainRaw = yield* meta.get(NS_SANDBOX, input.mainSandboxId)
        if (mainRaw === undefined) return yield* Effect.fail(conflict(input.repoId, "Shared main backing is missing"))
        const main = JSON.parse(mainRaw) as SandboxRecord
        const mainMount = main.mounts[0]
        if (input.mainSandboxId !== `main-${repo.org}-${repo.name}` || !input.isTrustedMainOwner(main.owner) || main.mounts.length !== 1 || !mainMount || mainMount.repoId !== input.repoId || mainMount.ref !== repo.defaultBranch || main.overlay.length !== 0) return yield* Effect.fail(conflict(input.repoId, "Shared main backing is unsafe to advance"))
        checks.push({ namespace: NS_SANDBOX, key: input.mainSandboxId, expectedJson: mainRaw })
        const merged = threeWayMergeTrees(yield* decodeCommitEntries(input.repoId, snapshot.baseCommitId), yield* decodeCommitEntries(input.repoId, target.commitId), yield* decodeCommitEntries(input.repoId, snapshot.headCommitId))
        if (!merged.ok) return yield* Effect.fail(new HubConflictError({ repo: input.repoId, ref: repo.defaultBranch, conflicts: merged.conflicts.map((entry) => entry.path), message: "Changeset conflicts with current main" }))
        let receipt: ChangesetLandReceipt | undefined
        const published = yield* Effect.result(publishCommitAtomic({ actor: input.actor, repoId: input.repoId, parentIds: [target.commitId], entries: merged.merged, message: input.message ?? `Land changeset ${input.snapshotId}`, targetRef: repo.defaultBranch, expectedRefRaw: targetRaw, verifyBlobProvenance: true,
          publication: { checks, writes: (commit) => {
            receipt = { operationId: input.operationId, repoId: input.repoId, snapshotId: input.snapshotId, sandboxId: snapshot.sandboxId, baseCommitId: snapshot.baseCommitId, headCommitId: snapshot.headCommitId, previousMainCommitId: target.commitId, landedCommitId: commit.commitId, gitTreeOid: commit.gitTreeOid, manifestSha256: commit.manifestSha256 }
            return [
              { namespace: operationNs, key: opKey, valueJson: JSON.stringify(receipt) },
              { namespace: landedNs, key, valueJson: JSON.stringify(receipt) },
              { namespace: NS_SANDBOX, key: input.mainSandboxId, valueJson: JSON.stringify({ ...main, generation: main.generation + 1, mounts: [{ ...mainMount, baseCommitId: commit.commitId }] } satisfies SandboxRecord) },
            ]
          } },
        }))
        if (published._tag === "Failure") {
          if (published.failure._tag === "HubConflictError") {
            const recovered = yield* meta.get(operationNs, opKey)
            if (recovered !== undefined && (JSON.parse(recovered) as ChangesetLandReceipt).snapshotId === input.snapshotId) return JSON.parse(recovered) as ChangesetLandReceipt
          }
          return yield* Effect.fail(published.failure)
        }
        return receipt!
      }).pipe(Effect.withSpan("Hub.landChangeset")),

      getSourceSnapshot: (actor, repoId) => Effect.gen(function* () {
        const { repo } = yield* requireRead(actor, repoId)
        if (repo.visibility !== "public") return yield* Effect.fail(conflict(repoId, "Source installation requires a public repository"))
        const raw = yield* meta.get("source_snapshot", repoId)
        return raw === undefined ? undefined : (JSON.parse(raw) as { receipt: SourceSnapshotReceipt }).receipt
      }).pipe(Effect.withSpan("Hub.getSourceSnapshot")),
      installSourceSnapshot: (input) => Effect.gen(function* () {
        const invalid = (message: string) => new HubInvalidInputError({ field: "sourceSnapshot", message })
        const initialRepoRaw = yield* meta.get(NS_REPO, input.repoId)
        const repo = initialRepoRaw === undefined ? undefined : (yield* requireRead(input.actor, input.repoId)).repo
        if (repo ? (yield* resolveActorRole(input.actor, repo)) !== "maintainer" : !input.sharedMain.isTrustedOwner(input.actor)) return yield* Effect.fail(new HubPermissionError({ actor: input.actor, repo: input.repoId, action: "write", message: "Source installation requires trusted operator access" }))
        if (repo !== undefined && repo.visibility !== "public") return yield* Effect.fail(conflict(input.repoId, "Source installation requires a public repository"))
        const parts = input.repoId.split("/")
        if (parts.length !== 2 || input.repoId !== input.canonicalRepo || input.sharedMain.sandboxId !== `main-${parts[0]}-${parts[1]}`) return yield* Effect.fail(invalid("Invalid source target identity"))
        yield* validateIdentifier("org", parts[0]!)
        yield* validateIdentifier("name", parts[1]!)
        if (input.defaultBranch.length === 0 || input.defaultBranch.length > 1024 || /[\x00-\x20\x7f~^:?*\[\\]/.test(input.defaultBranch) || input.defaultBranch.includes("..") || input.defaultBranch.includes("@{") || input.defaultBranch.split("/").some((part) => part.length === 0 || part.startsWith(".") || part.endsWith(".") || part.endsWith(".lock"))) return yield* Effect.fail(invalid("Invalid source default branch"))
        if ((repo !== undefined && repo.defaultBranch !== input.defaultBranch) || !/^[0-9a-f]{40}$/.test(input.sourceCommitOid) || !/^[0-9a-f]{40}$/.test(input.expectedTreeOid) || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.canonicalRepo)) return yield* Effect.fail(invalid("Invalid source identity or default branch"))
        const seen = new Set<string>()
        const oidByPath = new Map<string, string>()
        for (const entry of input.entries) {
          const validPath = yield* Effect.try({ try: () => normalizeManifestPath(entry.path), catch: () => invalid("Invalid source path") })
          if (validPath !== entry.path || seen.has(entry.path) || (entry.kind !== "file" && entry.kind !== "symlink") || (entry.kind === "file" ? (entry.mode !== 0o100644 && entry.mode !== 0o100755) || entry.target !== undefined : entry.mode !== 0o120000 || typeof entry.target !== "string") || !/^[0-9a-f]{64}$/.test(entry.sha256)) return yield* Effect.fail(invalid("Unsupported source entry, duplicate path or mode"))
          seen.add(entry.path)
          const scope = parseBlobScope(yield* meta.get(NS_BLOB_SCOPE, entry.sha256))
          if (!scope.uploaders.includes(input.actor)) return yield* Effect.fail(invalid("Source blob was not staged by this actor"))
          const verifiedRaw = yield* meta.get(NS_VERIFIED_BLOB, entry.sha256)
          if (verifiedRaw === undefined || !(yield* objects.has(entry.sha256))) return yield* Effect.fail(invalid("Source blob identity is not verified"))
          const verified = yield* Effect.try({ try: () => JSON.parse(verifiedRaw) as VerifiedGitBlob, catch: () => invalid("Malformed source blob identity") })
          if (verified === null || typeof verified !== "object") return yield* Effect.fail(invalid("Malformed source blob identity"))
          const oid = verified.gitOid
          const verifiedOid = yield* meta.get(NS_BLOB_GIT_OID, entry.sha256)
          if (verified.sha256 !== entry.sha256 || !/^[0-9a-f]{40}$/.test(oid) || !Number.isSafeInteger(verified.byteLength) || verified.byteLength < 0 || verified.byteLength !== entry.size || verifiedOid !== JSON.stringify(oid)) return yield* Effect.fail(invalid("Source blob identity is not verified"))
          if (entry.kind === "symlink") {
            const targetBytes = new TextEncoder().encode(entry.target!)
            if (targetBytes.length === 0 || targetBytes.length > 65535 || entry.target!.includes("\0") || new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(targetBytes) !== entry.target || sha256Hex(targetBytes) !== entry.sha256) return yield* Effect.fail(invalid("Unrepresentable source symlink"))
          }
          oidByPath.set(entry.path, oid)
        }
        for (const path of seen) {
          const parts = path.split("/")
          for (let i = 1; i < parts.length; i++) if (seen.has(parts.slice(0, i).join("/"))) return yield* Effect.fail(invalid("Source file conflicts with a directory"))
        }
        const entries = yield* Effect.try({ try: () => canonicalizeTreeEntries(input.entries), catch: () => invalid("Invalid source entries") })
        if (computeGitTreeOid(entries, oidByPath) !== input.expectedTreeOid) return yield* Effect.fail(invalid("Source Git tree identity mismatch"))
        const fingerprint = sha256Hex(new TextEncoder().encode(JSON.stringify({ canonicalRepo: input.canonicalRepo, defaultBranch: input.defaultBranch, sourceCommitOid: input.sourceCommitOid, expectedTreeOid: input.expectedTreeOid, bootstrapCommitId: input.bootstrapCommitId ?? null, sandboxId: input.sharedMain.sandboxId, entries })))
        const receiptNs = "source_snapshot"
        const previous = yield* meta.get(receiptNs, input.repoId)
        if (previous !== undefined) {
          const saved = JSON.parse(previous) as { fingerprint: string; receipt: SourceSnapshotReceipt }
          if ((yield* meta.get(NS_REPO, input.repoId)) === undefined || saved.fingerprint !== fingerprint) return yield* Effect.fail(conflict(input.repoId, "A different source snapshot is already installed"))
          return saved.receipt
        }
        if (repo === undefined) {
          if (input.bootstrapCommitId !== undefined) return yield* Effect.fail(conflict(input.repoId, "Missing repository cannot have an existing bootstrap"))
          // No repository identity becomes visible until the verified source is complete.
          const mainRaw = yield* meta.get(NS_SANDBOX, input.sharedMain.sandboxId)
          const oldAcl = yield* meta.get(NS_ACL, aclKey(input.repoId, input.actor))
          const oldBootstrap = yield* meta.get("repository_bootstrap", input.repoId)
          const refs = yield* meta.list(NS_REF, `${input.repoId}:`)
          const commits = yield* meta.list(NS_COMMIT, `${input.repoId}:`)
          const grants = yield* meta.list(NS_ACL, `${input.repoId}:`)
          const sandboxes = yield* meta.list(NS_SANDBOX)
          if (mainRaw !== undefined || oldAcl !== undefined || oldBootstrap !== undefined || refs.length !== 0 || commits.length !== 0 || grants.length !== 0 || sandboxes.some((raw) => {
            const sandbox = JSON.parse(raw) as SandboxRecord
            return sandbox.mounts.some((mount) => mount.repoId === input.repoId) || sandbox.overlay.some((entry) => entry.repoId === input.repoId)
          })) {
            const saved = yield* meta.get(receiptNs, input.repoId)
            if (saved !== undefined) {
              const recovered = JSON.parse(saved) as { fingerprint: string; receipt: SourceSnapshotReceipt }
              if (recovered.fingerprint === fingerprint) return recovered.receipt
            }
            return yield* Effect.fail(conflict(input.repoId, "Source target has unknown existing repository data"))
          }
          const now = yield* Clock.currentTimeMillis
          const createdRepo: RepoRecord = { id: input.repoId, org: parts[0]!, name: parts[1]!, defaultBranch: input.defaultBranch, visibility: "public", createdAt: now }
          let receipt: SourceSnapshotReceipt | undefined
          const result = yield* Effect.result(publishCommitAtomic({ actor: input.actor, repoId: input.repoId, parentIds: [], entries, verifiedBlobOids: oidByPath, message: `Import ${input.canonicalRepo}@${input.sourceCommitOid}`, targetRef: input.defaultBranch, expectedRefRaw: undefined, verifyBlobProvenance: false, publication: {
            checks: [
              { namespace: NS_REPO, key: input.repoId, expectedJson: undefined },
              { namespace: NS_ACL, key: aclKey(input.repoId, input.actor), expectedJson: undefined },
              { namespace: NS_SANDBOX, key: input.sharedMain.sandboxId, expectedJson: undefined },
              { namespace: "repository_bootstrap", key: input.repoId, expectedJson: undefined },
              { namespace: receiptNs, key: input.repoId, expectedJson: undefined },
            ],
            writes: (commit) => {
              receipt = { repoId: input.repoId, canonicalRepo: input.canonicalRepo, defaultBranch: input.defaultBranch, sourceCommitOid: input.sourceCommitOid, gitTreeOid: commit.gitTreeOid, commitId: commit.commitId, manifestSha256: commit.manifestSha256 }
              const main: SandboxRecord = { sandboxId: input.sharedMain.sandboxId, owner: input.actor, allowedActors: [], generation: 1, mounts: [{ repoId: input.repoId, ref: input.defaultBranch, baseCommitId: commit.commitId, forkBaseCommitId: commit.commitId, writable: true }], overlay: [], updatedAt: now }
              return [
                { namespace: NS_REPO, key: input.repoId, valueJson: JSON.stringify(createdRepo) },
                { namespace: NS_ACL, key: aclKey(input.repoId, input.actor), valueJson: JSON.stringify({ role: "maintainer" }) },
                { namespace: NS_SANDBOX, key: input.sharedMain.sandboxId, valueJson: JSON.stringify(main) },
                { namespace: receiptNs, key: input.repoId, valueJson: JSON.stringify({ fingerprint, receipt }) },
              ]
            },
          } }))
          if (result._tag === "Failure") {
            const saved = yield* meta.get(receiptNs, input.repoId)
            if (saved !== undefined) {
              const recovered = JSON.parse(saved) as { fingerprint: string; receipt: SourceSnapshotReceipt }
              if (recovered.fingerprint === fingerprint) return recovered.receipt
            }
            return yield* Effect.fail(result.failure)
          }
          return receipt!
        }
        const repoRaw = yield* meta.get(NS_REPO, input.repoId)
        if (repoRaw !== initialRepoRaw || repoRaw !== JSON.stringify(repo)) return yield* Effect.fail(conflict(input.repoId, "Source repository changed"))
        const bootstrapRaw = yield* meta.get("repository_bootstrap", input.repoId)
        const bootstrapCommitId = input.bootstrapCommitId ?? (bootstrapRaw === undefined ? undefined : (JSON.parse(bootstrapRaw) as { commitId: string }).commitId)
        if (bootstrapCommitId === undefined || bootstrapRaw === undefined || (JSON.parse(bootstrapRaw) as { commitId: string }).commitId !== bootstrapCommitId) return yield* Effect.fail(conflict(input.repoId, "Source bootstrap has no trusted creation receipt"))
        const aclRaw = yield* meta.get(NS_ACL, aclKey(input.repoId, input.actor))
        if (aclRaw === undefined || (JSON.parse(aclRaw) as { role: string }).role !== "maintainer") return yield* Effect.fail(conflict(input.repoId, "Source installation grant changed"))
        const refRaw = yield* meta.get(NS_REF, refKey(input.repoId, input.defaultBranch))
        if (refRaw === undefined || (JSON.parse(refRaw) as RefRecord).commitId !== bootstrapCommitId) return yield* Effect.fail(conflict(input.repoId, "Source target is no longer bootstrap"))
        const bootstrap = yield* loadCommitRecord(input.repoId, bootstrapCommitId)
        const bootstrapEntries = yield* decodeCommitEntries(input.repoId, bootstrapCommitId)
        if (bootstrap.author !== (JSON.parse(bootstrapRaw) as { actor: string }).actor || bootstrap.parentIds.length !== 0 || bootstrap.message !== "chore: initialize repository" || bootstrapEntries.length !== 0) return yield* Effect.fail(conflict(input.repoId, "Unknown bootstrap provenance"))
        const publication = yield* sharedMainPublication(repo, input.defaultBranch, bootstrapCommitId, input.sharedMain)
        const mainRaw = yield* meta.get(NS_SANDBOX, input.sharedMain.sandboxId)
        const main = mainRaw === undefined ? undefined : JSON.parse(mainRaw) as SandboxRecord
        if (!publication || !main || main.allowedActors.length !== 0 || main.generation !== 1 || main.parentSandboxId !== undefined || main.mounts[0]?.baseCommitId !== bootstrapCommitId || main.mounts[0]?.forkBaseCommitId !== bootstrapCommitId || !main.mounts[0]?.writable) return yield* Effect.fail(conflict(input.repoId, "Source shared mount is not untouched bootstrap"))
        // Reuse the exact sandbox bytes checked by sharedMainPublication; no intervening mutation may escape its CAS.
        if (publication.checks[0]?.expectedJson !== mainRaw) return yield* Effect.fail(conflict(input.repoId, "Source shared mount changed"))
        let receipt: SourceSnapshotReceipt | undefined
        const result = yield* Effect.result(publishCommitAtomic({ actor: input.actor, repoId: input.repoId, parentIds: [bootstrapCommitId], entries, verifiedBlobOids: oidByPath, message: `Import ${input.canonicalRepo}@${input.sourceCommitOid}`, targetRef: input.defaultBranch, expectedRefRaw: refRaw, verifyBlobProvenance: false, publication: {
          checks: [...publication.checks, { namespace: "repository_bootstrap", key: input.repoId, expectedJson: bootstrapRaw }, { namespace: NS_REPO, key: input.repoId, expectedJson: repoRaw }, { namespace: NS_ACL, key: aclKey(input.repoId, input.actor), expectedJson: aclRaw }, { namespace: receiptNs, key: input.repoId, expectedJson: undefined }],
          writes: (commit) => {
            receipt = { repoId: input.repoId, canonicalRepo: input.canonicalRepo, defaultBranch: input.defaultBranch, sourceCommitOid: input.sourceCommitOid, gitTreeOid: commit.gitTreeOid, commitId: commit.commitId, manifestSha256: commit.manifestSha256 }
            return [...publication.writes(commit), { namespace: receiptNs, key: input.repoId, valueJson: JSON.stringify({ fingerprint, receipt }) }]
          },
        } }))
        if (result._tag === "Failure") {
          const recovered = yield* meta.get(receiptNs, input.repoId)
          if (recovered !== undefined) {
            const saved = JSON.parse(recovered) as { fingerprint: string; receipt: SourceSnapshotReceipt }
            if (saved.fingerprint === fingerprint) return saved.receipt
          }
          return yield* Effect.fail(result.failure)
        }
        return receipt!
      }).pipe(Effect.withSpan("Hub.installSourceSnapshot")),

      readmitSourceSnapshot: (input) => Effect.gen(function* () {
        if (!input.sharedMain.isTrustedOwner(input.actor)) {
          return yield* Effect.fail(new HubPermissionError({ actor: input.actor, repo: input.repoId, action: "write", message: "Source re-admission requires trusted operator access" }))
        }
        const parts = input.repoId.split("/")
        if (
          parts.length !== 2 ||
          input.repoId !== input.receipt.repoId ||
          input.repoId !== input.receipt.canonicalRepo ||
          input.sharedMain.sandboxId !== `main-${parts[0]}-${parts[1]}`
        ) {
          return yield* Effect.fail(new HubInvalidInputError({ field: "sourceSnapshot", message: "Invalid source target identity" }))
        }
        const repoRaw = yield* meta.get(NS_REPO, input.repoId)
        if (repoRaw === undefined) {
          return yield* Effect.fail(new HubNotFoundError({ kind: "repo", id: input.repoId, message: `repo ${input.repoId} not found` }))
        }
        const repo = JSON.parse(repoRaw) as RepoRecord
        if (repo.visibility !== "public" || repo.defaultBranch !== input.receipt.defaultBranch) {
          return yield* Effect.fail(conflict(input.repoId, "The previous public import could not be verified"))
        }
        const snapshotRaw = yield* meta.get("source_snapshot", input.repoId)
        if (snapshotRaw === undefined) {
          return yield* Effect.fail(new HubNotFoundError({ kind: "repo", id: input.repoId, message: "source snapshot not found" }))
        }
        const saved = JSON.parse(snapshotRaw) as { receipt: SourceSnapshotReceipt }
        const r = saved.receipt
        if (
          !r ||
          r.repoId !== input.receipt.repoId ||
          r.canonicalRepo !== input.receipt.canonicalRepo ||
          r.defaultBranch !== input.receipt.defaultBranch ||
          r.sourceCommitOid !== input.receipt.sourceCommitOid ||
          r.gitTreeOid !== input.receipt.gitTreeOid ||
          r.commitId !== input.receipt.commitId ||
          r.manifestSha256 !== input.receipt.manifestSha256
        ) {
          return yield* Effect.fail(conflict(input.repoId, "The previous public import could not be verified"))
        }
        yield* loadCommitRecord(input.repoId, r.commitId)
        const mainRaw = yield* meta.get(NS_SANDBOX, input.sharedMain.sandboxId)
        if (mainRaw === undefined) {
          return yield* Effect.fail(conflict(input.repoId, "Shared main backing is missing"))
        }
        const main = JSON.parse(mainRaw) as SandboxRecord
        const mount = main.mounts[0]
        if (
          main.sandboxId !== input.sharedMain.sandboxId ||
          main.mounts.length !== 1 ||
          !mount ||
          mount.repoId !== input.repoId ||
          mount.ref !== repo.defaultBranch ||
          main.overlay.length !== 0
        ) {
          return yield* Effect.fail(conflict(input.repoId, "Shared main backing is unsafe to re-admit"))
        }
        const ownerTrusted = input.sharedMain.isTrustedOwner(main.owner)
        const ownerAclKey = aclKey(input.repoId, main.owner)
        const ownerAclRaw = yield* meta.get(NS_ACL, ownerAclKey)
        if (!ownerTrusted && (ownerAclRaw === undefined || (JSON.parse(ownerAclRaw) as { role: RepoRole }).role !== "maintainer")) {
          return yield* Effect.fail(conflict(input.repoId, "Shared main backing has no trusted provenance"))
        }
        const actorAclKey = aclKey(input.repoId, input.actor)
        const checks: Array<MetadataTransaction["checks"][number]> = [
          { namespace: NS_REPO, key: input.repoId, expectedJson: repoRaw },
          { namespace: "source_snapshot", key: input.repoId, expectedJson: snapshotRaw },
          { namespace: NS_SANDBOX, key: input.sharedMain.sandboxId, expectedJson: mainRaw },
          ...(ownerTrusted ? [] : [{ namespace: NS_ACL, key: ownerAclKey, expectedJson: ownerAclRaw }]),
        ]
        const writes: Array<MetadataTransaction["writes"][number]> = [
          { namespace: NS_ACL, key: actorAclKey, valueJson: JSON.stringify({ role: "maintainer" }) },
          ...(ownerTrusted
            ? []
            : [
                {
                  namespace: NS_SANDBOX,
                  key: input.sharedMain.sandboxId,
                  valueJson: JSON.stringify({
                    ...main,
                    owner: input.actor,
                    generation: main.generation + 1,
                    updatedAt: yield* Clock.currentTimeMillis,
                  } satisfies SandboxRecord),
                },
              ]),
        ]
        const updated = yield* meta.atomic({ checks, writes })
        if (!updated) {
          return yield* Effect.fail(conflict(input.repoId, "Repository state changed while re-admitting"))
        }
        return r
      }).pipe(Effect.withSpan("Hub.readmitSourceSnapshot")),

      createRepo: (input) =>
        Effect.gen(function* () {
          yield* validateIdentifier("org", input.org)
          yield* validateIdentifier("name", input.name)
          const id = repoKey(input.org, input.name)
          const nowMs = yield* Clock.currentTimeMillis
          const defaultBranch = input.defaultBranch ?? "main"
          const record: RepoRecord = {
            id,
            org: input.org,
            name: input.name,
            defaultBranch,
            visibility: input.visibility ?? "public",
            createdAt: nowMs,
          }
          const created = yield* meta.createIfAbsent(NS_REPO, id, JSON.stringify(record))
          if (!created) {
            return yield* Effect.fail(
              new HubConflictError({ repo: id, message: `repository ${id} already exists` }),
            )
          }
          yield* meta.put(NS_ACL, aclKey(id, input.actor), JSON.stringify({ role: "maintainer" }))
          yield* publishCommitAtomic({
            actor: input.actor,
            repoId: id,
            parentIds: [],
            entries: [],
            message: "chore: initialize repository",
            targetRef: defaultBranch,
            expectedRefRaw: undefined,
            verifyBlobProvenance: false,
            publication: {
              checks: [{ namespace: "repository_bootstrap", key: id, expectedJson: undefined }],
              writes: (commit) => [{ namespace: "repository_bootstrap", key: id, valueJson: JSON.stringify({ commitId: commit.commitId, actor: input.actor }) }],
            },
          })
          return record
        }).pipe(Effect.withSpan("Hub.createRepo")),

      grantRole: (input) =>
        Effect.gen(function* () {
          const { role } = yield* requireRead(input.actor, input.repoId)
          if (role !== "maintainer") {
            return yield* Effect.fail(
              new HubPermissionError({
                actor: input.actor,
                repo: input.repoId,
                action: "admin",
                message: `only maintainers can grant roles on ${input.repoId}`,
              }),
            )
          }
          yield* meta.put(
            NS_ACL,
            aclKey(input.repoId, input.targetActor),
            JSON.stringify({ role: input.role }),
          )
        }).pipe(Effect.withSpan("Hub.grantRole")),

      getRole: (actor, repoId) =>
        Effect.gen(function* () {
          const repo = yield* loadRepo(repoId)
          return yield* resolveActorRole(actor, repo)
        }).pipe(Effect.withSpan("Hub.getRole")),

      getRepo: (actor, repoId, allowedRepos) =>
        requireRead(actor, repoId, allowedRepos).pipe(
          Effect.map(({ repo }) => repo),
          Effect.withSpan("Hub.getRepo"),
        ),

      listRepos: (actor, allowedRepos) =>
        Effect.gen(function* () {
          const allRaw = yield* meta.list(NS_REPO)
          const visible: Array<RepoRecord> = []
          for (const raw of allRaw) {
            const repo = JSON.parse(raw) as RepoRecord
            if (allowedRepos !== undefined && !allowedRepos.includes(repo.id)) continue
            const role = yield* resolveActorRole(actor, repo)
            if (role !== undefined) visible.push(repo)
          }
          return visible
        }).pipe(Effect.withSpan("Hub.listRepos")),

      resolveRef: (actor, repoId, ref) =>
        resolveRefInternal(actor, repoId, ref).pipe(Effect.withSpan("Hub.resolveRef")),

      getCommit: (actor, repoId, commitId) =>
        Effect.gen(function* () {
          yield* requireRead(actor, repoId)
          return yield* loadCommitRecord(repoId, commitId)
        }).pipe(Effect.withSpan("Hub.getCommit")),

      getTree: (actor, repoId, commitId) =>
        Effect.gen(function* () {
          const buf = yield* readTreeSfs1Internal(actor, repoId, commitId)
          return yield* Effect.try({
            try: () => decodeSfs1Manifest(buf),
            catch: (cause) =>
              new HubStorageError({ operation: "getTree.decode", message: String(cause), cause }),
          })
        }).pipe(Effect.withSpan("Hub.getTree")),

      getTreeSfs1: (actor, repoId, commitId) =>
        readTreeSfs1Internal(actor, repoId, commitId).pipe(Effect.withSpan("Hub.getTreeSfs1")),

      checkBlobPutAccess: (actor, sandboxScope) =>
        Effect.gen(function* () {
          if (sandboxScope !== undefined) {
            const raw = yield* meta.get(NS_SANDBOX, sandboxScope)
            const sandbox = raw === undefined ? undefined : JSON.parse(raw) as SandboxRecord
            if (!sandbox || !canAccessSandbox(actor, sandbox)) {
              return yield* Effect.fail(new HubPermissionError({
                actor, repo: "sandbox", action: "write", message: "Sandbox access denied.",
              }))
            }
          }
        }).pipe(Effect.withSpan("Hub.checkBlobPutAccess")),

      checkBlobReadAccess: (actor, sha256, allowedRepos, sandboxScope, isRepoAllowed) =>
        requireBlobReadAccess(actor, sha256, allowedRepos, sandboxScope, isRepoAllowed).pipe(
          Effect.withSpan("Hub.checkBlobReadAccess"),
        ),

      recordVerifiedBlob: (actor, info) =>
        Effect.gen(function* () {
          const cleanSha = info.sha256.toLowerCase()
          const cleanOid = info.gitOid.toLowerCase()
          if (!/^[0-9a-f]{64}$/.test(cleanSha) || !/^[0-9a-f]{40}$/.test(cleanOid) || !Number.isSafeInteger(info.byteLength) || info.byteLength < 0) {
            return yield* Effect.fail(new HubInvalidInputError({ field: "blob", message: "Invalid verified blob metadata" }))
          }
          if (info.sandboxScope !== undefined) {
            const raw = yield* meta.get(NS_SANDBOX, info.sandboxScope)
            const sandbox = raw === undefined ? undefined : JSON.parse(raw) as SandboxRecord
            if (!sandbox || !canAccessSandbox(actor, sandbox)) {
              return yield* Effect.fail(new HubPermissionError({
                actor, repo: "sandbox", action: "write", message: "Sandbox access denied.",
              }))
            }
          }
          const verified: VerifiedGitBlob = { sha256: cleanSha, gitOid: cleanOid, byteLength: info.byteLength }
          const verifiedJson = JSON.stringify(verified)
          const existing = yield* meta.get(NS_BLOB_GIT_OID, cleanSha)
          const previousVerified = yield* meta.get(NS_VERIFIED_BLOB, cleanSha)
          if ((existing !== undefined && existing !== JSON.stringify(cleanOid)) || (previousVerified !== undefined && previousVerified !== verifiedJson)) {
            return yield* Effect.fail(new HubStorageError({ operation: "blob.verify", message: "Immutable blob identity conflict" }))
          }
          yield* meta.createIfAbsent(NS_BLOB_GIT_OID, cleanSha, JSON.stringify(cleanOid))
          yield* meta.createIfAbsent(NS_VERIFIED_BLOB, cleanSha, verifiedJson)
          yield* recordBlobScope(cleanSha, {
            uploader: actor,
            ...(info.sandboxScope !== undefined ? { sandboxUploader: info.sandboxScope } : {}),
          })
        }).pipe(Effect.withSpan("Hub.recordVerifiedBlob")),

      putBlob: (actor, bytes, expectedSha256, sandboxScope) =>
        Effect.gen(function* () {
          if (sandboxScope !== undefined) {
            const raw = yield* meta.get(NS_SANDBOX, sandboxScope)
            const sandbox = raw === undefined ? undefined : JSON.parse(raw) as SandboxRecord
            if (!sandbox || !canAccessSandbox(actor, sandbox)) return yield* Effect.fail(new HubPermissionError({
              actor, repo: "sandbox", action: "write", message: "Sandbox access denied.",
            }))
          }
          return yield* storeBlobWithGitOid(bytes, {
            ...(expectedSha256 !== undefined ? { expectedSha256 } : {}),
            uploader: actor,
            ...(sandboxScope !== undefined ? { sandboxUploader: sandboxScope } : {}),
          })
        }).pipe(Effect.withSpan("Hub.putBlob")),

      getBlob: (actor, sha256, allowedRepos, sandboxScope, isRepoAllowed) =>
        Effect.gen(function* () {
          yield* requireBlobReadAccess(actor, sha256, allowedRepos, sandboxScope, isRepoAllowed)
          return yield* objects.get(sha256)
        }).pipe(Effect.withSpan("Hub.getBlob")),

      getBlobsBatch: (actor, sha256s, allowedRepos, sandboxScope, isRepoAllowed) =>
        Effect.gen(function* () {
          if (sha256s.length > MAX_BATCH_BLOBS) {
            return yield* Effect.fail(
              new HubInvalidInputError({
                field: "sha256s",
                message: `batch size ${sha256s.length} exceeds max ${MAX_BATCH_BLOBS}`,
              }),
            )
          }
          const results: Array<BatchBlobEntry> = []
          let totalBytes = 0
          for (const h of sha256s) {
            yield* requireBlobReadAccess(actor, h, allowedRepos, sandboxScope, isRepoAllowed)
            const bytes = yield* objects.get(h)
            totalBytes += bytes.byteLength
            if (totalBytes > MAX_BATCH_BYTES) {
              return yield* Effect.fail(
                new HubInvalidInputError({
                  field: "sha256s",
                  message: `batch aggregate payload exceeds ${MAX_BATCH_BYTES} bytes`,
                }),
              )
            }
            results.push({ sha256: h, bytes })
          }
          return results
        }).pipe(Effect.withSpan("Hub.getBlobsBatch")),

      commit: (input) =>
        Effect.gen(function* () {
          if (input.expectedGitTreeOid !== undefined && !/^[0-9a-f]{40}$/.test(input.expectedGitTreeOid)) return yield* Effect.fail(new HubInvalidInputError({ field: "expectedGitTreeOid", message: "Expected a canonical Git tree OID." }))
          if (input.sandboxScope !== undefined || input.expectedGitTreeOid !== undefined) {
            const seen = new Set<string>()
            for (const entry of (Array.isArray(input.delta) ? input.delta : [])) {
              if (typeof entry !== "object" || entry === null || typeof entry.path !== "string") return yield* Effect.fail(new HubInvalidInputError({ field: "delta", message: "Invalid candidate entry." }))
              if (seen.has(entry.path)) return yield* Effect.fail(new HubInvalidInputError({ field: "delta", message: "Duplicate candidate path." }))
              seen.add(entry.path)
              if (entry.mode !== undefined) {
                const type = entry.mode & 0o170000
                const expectedType = entry.op === "put" ? 0o100000 : entry.op === "mkdir" ? 0o040000 : entry.op === "symlink" ? 0o120000 : 0
                if (!Number.isSafeInteger(entry.mode) || entry.mode < 0 || (type !== 0 && type !== expectedType)) return yield* Effect.fail(new HubInvalidInputError({ field: "delta.mode", message: "Unsupported candidate mode." }))
              }
            }
          }
          const authorizationRepoRaw = input.sandboxScope === undefined ? undefined : yield* meta.get(NS_REPO, input.repoId)
          const authorizationAclRaw = input.sandboxScope === undefined ? undefined : yield* meta.get(NS_ACL, aclKey(input.repoId, input.actor))
          const { repo, role } = yield* requireRead(input.actor, input.repoId, input.allowedRepos)
          if (!canWriteRef(input.actor, role, repo.defaultBranch, input.targetRef)) {
            return yield* Effect.fail(
              new HubPermissionError({
                actor: input.actor,
                repo: input.repoId,
                action: "write",
                ref: input.targetRef,
                message: `${input.actor} (${role}) cannot write ref ${input.targetRef} on ${input.repoId}`,
              }),
            )
          }

          let acceptedGeneration: number | undefined
          let forkPublication: Parameters<typeof publishCommitAtomic>[0]["publication"]
          if (input.sandboxScope !== undefined) {
            const sandboxRaw = yield* meta.get(NS_SANDBOX, input.sandboxScope)
            const sandbox = sandboxRaw === undefined ? undefined : JSON.parse(sandboxRaw) as SandboxRecord
            const mount = sandbox?.mounts.find((m) => m.repoId === input.repoId && m.ref === input.targetRef)
            if (!sandbox || sandbox.owner !== input.actor || !mount?.writable || !mount.forkBaseCommitId || input.targetRef !== `stacks/${input.actor}/${input.sandboxScope}` || input.targetRef === repo.defaultBranch || !input.baseCommitId) {
              return yield* Effect.fail(new HubPermissionError({ actor: input.actor, repo: input.repoId, action: "write", message: "Commit requires an owned writable independent fork and explicit base." }))
            }
            if (!Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration! < 0) return yield* Effect.fail(new HubInvalidInputError({ field: "expectedGeneration", message: "Scoped commit requires a sandbox generation." }))
            const proof = sha256Hex(new TextEncoder().encode(JSON.stringify({ repoId: input.repoId, ref: input.targetRef, base: input.baseCommitId, expected: input.expectedHeadCommitId ?? input.baseCommitId, message: input.message, delta: input.delta, expectedGitTreeOid: input.expectedGitTreeOid, expectedGeneration: input.expectedGeneration })))
            const receipt = sandbox.commitReceipts?.[proof]
            if (receipt) {
              const generation = sandbox.commitReceiptGenerations?.[proof]
              if (generation === undefined) return yield* Effect.fail(conflict(input.repoId, "Accepted commit generation is missing"))
              return { ...(yield* loadCommitRecord(input.repoId, receipt)), sandboxGeneration: generation }
            }
            if (sandbox.generation !== input.expectedGeneration) return yield* Effect.fail(conflict(input.repoId, "Fork commit sandbox generation changed"))
            acceptedGeneration = sandbox.generation + 1
            if (mount.baseCommitId !== input.baseCommitId || (input.expectedHeadCommitId !== undefined && input.expectedHeadCommitId !== input.baseCommitId)) return yield* Effect.fail(conflict(input.repoId, "Fork commit base does not match pinned mount"))
            if (!Array.isArray(input.delta)) return yield* Effect.fail(new HubInvalidInputError({ field: "delta", message: "Expected candidate entries." }))
            for (const entry of input.delta) if (entry.op === "put" && entry.sha256) yield* requireBlobReadAccess(input.actor, entry.sha256, input.allowedRepos, input.sandboxScope)
            forkPublication = {
              checks: [{ namespace: NS_SANDBOX, key: input.sandboxScope, expectedJson: sandboxRaw }, { namespace: NS_ACL, key: aclKey(input.repoId, input.actor), expectedJson: authorizationAclRaw }, { namespace: NS_REPO, key: input.repoId, expectedJson: authorizationRepoRaw }],
              writes: (commit) => [{ namespace: NS_SANDBOX, key: input.sandboxScope!, valueJson: JSON.stringify({ ...sandbox, generation: sandbox.generation + 1, overlay: sandbox.overlay.filter((entry) => entry.repoId !== input.repoId), commitReceiptGenerations: { ...sandbox.commitReceiptGenerations, [proof]: sandbox.generation + 1 }, mounts: sandbox.mounts.map((m) => m === mount ? { ...m, baseCommitId: commit.commitId } : m), commitReceipts: { ...sandbox.commitReceipts, [proof]: commit.commitId } } satisfies SandboxRecord) }],
            }
          }

          const existingRefRaw = yield* meta.get(NS_REF, refKey(input.repoId, input.targetRef))
          const existingRef =
            existingRefRaw !== undefined ? (JSON.parse(existingRefRaw) as RefRecord) : undefined

          if (
            input.expectedHeadCommitId !== undefined &&
            existingRef?.commitId !== input.expectedHeadCommitId
          ) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.repoId,
                ref: input.targetRef,
                expected: input.expectedHeadCommitId,
                ...(existingRef !== undefined ? { actual: existingRef.commitId } : {}),
                message: `CAS mismatch on ${input.repoId}:${input.targetRef}`,
              }),
            )
          }

          if (
            (existingRef !== undefined || input.sandboxScope !== undefined) &&
            input.baseCommitId !== undefined &&
            input.baseCommitId !== existingRef?.commitId
          ) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.repoId,
                ref: input.targetRef,
                expected: input.baseCommitId,
                ...(existingRef !== undefined ? { actual: existingRef.commitId } : {}),
                message: `baseCommitId ${input.baseCommitId} does not match current head ${existingRef?.commitId ?? "missing"}`,
              }),
            )
          }

          const parentCommitId = input.baseCommitId ?? existingRef?.commitId
          const baseEntries =
            parentCommitId !== undefined
              ? yield* decodeCommitEntries(input.repoId, parentCommitId)
              : []
          const nextEntries = yield* Effect.try({
            try: () => applyManifestDelta(baseEntries, input.delta),
            catch: (cause) => new HubInvalidInputError({ field: "delta", message: String(cause) }),
          })

          const sharedPublication = yield* sharedMainPublication(repo, input.targetRef, existingRef?.commitId, input.sharedMain)
          const commitRecord = yield* publishCommitAtomic({
            actor: input.actor,
            ...(input.email !== undefined ? { email: input.email } : {}),
            repoId: input.repoId,
            parentIds: parentCommitId !== undefined ? [parentCommitId] : [],
            entries: nextEntries,
            message: input.message,
            targetRef: input.targetRef,
            expectedRefRaw: existingRefRaw,
            verifyBlobProvenance: true,
            ...(input.expectedGitTreeOid !== undefined ? { expectedGitTreeOid: input.expectedGitTreeOid, gitBaseEntries: baseEntries } : {}),
            ...(forkPublication ? { publication: forkPublication } : sharedPublication ? { publication: sharedPublication } : {}),
            ...(input.allowedRepos !== undefined ? { allowedRepos: input.allowedRepos } : {}),
          })

          const nowMs = yield* Clock.currentTimeMillis
          const stacksRaw = yield* meta.list(NS_STACK, `${input.repoId}:`)
          for (const sRaw of stacksRaw) {
            const stack = JSON.parse(sRaw) as StackRecord
            if (
              stack.repoId === input.repoId &&
              stack.status === "open" &&
              stack.headRef === input.targetRef
            ) {
              const updated: StackRecord = {
                ...stack,
                commitIds: [...stack.commitIds, commitRecord.commitId],
                updatedAt: nowMs,
              }
              yield* meta.compareAndSwap(
                NS_STACK,
                stackKey(input.repoId, stack.stackId),
                sRaw,
                JSON.stringify(updated),
              )
            }
          }
          return { ...commitRecord, ...(acceptedGeneration !== undefined ? { sandboxGeneration: acceptedGeneration } : {}) }
        }).pipe(Effect.withSpan("Hub.commit")),

      createStack: (input) =>
        Effect.gen(function* () {
          const { repo } = yield* requireRead(input.actor, input.repoId)
          const baseRef = input.baseRef ?? repo.defaultBranch
          const resolved = yield* resolveRefInternal(input.actor, input.repoId, baseRef)
          const nowMs = yield* Clock.currentTimeMillis
          const stackId = yield* nextId("stk")
          const displayName = input.name ?? stackId
          const headRef = `stacks/${input.actor}/${stackId}`

          const refRec: RefRecord = {
            repoId: input.repoId,
            name: headRef,
            commitId: resolved.commitId,
            updatedAt: nowMs,
          }
          const refOk = yield* meta.createIfAbsent(
            NS_REF,
            refKey(input.repoId, headRef),
            JSON.stringify(refRec),
          )
          if (!refOk) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.repoId,
                ref: headRef,
                message: `stack ref ${headRef} already exists`,
              }),
            )
          }

          const stack: StackRecord = {
            stackId,
            repoId: input.repoId,
            owner: input.actor,
            displayName,
            baseRef,
            baseCommitId: resolved.commitId,
            headRef,
            commitIds: [],
            status: "open",
            createdAt: nowMs,
            updatedAt: nowMs,
          }
          const stackOk = yield* meta.createIfAbsent(
            NS_STACK,
            stackKey(input.repoId, stackId),
            JSON.stringify(stack),
          )
          if (!stackOk) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.repoId,
                message: `stack ${stackId} already exists`,
              }),
            )
          }
          return stack
        }).pipe(Effect.withSpan("Hub.createStack")),

      getStack: (actor, repoId, stackId) =>
        Effect.gen(function* () {
          yield* requireRead(actor, repoId)
          const raw = yield* meta.get(NS_STACK, stackKey(repoId, stackId))
          if (raw === undefined) {
            return yield* Effect.fail(
              new HubNotFoundError({ kind: "stack", id: stackId, message: `stack ${stackId} not found` }),
            )
          }
          return JSON.parse(raw) as StackRecord
        }).pipe(Effect.withSpan("Hub.getStack")),

      rebaseStack: (input) =>
        Effect.gen(function* () {
          const { role } = yield* requireRead(input.actor, input.repoId)
          const stackRaw = yield* meta.get(NS_STACK, stackKey(input.repoId, input.stackId))
          if (stackRaw === undefined) {
            return yield* Effect.fail(
              new HubNotFoundError({
                kind: "stack",
                id: input.stackId,
                message: `stack ${input.stackId} not found`,
              }),
            )
          }
          const stack = JSON.parse(stackRaw) as StackRecord
          if (stack.status !== "open") {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.repoId,
                ref: stack.headRef,
                message: `cannot rebase stack ${input.stackId} in status ${stack.status}`,
              }),
            )
          }
          if (stack.owner !== input.actor && role !== "maintainer") {
            return yield* Effect.fail(
              new HubPermissionError({
                actor: input.actor,
                repo: input.repoId,
                action: "write",
                ref: stack.headRef,
                message: `only stack owner or maintainer can rebase ${input.stackId}`,
              }),
            )
          }

          const currentBase = yield* resolveRefInternal(input.actor, input.repoId, stack.baseRef)
          if (currentBase.commitId === stack.baseCommitId) return stack

          const stackHeadRaw = yield* meta.get(NS_REF, refKey(input.repoId, stack.headRef))
          if (stackHeadRaw === undefined) {
            return yield* Effect.fail(
              new HubNotFoundError({
                kind: "ref",
                id: `${input.repoId}:${stack.headRef}`,
                message: `stack ref missing`,
              }),
            )
          }
          const stackHead = JSON.parse(stackHeadRaw) as RefRecord

          const oldBaseEntries = yield* decodeCommitEntries(input.repoId, stack.baseCommitId)
          const newMainEntries = yield* decodeCommitEntries(input.repoId, currentBase.commitId)
          const stackHeadEntries = yield* decodeCommitEntries(input.repoId, stackHead.commitId)

          const merged = threeWayMergeTrees(oldBaseEntries, newMainEntries, stackHeadEntries)
          if (!merged.ok) {
            const conflictPaths = merged.conflicts.map((c) => `${c.path}(${c.reason})`)
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.repoId,
                ref: stack.headRef,
                expected: stack.baseCommitId,
                actual: currentBase.commitId,
                conflicts: conflictPaths,
                message: `rebase conflict in ${conflictPaths.join(", ")}`,
              }),
            )
          }

          const rebasedCommit = yield* publishCommitAtomic({
            actor: input.actor,
            repoId: input.repoId,
            parentIds: [currentBase.commitId],
            entries: merged.merged,
            message: `rebase: ${stack.stackId} onto ${currentBase.commitId.slice(0, 8)}`,
            targetRef: stack.headRef,
            expectedRefRaw: stackHeadRaw,
            verifyBlobProvenance: true,
          })

          const nowMs = yield* Clock.currentTimeMillis
          const updated: StackRecord = {
            ...stack,
            baseCommitId: currentBase.commitId,
            commitIds: [rebasedCommit.commitId],
            updatedAt: nowMs,
          }
          const swapped = yield* meta.compareAndSwap(
            NS_STACK,
            stackKey(input.repoId, stack.stackId),
            stackRaw,
            JSON.stringify(updated),
          )
          if (!swapped) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.repoId,
                ref: stack.headRef,
                message: `concurrent stack update during rebase of ${stack.stackId}`,
              }),
            )
          }
          return updated
        }).pipe(Effect.withSpan("Hub.rebaseStack")),

      landStack: (input) =>
        Effect.gen(function* () {
          const { repo, role } = yield* requireRead(input.actor, input.repoId)
          if (role !== "maintainer") {
            return yield* Effect.fail(
              new HubPermissionError({
                actor: input.actor,
                repo: input.repoId,
                action: "land",
                ref: repo.defaultBranch,
                message: `only maintainers can land stacks onto ${repo.defaultBranch}`,
              }),
            )
          }
          const stackRaw = yield* meta.get(NS_STACK, stackKey(input.repoId, input.stackId))
          if (stackRaw === undefined) {
            return yield* Effect.fail(
              new HubNotFoundError({
                kind: "stack",
                id: input.stackId,
                message: `stack ${input.stackId} not found`,
              }),
            )
          }
          const stack = JSON.parse(stackRaw) as StackRecord
          if (stack.status !== "open") {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.repoId,
                ref: stack.baseRef,
                message: `stack ${input.stackId} is already ${stack.status}`,
              }),
            )
          }

          const headRef = yield* resolveRefInternal(input.actor, input.repoId, stack.headRef)
          const targetMainRaw = yield* meta.get(NS_REF, refKey(input.repoId, stack.baseRef))
          if (targetMainRaw === undefined) {
            return yield* Effect.fail(
              new HubNotFoundError({
                kind: "ref",
                id: `${input.repoId}:${stack.baseRef}`,
                message: `target ref missing`,
              }),
            )
          }
          const targetMain = JSON.parse(targetMainRaw) as RefRecord
          if (targetMain.commitId !== stack.baseCommitId) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.repoId,
                ref: stack.baseRef,
                expected: stack.baseCommitId,
                actual: targetMain.commitId,
                message: `${stack.baseRef} advanced from ${stack.baseCommitId} to ${targetMain.commitId}; rebase stack first`,
              }),
            )
          }

          const headEntries = yield* decodeCommitEntries(input.repoId, headRef.commitId)
          const sharedPublication = yield* sharedMainPublication(repo, stack.baseRef, targetMain.commitId, input.sharedMain)
          const landedCommit = yield* publishCommitAtomic({
            actor: input.actor,
            repoId: input.repoId,
            parentIds: [targetMain.commitId],
            entries: headEntries,
            message: input.message ?? `Land stack ${stack.stackId}`,
            targetRef: stack.baseRef,
            expectedRefRaw: targetMainRaw,
            verifyBlobProvenance: true,
            ...(sharedPublication ? { publication: sharedPublication } : {}),
          })

          const nowMs = yield* Clock.currentTimeMillis
          const closedStack: StackRecord = {
            ...stack,
            status: "landed",
            updatedAt: nowMs,
          }
          yield* meta.compareAndSwap(
            NS_STACK,
            stackKey(input.repoId, stack.stackId),
            stackRaw,
            JSON.stringify(closedStack),
          )
          return landedCommit
        }).pipe(Effect.withSpan("Hub.landStack")),

      createSandbox: (input) =>
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis
          const sandboxId = input.sandboxId ?? (yield* nextId("sbx"))
          yield* validateIdentifier("sandboxId", sandboxId)
          const mounts: Array<SandboxMountRecord> = []
          const seenRepos = new Set<string>()
          for (const req of input.mounts ?? []) {
            yield* assertRepoInTokenScope(input.actor, req.repoId, input.allowedRepos)
            if (seenRepos.has(req.repoId)) {
              return yield* Effect.fail(
                new HubInvalidInputError({
                  field: "mounts",
                  message: `duplicate mount for repo ${req.repoId}`,
                }),
              )
            }
            seenRepos.add(req.repoId)
            const repo = yield* loadRepo(req.repoId)
            if (req.commitId !== undefined) {
              // A caller-owned branch can start at any independently readable committed revision.
              yield* requireRead(input.actor, req.repoId, input.allowedRepos)
              yield* loadCommitRecord(req.repoId, req.commitId)
              const ref = `stacks/${input.actor}/${sandboxId}`
              const createdRef = yield* meta.createIfAbsent(NS_REF, refKey(req.repoId, ref), JSON.stringify({ repoId: req.repoId, name: ref, commitId: req.commitId, updatedAt: nowMs } satisfies RefRecord))
              if (!createdRef) return yield* Effect.fail(new HubConflictError({ repo: req.repoId, ref, message: "sandbox branch already exists" }))
              mounts.push({ repoId: req.repoId, ref, baseCommitId: req.commitId, forkBaseCommitId: req.commitId, writable: true })
            } else {
              const ref = req.ref ?? repo.defaultBranch
              const resolved = yield* resolveRefInternal(input.actor, req.repoId, ref)
              mounts.push({ repoId: req.repoId, ref, baseCommitId: resolved.commitId, forkBaseCommitId: resolved.commitId, writable: resolved.writable })
            }
          }
          const record: SandboxRecord = {
            sandboxId,
            owner: input.actor,
            allowedActors: input.allowedActors ?? [],
            generation: 1,
            mounts,
            overlay: [],
            updatedAt: nowMs,
          }
          const created = yield* meta.createIfAbsent(NS_SANDBOX, sandboxId, JSON.stringify(record))
          if (!created) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: sandboxId,
                message: `sandbox ${sandboxId} already exists`,
              }),
            )
          }
          return record
        }).pipe(Effect.withSpan("Hub.createSandbox")),

      getSandbox: (actor, sandboxId, allowedRepos) =>
        Effect.gen(function* () {
          const raw = yield* meta.get(NS_SANDBOX, sandboxId)
          if (raw === undefined) {
            return yield* Effect.fail(
              new HubNotFoundError({
                kind: "sandbox",
                id: sandboxId,
                message: `sandbox ${sandboxId} not found`,
              }),
            )
          }
          const rec = JSON.parse(raw) as SandboxRecord
          if (!canAccessSandbox(actor, rec)) {
            return yield* Effect.fail(
              new HubPermissionError({
                actor,
                repo: sandboxId,
                action: "read",
                message: `${actor} cannot access sandbox ${sandboxId}`,
              }),
            )
          }
          for (const m of rec.mounts) {
            yield* requireRead(actor, m.repoId, allowedRepos)
          }
          return rec
        }).pipe(Effect.withSpan("Hub.getSandbox")),

      getPublicSandboxCommit: (actor, sandboxId, repoId, validation) => Effect.gen(function* () {
        const { repo } = yield* requireRead(actor, repoId)
        if (repo.visibility !== "public") return yield* Effect.fail(new HubPermissionError({ actor, repo: repoId, action: "read", message: "public committed projection requires a public repository" }))
        const raw = yield* meta.get(NS_SANDBOX, sandboxId)
        if (raw === undefined) return yield* Effect.fail(new HubNotFoundError({ kind: "sandbox", id: sandboxId, message: "sandbox not found" }))
        const source = JSON.parse(raw) as SandboxRecord
        if (source.mounts.length !== 1 || source.mounts[0]!.repoId !== repoId) return yield* Effect.fail(new HubPermissionError({ actor, repo: repoId, action: "read", message: "committed projection does not match repository" }))
        if ((validation?.isTrustedOwner && !validation.isTrustedOwner(source.owner)) || (validation?.expectedRef !== undefined && source.mounts[0]!.ref !== validation.expectedRef)) {
          return yield* Effect.fail(new HubPermissionError({ actor, repo: repoId, action: "read", message: "committed projection has no trusted provenance" }))
        }
        const commitId = source.mounts[0]!.baseCommitId
        yield* loadCommitRecord(repoId, commitId)
        return { repoId, commitId }
      }).pipe(Effect.withSpan("Hub.getPublicSandboxCommit")),

      forkSandbox: (input) =>
        Effect.gen(function* () {
          const srcRaw = yield* meta.get(NS_SANDBOX, input.sourceSandboxId)
          if (srcRaw === undefined) {
            return yield* Effect.fail(
              new HubNotFoundError({
                kind: "sandbox",
                id: input.sourceSandboxId,
                message: `source sandbox ${input.sourceSandboxId} not found`,
              }),
            )
          }
          const src = JSON.parse(srcRaw) as SandboxRecord
          if (!canAccessSandbox(input.actor, src)) {
            return yield* Effect.fail(
              new HubPermissionError({
                actor: input.actor,
                repo: input.sourceSandboxId,
                action: "read",
                message: `${input.actor} cannot fork sandbox ${input.sourceSandboxId}`,
              }),
            )
          }
          if (input.expectedGeneration !== undefined && src.generation !== input.expectedGeneration) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.sourceSandboxId,
                expected: String(input.expectedGeneration),
                actual: String(src.generation),
                message: `sandbox ${input.sourceSandboxId} generation mismatch (expected ${input.expectedGeneration}, actual ${src.generation})`,
              }),
            )
          }
          if (input.includeDirty === true && input.actor !== src.owner) {
            return yield* Effect.fail(
              new HubPermissionError({
                actor: input.actor,
                repo: input.sourceSandboxId,
                action: "read",
                message: `only sandbox owner ${src.owner} can inherit dirty overlay from ${input.sourceSandboxId}`,
              }),
            )
          }
          const newSandboxId = input.newSandboxId ?? (yield* nextId("sbx"))
          yield* validateIdentifier("sandboxId", newSandboxId)
          if (newSandboxId === input.sourceSandboxId) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: newSandboxId,
                message: `fork destination sandboxId cannot equal source sandboxId ${newSandboxId}`,
              }),
            )
          }

          const nowMs = yield* Clock.currentTimeMillis
          const forkedMounts: Array<SandboxMountRecord> = []
          const forkChecks: Array<MetadataTransaction["checks"][number]> = [{ namespace: NS_SANDBOX, key: input.sourceSandboxId, expectedJson: srcRaw }, { namespace: NS_SANDBOX, key: newSandboxId, expectedJson: undefined }]
          const forkWrites: Array<MetadataTransaction["writes"][number]> = []
          for (const m of src.mounts) {
            const { repo, role } = yield* requireRead(input.actor, m.repoId, input.allowedRepos)
            let baseCommitId = m.baseCommitId
            if (input.independentRef === true) {
              const sourceRefRaw = yield* meta.get(NS_REF, refKey(m.repoId, m.ref))
              if (sourceRefRaw === undefined) return yield* Effect.fail(conflict(m.repoId, "Independent fork source ref is missing"))
              const sourceRef = JSON.parse(sourceRefRaw) as RefRecord
              if (sourceRef.repoId !== m.repoId || sourceRef.name !== m.ref) return yield* Effect.fail(conflict(m.repoId, "Independent fork source ref does not match its mount"))
              if (input.includeDirty === true && sourceRef.commitId !== m.baseCommitId) {
                return yield* Effect.fail(
                  new HubConflictError({
                    repo: m.repoId,
                    ref: m.ref,
                    expected: m.baseCommitId,
                    actual: sourceRef.commitId,
                    message: `dirty fork requires mount baseCommitId ${m.baseCommitId} to match ref ${m.ref} (${sourceRef.commitId})`,
                  }),
                )
              }
              baseCommitId = sourceRef.commitId
              yield* loadCommitRecord(m.repoId, baseCommitId)
              forkChecks.push({ namespace: NS_REF, key: refKey(m.repoId, m.ref), expectedJson: sourceRefRaw })
            }
            let targetRef = m.ref
            let writable = canWriteRef(input.actor, role, repo.defaultBranch, m.ref)
            if (!writable || input.independentRef === true) {
              targetRef = `stacks/${input.actor}/${newSandboxId}`
              const forkedRef: RefRecord = {
                repoId: m.repoId,
                name: targetRef,
                commitId: baseCommitId,
                updatedAt: nowMs,
              }
              if (input.independentRef === true) {
                forkChecks.push({ namespace: NS_REF, key: refKey(m.repoId, targetRef), expectedJson: undefined })
                forkWrites.push({ namespace: NS_REF, key: refKey(m.repoId, targetRef), valueJson: JSON.stringify(forkedRef) })
              }
              const refOk = input.independentRef === true || (yield* meta.createIfAbsent(
                NS_REF,
                refKey(m.repoId, targetRef),
                JSON.stringify(forkedRef),
              ))
              if (!refOk) {
                return yield* Effect.fail(
                  new HubConflictError({
                    repo: m.repoId,
                    ref: targetRef,
                    message: `fork ref ${targetRef} already exists`,
                  }),
                )
              }
              writable = true
            }
            forkedMounts.push({
              repoId: m.repoId,
              ref: targetRef,
              baseCommitId,
              forkBaseCommitId: baseCommitId,
              writable,
            })
          }

          const inheritedOverlay = input.independentRef === true && input.includeDirty !== true ? [] : src.overlay
          for (const entry of inheritedOverlay) {
            if (entry.op === "put" && entry.sha256 !== undefined) {
              yield* requireBlobReadAccess(src.owner, entry.sha256)
            }
          }

          const forked: SandboxRecord = {
            sandboxId: newSandboxId,
            owner: input.actor,
            allowedActors: [],
            generation: 1,
            parentSandboxId: src.sandboxId,
            mounts: forkedMounts,
            overlay: [...inheritedOverlay],
            updatedAt: nowMs,
          }
          const created = yield* (input.independentRef === true ? meta.atomic({
            checks: forkChecks,
            writes: [...forkWrites, { namespace: NS_SANDBOX, key: newSandboxId, valueJson: JSON.stringify(forked) }],
          }) : meta.createIfAbsent(
            NS_SANDBOX,
            newSandboxId,
            JSON.stringify(forked),
          ))
          if (!created) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: newSandboxId,
                message: `sandbox ${newSandboxId} already exists`,
              }),
            )
          }
          for (const entry of inheritedOverlay) {
            if (entry.op === "put" && entry.sha256 !== undefined) {
              yield* recordBlobScope(entry.sha256, { sandboxId: newSandboxId })
            }
          }
          return forked
        }).pipe(Effect.withSpan("Hub.forkSandbox")),

      saveOverlay: (input) =>
        Effect.gen(function* () {
          const raw = yield* meta.get(NS_SANDBOX, input.sandboxId)
          if (raw === undefined) {
            return yield* Effect.fail(
              new HubNotFoundError({
                kind: "sandbox",
                id: input.sandboxId,
                message: `sandbox ${input.sandboxId} not found`,
              }),
            )
          }
          const existing = JSON.parse(raw) as SandboxRecord
          if (existing.owner !== input.actor) {
            return yield* Effect.fail(
              new HubPermissionError({
                actor: input.actor,
                repo: input.sandboxId,
                action: "write",
                message: `${input.actor} does not own sandbox ${input.sandboxId}`,
              }),
            )
          }
          if (
            input.expectedGeneration !== undefined &&
            existing.generation !== input.expectedGeneration
          ) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.sandboxId,
                expected: String(input.expectedGeneration),
                actual: String(existing.generation),
                message: `sandbox generation conflict on ${input.sandboxId}`,
              }),
            )
          }

          for (const em of existing.mounts) {
            yield* assertRepoInTokenScope(input.actor, em.repoId, input.allowedRepos)
          }

          const rawMounts = input.mounts ?? existing.mounts
          if (input.sandboxScope !== undefined && (input.sandboxScope !== input.sandboxId || rawMounts.length !== existing.mounts.length || rawMounts.some((mount) => !existing.mounts.some((prior) => prior.repoId === mount.repoId && prior.ref === mount.ref && prior.baseCommitId === mount.baseCommitId)))) return yield* Effect.fail(new HubPermissionError({ actor: input.actor, repo: input.sandboxId, action: "write", message: "Outside sandbox mount delegation." }))
          const validatedMounts: Array<SandboxMountRecord> = []
          const mountedRepoSet = new Set<string>()
          for (const m of rawMounts) {
            if (mountedRepoSet.has(m.repoId)) {
              return yield* Effect.fail(
                new HubInvalidInputError({
                  field: "mounts",
                  message: `duplicate mount for repo ${m.repoId}`,
                }),
              )
            }
            mountedRepoSet.add(m.repoId)
            const { repo, role } = yield* requireRead(input.actor, m.repoId, input.allowedRepos)
            yield* resolveRefInternal(input.actor, m.repoId, m.ref)
            yield* loadCommitRecord(m.repoId, m.baseCommitId)
            const prior = existing.mounts.find((entry) => entry.repoId === m.repoId && entry.ref === m.ref)
            validatedMounts.push({
              repoId: m.repoId,
              ref: m.ref,
              baseCommitId: m.baseCommitId,
              writable: (input.sandboxScope === undefined || prior?.writable === true) && canWriteRef(input.actor, role, repo.defaultBranch, m.ref),
              ...(() => {
                return prior?.forkBaseCommitId ? { forkBaseCommitId: prior.forkBaseCommitId } : {}
              })(),
            })
          }

          const validatedOverlay: Array<OverlayEntryRecord> = []
          for (const entry of input.overlay) {
            const validOp =
              entry.op === "put" ||
              entry.op === "mkdir" ||
              entry.op === "symlink" ||
              entry.op === "tombstone"
            if (!validOp) {
              return yield* Effect.fail(
                new HubInvalidInputError({ field: "overlay.op", message: `invalid overlay op` }),
              )
            }
            if (!mountedRepoSet.has(entry.repoId)) {
              return yield* Effect.fail(
                new HubInvalidInputError({
                  field: "overlay.repoId",
                  message: `overlay entry references unmounted repo ${entry.repoId}`,
                }),
              )
            }
            const cleanPath = yield* Effect.try({
              try: () => normalizeManifestPath(entry.path),
              catch: (cause) =>
                new HubInvalidInputError({ field: "overlay.path", message: String(cause) }),
            })
            if (entry.op === "put") {
              if (entry.sha256 === undefined || !/^[0-9a-fA-F]{64}$/.test(entry.sha256)) {
                return yield* Effect.fail(
                  new HubInvalidInputError({
                    field: "overlay.sha256",
                    message: `invalid sha256 on overlay put`,
                  }),
                )
              }
              const lowerSha = entry.sha256.toLowerCase()
              yield* requireBlobReadAccess(input.actor, lowerSha, input.allowedRepos, input.sandboxScope)
              const bytes = yield* objects.get(lowerSha)
              validatedOverlay.push({
                ...entry,
                path: cleanPath,
                sha256: lowerSha,
                size: bytes.byteLength,
              })
            } else {
              validatedOverlay.push({ ...entry, path: cleanPath })
            }
          }

          const nowMs = yield* Clock.currentTimeMillis
          const updated: SandboxRecord = {
            ...existing,
            generation: existing.generation + 1,
            mounts: validatedMounts,
            overlay: validatedOverlay,
            updatedAt: nowMs,
          }
          for (const entry of validatedOverlay) {
            if (entry.op === "put" && entry.sha256 !== undefined) {
              yield* recordBlobScope(entry.sha256, { sandboxId: input.sandboxId })
            }
          }
          const swapped = yield* meta.compareAndSwap(
            NS_SANDBOX,
            input.sandboxId,
            raw,
            JSON.stringify(updated),
          )
          if (!swapped) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.sandboxId,
                expected: String(existing.generation),
                message: `concurrent overlay save on ${input.sandboxId}`,
              }),
            )
          }
          return updated
        }).pipe(Effect.withSpan("Hub.saveOverlay")),

      registerPackageStore: (input) =>
        Effect.gen(function* () {
          const actor = input.actor ?? "system:pkgstore"
          const nowMs = yield* Clock.currentTimeMillis
          for (const entry of input.entries) {
            if (entry.kind === "file") {
              yield* requireBlobReadAccess(actor, entry.sha256)
              yield* objects.get(entry.sha256)
            }
          }
          const encoded = yield* Effect.try({
            try: () => encodeSfs1Manifest(input.entries),
            catch: (cause) =>
              new HubStorageError({ operation: "pkgstore.encode", message: String(cause), cause }),
          })
          const manifestSha256 = yield* objects.put(encoded)

          const rec: PackageStoreRecord = {
            manager: input.manager,
            key: input.key,
            os: input.os,
            arch: input.arch,
            lockfileHash: input.lockfileHash,
            manifestSha256,
            entryCount: input.entries.length,
            createdAt: nowMs,
          }
          const recJson = JSON.stringify(rec)
          const inserted = yield* meta.createIfAbsent(
            NS_STORE,
            storeKey(input.manager, input.key),
            recJson,
          )
          if (!inserted) {
            const prevRaw = yield* meta.get(NS_STORE, storeKey(input.manager, input.key))
            const prev =
              prevRaw !== undefined ? (JSON.parse(prevRaw) as PackageStoreRecord) : undefined
            if (prev?.manifestSha256 !== manifestSha256) {
              return yield* Effect.fail(
                new HubConflictError({
                  repo: `${input.manager}:${input.key}`,
                  message: `package store key ${input.manager}:${input.key} already exists with different manifest`,
                }),
              )
            }
          }
          yield* meta.put(NS_STORE, storeKey(input.manager, `${input.os}-${input.arch}`), recJson)
          yield* meta.put(NS_STORE, storeKey(input.manager, "latest"), recJson)

          yield* recordBlobScope(manifestSha256, { publicStore: true })
          for (const entry of input.entries) {
            if (entry.kind === "file") {
              yield* recordBlobScope(entry.sha256, { publicStore: true })
            }
          }
          return rec
        }).pipe(Effect.withSpan("Hub.registerPackageStore")),

      getPackageStoreSfs1: (manager, key) =>
        Effect.gen(function* () {
          const lookup = key ?? "latest"
          const raw = yield* meta.get(NS_STORE, storeKey(manager, lookup))
          if (raw === undefined) {
            return yield* Effect.fail(
              new HubNotFoundError({
                kind: "store",
                id: `${manager}:${lookup}`,
                message: `package store ${manager}:${lookup} not found`,
              }),
            )
          }
          const rec = JSON.parse(raw) as PackageStoreRecord
          return yield* objects.get(rec.manifestSha256)
        }).pipe(Effect.withSpan("Hub.getPackageStoreSfs1")),

      syncFromPeer: (input) =>
        Effect.gen(function* () {
          const repoParts = input.repoId.split("/")
          if (repoParts.length !== 2) {
            return yield* Effect.fail(
              new HubInvalidInputError({ field: "repoId", message: `invalid repoId: "${input.repoId}"` }),
            )
          }
          yield* validateIdentifier("org", repoParts[0]!)
          yield* validateIdentifier("name", repoParts[1]!)

          const resolved = yield* input.peer.resolveRef(input.actor, input.repoId, input.ref)
          const remoteCommit = yield* input.peer.getCommit(
            input.actor,
            input.repoId,
            resolved.commitId,
          )
          if (remoteCommit.commitId !== resolved.commitId || remoteCommit.repoId !== input.repoId) {
            return yield* Effect.fail(
              new HubStorageError({
                operation: "sync.verifyCommit",
                message: `remote commit identity mismatch for ${input.repoId}:${input.ref}`,
              }),
            )
          }

          const manifestBytes = yield* input.peer.getTreeSfs1(
            input.actor,
            input.repoId,
            remoteCommit.commitId,
          )
          const actualManifestSha = sha256Hex(manifestBytes)
          if (actualManifestSha !== remoteCommit.manifestSha256) {
            return yield* Effect.fail(
              new HubStorageError({
                operation: "sync.verifyManifest",
                message: `remote manifest sha256 mismatch: expected ${remoteCommit.manifestSha256}, got ${actualManifestSha}`,
              }),
            )
          }

          const entries = yield* Effect.try({
            try: () => decodeSfs1Manifest(manifestBytes),
            catch: (cause) =>
              new HubStorageError({
                operation: "sync.decodeManifest",
                message: String(cause),
                cause,
              }),
          })

          const existingRepoRaw = yield* meta.get(NS_REPO, input.repoId)
          const existingRefRaw = yield* meta.get(NS_REF, refKey(input.repoId, input.ref))
          const existingRef =
            existingRefRaw !== undefined ? (JSON.parse(existingRefRaw) as RefRecord) : undefined

          if (existingRepoRaw !== undefined) {
            const { repo, role } = yield* requireRead(input.actor, input.repoId)
            if (!canWriteRef(input.actor, role, repo.defaultBranch, input.ref)) {
              return yield* Effect.fail(
                new HubPermissionError({
                  actor: input.actor,
                  repo: input.repoId,
                  action: "write",
                  ref: input.ref,
                  message: `${input.actor} (${role}) cannot sync into protected ref ${input.ref} on ${input.repoId}`,
                }),
              )
            }
            if (
              input.expectedHeadCommitId !== undefined &&
              existingRef?.commitId !== input.expectedHeadCommitId
            ) {
              return yield* Effect.fail(
                new HubConflictError({
                  repo: input.repoId,
                  ref: input.ref,
                  expected: input.expectedHeadCommitId,
                  ...(existingRef !== undefined ? { actual: existingRef.commitId } : {}),
                  message: `sync CAS mismatch on ${input.repoId}:${input.ref}`,
                }),
              )
            }
          }

          const protectedRepo = input.sharedMain ? (yield* requireRead(input.actor, input.repoId)).repo : undefined
          const sharedPublication = protectedRepo ? yield* sharedMainPublication(protectedRepo, input.ref, existingRef?.commitId, input.sharedMain) : undefined
          if (sharedPublication && existingRef) {
            // Hosted protected sync accepts locally verified committed ancestry only.
            const verifiedRemote = yield* loadCommitRecord(input.repoId, remoteCommit.commitId)
            if (verifiedRemote.manifestSha256 !== remoteCommit.manifestSha256 || verifiedRemote.gitTreeOid !== remoteCommit.gitTreeOid || verifiedRemote.gitCommitOid !== remoteCommit.gitCommitOid || verifiedRemote.author !== remoteCommit.author || verifiedRemote.message !== remoteCommit.message || verifiedRemote.timestampSec !== remoteCommit.timestampSec || JSON.stringify(verifiedRemote.parentIds) !== JSON.stringify(remoteCommit.parentIds)) return yield* Effect.fail(conflict(input.repoId, "Peer commit does not match verified local immutable history"))
            if (!(yield* descendsFrom(input.repoId, remoteCommit.commitId, existingRef.commitId))) return yield* Effect.fail(conflict(input.repoId, "Protected sync must fast-forward the default ref"))
          }

          const fileShas: Array<string> = []
          for (const entry of entries) {
            if (entry.kind !== "file") continue
            const alreadyLocal = yield* objects.has(entry.sha256)
            const accessExit = alreadyLocal
              ? yield* Effect.exit(requireBlobReadAccess(input.actor, entry.sha256))
              : undefined
            const locallyAuthorized = accessExit !== undefined && Exit.isSuccess(accessExit)
            if (!locallyAuthorized) {
              const bytes = yield* input.peer.getBlob(input.actor, entry.sha256)
              yield* storeBlobWithGitOid(bytes, { expectedSha256: entry.sha256 })
            } else {
              yield* objects.get(entry.sha256)
            }
            fileShas.push(entry.sha256)
          }
          yield* objects.put(manifestBytes, remoteCommit.manifestSha256)

          const nowMs = yield* Clock.currentTimeMillis
          if (existingRepoRaw === undefined) {
            const repoRec: RepoRecord = {
              id: input.repoId,
              org: repoParts[0]!,
              name: repoParts[1]!,
              defaultBranch: "main",
              visibility: input.visibility ?? "private",
              createdAt: nowMs,
            }
            const created = yield* meta.createIfAbsent(
              NS_REPO,
              input.repoId,
              JSON.stringify(repoRec),
            )
            if (created) {
              yield* meta.put(
                NS_ACL,
                aclKey(input.repoId, input.actor),
                JSON.stringify({ role: resolved.role }),
              )
            } else {
              const { repo, role } = yield* requireRead(input.actor, input.repoId)
              if (!canWriteRef(input.actor, role, repo.defaultBranch, input.ref)) {
                return yield* Effect.fail(
                  new HubPermissionError({
                    actor: input.actor,
                    repo: input.repoId,
                    action: "write",
                    ref: input.ref,
                    message: `${input.actor} cannot write ref ${input.ref} on existing ${input.repoId}`,
                  }),
                )
              }
            }
          }

          yield* meta.createIfAbsent(
            NS_COMMIT,
            commitKey(input.repoId, remoteCommit.commitId),
            JSON.stringify(remoteCommit),
          )

          const refRec: RefRecord = {
            repoId: input.repoId,
            name: input.ref,
            commitId: remoteCommit.commitId,
            updatedAt: nowMs,
          }
          if (sharedPublication) {
            yield* recordBlobScope(remoteCommit.manifestSha256, { repoId: input.repoId })
            for (const sha of fileShas) yield* recordBlobScope(sha, { repoId: input.repoId })
          }
          const swapped = yield* (sharedPublication ? meta.atomic({
            checks: [{ namespace: NS_REF, key: refKey(input.repoId, input.ref), expectedJson: existingRefRaw }, ...sharedPublication.checks],
            writes: [{ namespace: NS_REF, key: refKey(input.repoId, input.ref), valueJson: JSON.stringify(refRec) }, ...sharedPublication.writes(remoteCommit)],
          }) : meta.compareAndSwap(
            NS_REF,
            refKey(input.repoId, input.ref),
            existingRefRaw,
            JSON.stringify(refRec),
          ))
          if (!swapped) {
            return yield* Effect.fail(
              new HubConflictError({
                repo: input.repoId,
                ref: input.ref,
                message: `concurrent update while syncing ${input.repoId}:${input.ref}`,
              }),
            )
          }

          if (!sharedPublication) {
            yield* recordBlobScope(remoteCommit.manifestSha256, { repoId: input.repoId })
            for (const sha of fileShas) yield* recordBlobScope(sha, { repoId: input.repoId })
          }
          return remoteCommit
        }).pipe(Effect.withSpan("Hub.syncFromPeer")),
    }
  }),
)
