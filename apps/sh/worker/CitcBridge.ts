import { Effect } from "effect"
import { ChangesetConflictError, ForbiddenError, HubTransportError } from "../src/protocol/Errors.ts"
import { admittedCitcHub } from "./CitcAdmission.ts"
import { personGuardedCitcHub } from "./CitcPersonPolicy.ts"
import { noRepositoryAdmission, requireRepositoryAdmission, type RepositoryAdmission } from "./RepositoryAdmission.ts"
import { canonicalSlug } from "../src/protocol/Repository.ts"
import type { Sandbox } from "../src/protocol/Schemas.ts"
import {
  handleHubRequest,
  Hub,
  sha256Hex,
  signAuthToken,
} from "./citc/index.ts"

/**
 * Derive a domain-separated 64-character hex signing key for Layer 1 CitC Hub tokens
 * (`sh1.<payload>.<hmac>`) from `SESSION_SECRET` so Hub bearer tokens and browser
 * session cookies never reuse the same raw HMAC secret.
 */
export const deriveCitcHubSecret = (sessionSecret: string): string =>
  sha256Hex(new TextEncoder().encode(`smithers-citc-hub-v1:${sessionSecret}`))

/**
 * Sanitize a smithers.sh login into a valid `@smithers/hub` actor identifier
 * matching `/^[A-Za-z0-9._@:-]{1,128}$/`.
 */
export const normalizeCitcActor = (login: string): string => {
  const cleaned = login.trim().replace(/[^A-Za-z0-9._@:-]/g, "-").slice(0, 128)
  return cleaned.length > 0 ? cleaned : "smithers"
}

/**
 * Mint a signed HMAC-SHA256 `@smithers/hub` bearer token (`sh1.<payload>.<hmac>`)
 * usable directly by `sfs` / `sfsd` inside Cloudflare Containers or on local machines.
 */
export const mintCitcToken = (
  sessionSecret: string,
  actor: string,
  repos?: ReadonlyArray<string>,
  ttlMs = 24 * 60 * 60 * 1000,
): string => {
  const now = Date.now()
  const hubSecret = deriveCitcHubSecret(sessionSecret)
  return signAuthToken(hubSecret, {
    actor: normalizeCitcActor(actor),
    iatMs: now,
    expMs: now + ttlMs,
    ...(repos && repos.length > 0 ? { repos } : {}),
  })
}

export interface CitcHttpBridgeOptions {
  readonly personAction?: true
  readonly admission?: RepositoryAdmission
  readonly sessionSecret: string
  readonly verifiedActor?: string
  readonly storageBackend: string
}

/**
 * Dispatch an HTTP request targeting `/api/hub/v1/*` or `/v1/*` into the
 * Effect-native Layer 1 CitC Hub (`@smithers/hub`).
 */
export const handleCitcHubHttp = (
  request: Request,
  options: CitcHttpBridgeOptions,
): Effect.Effect<Response, never, Hub> =>
  Effect.gen(function* () {
    const hub = yield* Hub
    return yield* handleHubRequest(request, {
    authSecret: deriveCitcHubSecret(options.sessionSecret),
    ...(options.verifiedActor ? { verifiedActor: normalizeCitcActor(options.verifiedActor) } : {}),
    storageBackend: options.storageBackend,
    }).pipe(Effect.provideService(Hub, personGuardedCitcHub(
      admittedCitcHub(hub, options.admission ?? noRepositoryAdmission),
      options.personAction && options.verifiedActor ? normalizeCitcActor(options.verifiedActor) : undefined,
      (options.admission ?? noRepositoryAdmission).canProvision,
    )))
  })

const hostingRefusal = () => new ForbiddenError({ code: "repository_not_added", message: "Repository not added." })

/** Opening only verifies real storage; an explicit operator provisions separately through the Hub API. */
export const prepareCitcRepository = (
  actorLogin: string,
  org: string,
  name: string,
  admission: RepositoryAdmission,
): Effect.Effect<void, ForbiddenError | HubTransportError, Hub> => Effect.gen(function* () {
  yield* requireRepositoryAdmission(admission, org, name)
  const actor = normalizeCitcActor(actorLogin)
  const hub = admittedCitcHub(yield* Hub, admission)
  const visible = yield* hub.listRepos(actor).pipe(Effect.mapError((error) =>
    error._tag === "HubPermissionError" || error._tag === "HubNotFoundError"
      ? hostingRefusal()
      : new HubTransportError({ message: "Repository service unavailable.", status: 503 }),
  ))
  const repoId = canonicalSlug(org, name)
  if (!repoId) return yield* Effect.fail(hostingRefusal())
  if (!visible.some((repo) => repo.id === repoId)) return yield* Effect.fail(hostingRefusal())
  yield* hub.getPublicSandboxCommit(actor, `main-${repoId.replace("/", "-")}`, repoId).pipe(Effect.mapError((error) =>
    error._tag === "HubStorageError" ? new HubTransportError({ message: "Repository service unavailable.", status: 503 }) : hostingRefusal(),
  ))
})

/** Authorize metadata visibility without creating a sandbox or touching compute. */
export const authorizeCitcSandboxRead = (
  actorLogin: string,
  sandbox: Sandbox,
  admission: RepositoryAdmission = noRepositoryAdmission,
): Effect.Effect<void, ForbiddenError | HubTransportError, Hub> => Effect.gen(function* () {
  const actor = normalizeCitcActor(actorLogin)
  const hub = admittedCitcHub(yield* Hub, admission)
  const repoId = sandbox.repo ? canonicalSlug(sandbox.repo.org, sandbox.repo.repo) : undefined
  if (sandbox.repo && !repoId) return yield* Effect.fail(hostingRefusal())
  if (sandbox.repo) yield* prepareCitcRepository(actorLogin, sandbox.repo.org, sandbox.repo.repo, admission)
  if (sandbox.isMain) {
    if (!repoId || sandbox.id !== `main-${repoId.replace("/", "-")}`) return yield* Effect.fail(hostingRefusal())
    yield* hub.getPublicSandboxCommit(actor, sandbox.id, repoId!).pipe(Effect.mapError(hostingRefusal))
    return
  }
  const found = yield* Effect.result(hub.getSandbox(actor, sandbox.id))
  if (found._tag === "Failure") {
    if (found.failure._tag === "HubNotFoundError" && actor === normalizeCitcActor(sandbox.ownerLogin)) return
    return yield* Effect.fail(found.failure._tag === "HubStorageError"
      ? new HubTransportError({ status: 503, message: "Sandbox read authorization is unavailable." }) : hostingRefusal())
  }
  const existing = found.success
  if (existing.sandboxId !== sandbox.id || (sandbox.repo
    ? existing.mounts.length !== 1 || existing.mounts[0]!.repoId !== repoId!
    : existing.mounts.length !== 0)) return yield* Effect.fail(hostingRefusal())
})

/** Mount only a real admitted repository; never grant the opening visitor a storage role. */
export const ensureCitcSandbox = (
  actorLogin: string,
  sandbox: Sandbox,
  admission: RepositoryAdmission = noRepositoryAdmission,
): Effect.Effect<void, ForbiddenError | HubTransportError, Hub> => Effect.gen(function* () {
  const actor = normalizeCitcActor(actorLogin)
  const hub = admittedCitcHub(yield* Hub, admission)
  const mounts: Array<{ readonly repoId: string; readonly ref?: string }> = []
  const repoId = sandbox.repo ? canonicalSlug(sandbox.repo.org, sandbox.repo.repo) : undefined
  if (sandbox.repo && !repoId) return yield* Effect.fail(hostingRefusal())
  if (sandbox.repo) {
    yield* prepareCitcRepository(actorLogin, sandbox.repo.org, sandbox.repo.repo, admission)
    mounts.push({ repoId: repoId!, ref: sandbox.repo.defaultBranch })
  }
  if (sandbox.isMain) {
    if (!repoId || sandbox.id !== `main-${repoId.replace("/", "-")}`) return yield* Effect.fail(hostingRefusal())
    // This capability returns only committed public state; legacy owner names and private overlays stay opaque.
    yield* hub.getPublicSandboxCommit(actor, sandbox.id, repoId!).pipe(Effect.mapError(hostingRefusal))
    return
  }
  const found = yield* Effect.result(hub.getSandbox(actor, sandbox.id))
  if (found._tag === "Success") {
    const existing = found.success
    if (sandbox.repo && (existing.mounts.length !== 1 || existing.mounts[0]!.repoId !== repoId!)) return yield* Effect.fail(hostingRefusal())
    return
  }
  if (found.failure._tag !== "HubNotFoundError" || actor !== normalizeCitcActor(sandbox.ownerLogin)) return yield* Effect.fail(hostingRefusal())
  yield* hub.createSandbox({ actor, sandboxId: sandbox.id, mounts }).pipe(Effect.mapError(hostingRefusal))
})

export const forkCitcSandbox = (
  actorLogin: string,
  sourceSandboxId: string,
  newSandbox: Sandbox,
  admission: RepositoryAdmission = noRepositoryAdmission,
  options?: { readonly includeDirty?: boolean; readonly expectedGeneration?: number },
): Effect.Effect<void, ForbiddenError | HubTransportError, Hub> => Effect.gen(function* () {
  if (newSandbox.repo) yield* requireRepositoryAdmission(admission, newSandbox.repo.org, newSandbox.repo.repo)
  const actor = normalizeCitcActor(actorLogin)
  const hub = admittedCitcHub(yield* Hub, admission)
  const repoId = newSandbox.repo ? canonicalSlug(newSandbox.repo.org, newSandbox.repo.repo) : undefined
  if (newSandbox.repo && !repoId) return yield* Effect.fail(hostingRefusal())
  if (repoId && sourceSandboxId === `main-${repoId.replace("/", "-")}`) {
    if (options?.includeDirty === true) {
      return yield* Effect.fail(
        new ForbiddenError({
          code: "dirty_fork_forbidden",
          message: "Public main sandboxes only support committed forks.",
        }),
      )
    }
    const source = yield* hub.getPublicSandboxCommit(actor, sourceSandboxId, repoId).pipe(Effect.mapError(hostingRefusal))
    yield* hub.createSandbox({ actor, sandboxId: newSandbox.id, mounts: [{ repoId: source.repoId, commitId: source.commitId }] }).pipe(Effect.mapError(hostingRefusal))
    return
  }
  yield* hub.forkSandbox({
    actor,
    sourceSandboxId,
    newSandboxId: newSandbox.id,
    independentRef: true,
    ...(options?.includeDirty === true ? { includeDirty: true } : {}),
    ...(options?.expectedGeneration !== undefined ? { expectedGeneration: options.expectedGeneration } : {}),
  }).pipe(Effect.mapError(hostingRefusal))
})

/** Authenticated app operations use real immutable storage, never display commit labels. */
export const changesetStorageCallbacks = (
  admission: RepositoryAdmission,
): Effect.Effect<Omit<import("./ChangesetService.ts").ChangesetOperationCallbacks, "finalize"> & {
  readonly repository: (user: import("../src/protocol/Schemas.ts").User, org: string, repo: string) => Effect.Effect<import("../src/protocol/Schemas.ts").RepoRef, import("./ChangesetService.ts").ChangesetOperationError>
  readonly authorizeCapture: (user: import("../src/protocol/Schemas.ts").User, sandbox: import("../src/protocol/Schemas.ts").Sandbox) => Effect.Effect<void, import("./ChangesetService.ts").ChangesetOperationError>
  readonly authorizeMerge: (user: import("../src/protocol/Schemas.ts").User, snapshot: import("../src/protocol/Schemas.ts").ChangesetSnapshot) => Effect.Effect<void, import("./ChangesetService.ts").ChangesetOperationError>
  readonly verifyLanding: (user: import("../src/protocol/Schemas.ts").User, receipt: import("../src/protocol/Schemas.ts").ChangesetLandReceipt, currentMainCommitId: string) => Effect.Effect<import("../src/protocol/Schemas.ts").CommitInfo, import("./ChangesetService.ts").ChangesetOperationError>
  readonly readFork: (sandbox: Sandbox) => Effect.Effect<{ readonly head: import("../src/protocol/Schemas.ts").CommitInfo | null; readonly storageHeadCommitId: string; readonly commits: ReadonlyArray<import("../src/protocol/Schemas.ts").CommitInfo> }, ForbiddenError | HubTransportError>
  readonly readMain: (user: import("../src/protocol/Schemas.ts").User, repo: { org: string; repo: string; defaultBranch: string }) => Effect.Effect<import("../src/protocol/Schemas.ts").CommitInfo, import("./ChangesetService.ts").ChangesetOperationError>
}, never, Hub> => Effect.gen(function* () {
  const hub = admittedCitcHub(yield* Hub, admission)
  const storageError = (error: import("./citc/index.ts").HubError): import("./ChangesetService.ts").ChangesetOperationError => {
    if (error._tag === "HubPermissionError" || error._tag === "HubAuthError") return new ForbiddenError({ code: "storage_permission_required", message: "Storage permission denied." })
    if (error._tag === "HubConflictError" || error._tag === "HubInvalidInputError" || error._tag === "HubNotFoundError") return new ChangesetConflictError({ message: error.message })
    return new HubTransportError({ status: 503, message: "Changeset storage is unavailable." })
  }
  const repository = (user: import("../src/protocol/Schemas.ts").User, org: string, name: string) => Effect.gen(function* () {
    yield* requireRepositoryAdmission(admission, org, name)
    const slug = canonicalSlug(org, name)
    if (!slug) return yield* Effect.fail(new ForbiddenError({ code: "repository_not_added", message: "Repository not added." }))
    const repos = yield* hub.listRepos(normalizeCitcActor(user.login)).pipe(Effect.mapError(storageError))
    const record = repos.find((entry) => entry.id === slug)
    if (!record) return yield* Effect.fail(new ForbiddenError({ code: "repository_not_added", message: "Repository not added." }))
    return { org: record.org, repo: record.name, defaultBranch: record.defaultBranch }
  })
  return {
    repository,
    authorizeCapture: (user, sandbox) => Effect.gen(function* () {
      if (!sandbox.repo) return yield* Effect.fail(new ChangesetConflictError({ message: "A repository sandbox is required." }))
      yield* requireRepositoryAdmission(admission, sandbox.repo.org, sandbox.repo.repo)
      const slug = canonicalSlug(sandbox.repo.org, sandbox.repo.repo)
      if (!slug) return yield* Effect.fail(new ForbiddenError({ code: "repository_not_added", message: "Repository not added." }))
      const actor = normalizeCitcActor(user.login)
      const role = yield* hub.getRole(actor, slug).pipe(Effect.mapError(storageError))
      if (role !== "maintainer") yield* hub.getSandbox(actor, sandbox.id).pipe(Effect.mapError(storageError))
    }),
    authorizeMerge: (user, snapshot) => Effect.gen(function* () {
      const parts = snapshot.repoId.split("/")
      yield* requireRepositoryAdmission(admission, parts[0] ?? "", parts[1] ?? "")
      const role = yield* hub.getRole(normalizeCitcActor(user.login), snapshot.repoId).pipe(Effect.mapError(storageError))
      if (role !== "maintainer") return yield* Effect.fail(new ForbiddenError({ code: "storage_maintainer_required", message: "Repository storage maintainer permission is required." }))
    }),
    capture: (input) => Effect.gen(function* () {
      const repo = input.sandbox.repo
      if (!repo) return yield* Effect.fail(new ChangesetConflictError({ message: "A repository sandbox is required." }))
      yield* requireRepositoryAdmission(admission, repo.org, repo.repo)
      const slug = canonicalSlug(repo.org, repo.repo)
      if (!slug) return yield* Effect.fail(new ForbiddenError({ code: "repository_not_added", message: "Repository not added." }))
      return yield* hub.captureChangeset({ actor: normalizeCitcActor(input.user.login), repoId: slug,
        sandboxId: input.sandbox.id, snapshotId: input.snapshotId,
        ...(input.parentSnapshotId ? { parentSnapshotId: input.parentSnapshotId } : {}),
      }).pipe(Effect.mapError(storageError))
    }),
    land: (input) => Effect.gen(function* () {
      const parts = input.snapshot.repoId.split("/")
      yield* requireRepositoryAdmission(admission, parts[0] ?? "", parts[1] ?? "")
      return yield* hub.landChangeset({ actor: normalizeCitcActor(input.user.login), repoId: input.snapshot.repoId,
        snapshotId: input.snapshot.snapshotId, operationId: input.operationId,
        mainSandboxId: `main-${parts[0]}-${parts[1]}`, isTrustedMainOwner: (owner) => admission.canProvision(owner),
        message: `Land changeset ${input.changesetId}`,
      }).pipe(Effect.mapError(storageError))
    }),
    verifyLanding: (user, receipt, currentMainCommitId) => Effect.gen(function* () {
      const actor = normalizeCitcActor(user.login)
      const valid = yield* hub.isAncestor(actor, receipt.repoId, receipt.landedCommitId, currentMainCommitId).pipe(Effect.mapError(storageError))
      if (!valid) return yield* Effect.fail(new ChangesetConflictError({ message: "Storage main no longer contains this landing." }))
      const commit = yield* hub.getCommit(actor, receipt.repoId, receipt.landedCommitId).pipe(Effect.mapError(storageError))
      const parts = receipt.repoId.split("/")
      const actual = yield* repository(user, parts[0]!, parts[1]!)
      return { sha: commit.commitId, author: commit.author, message: commit.message, branch: actual.defaultBranch, timestamp: commit.timestampSec * 1000 }
    }),
    readFork: sandbox => Effect.gen(function* () {
      const refuse = () => new HubTransportError({ code: "sandbox_commit_projection_unavailable", status: 503, message: "Sandbox commit history is unavailable." })
      if (!sandbox.repo || sandbox.isMain) return yield* Effect.fail(refuse())
      yield* requireRepositoryAdmission(admission, sandbox.repo.org, sandbox.repo.repo)
      const actor = normalizeCitcActor(sandbox.ownerLogin)
      const repoId = canonicalSlug(sandbox.repo.org, sandbox.repo.repo)
      if (!repoId) return yield* Effect.fail(refuse())
      const visible = yield* hub.listRepos(actor).pipe(Effect.mapError(refuse))
      if (!visible.some(repo => repo.id === repoId && repo.visibility === "public")) return yield* Effect.fail(new ForbiddenError({ code: "repository_not_added", message: "Repository not added." }))
      const record = yield* hub.getSandbox(actor, sandbox.id).pipe(Effect.mapError(refuse))
      const mount = record.mounts[0]
      if (record.sandboxId !== sandbox.id || record.owner !== actor || record.mounts.length !== 1 || mount?.repoId !== repoId) return yield* Effect.fail(refuse())
      // Accepted native commit receipts are atomically journaled by storage.
      // Read their immutable records directly; never walk ancestry per poll.
      const ids = [...new Set(Object.values(record.commitReceipts ?? {}))]
      const commits = yield* Effect.forEach(ids, id => hub.getCommit(actor, repoId, id).pipe(Effect.mapError(refuse)), { concurrency: 8 })
      if (commits.some(commit => commit.repoId !== repoId)) return yield* Effect.fail(refuse())
      const display = (commit: typeof commits[number]) => ({ sha: commit.commitId, author: commit.author, message: commit.message, branch: sandbox.branch, timestamp: commit.timestampSec * 1000 })
      const head = ids.length === 0 ? null : yield* hub.getCommit(actor, repoId, mount.baseCommitId).pipe(Effect.map(display), Effect.mapError(refuse))
      return { head, storageHeadCommitId: mount.baseCommitId, commits: commits.map(display) }
    }),
    readMain: (user, repo) => Effect.gen(function* () {
      yield* requireRepositoryAdmission(admission, repo.org, repo.repo)
      const actor = normalizeCitcActor(user.login)
      const actual = yield* repository(user, repo.org, repo.repo)
      const ref = yield* hub.resolveRef(actor, `${actual.org}/${actual.repo}`.toLowerCase(), actual.defaultBranch).pipe(Effect.mapError(storageError))
      const commit = yield* hub.getCommit(actor, ref.repoId, ref.commitId).pipe(Effect.mapError(storageError))
      return { sha: commit.commitId, author: commit.author, message: commit.message, branch: actual.defaultBranch, timestamp: commit.timestampSec * 1000 }
    }),
  }
})
