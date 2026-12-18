import { Effect } from "effect"
import { type HubError, HubPermissionError } from "./citc/Errors.ts"
import type { HubService } from "./citc/Hub.ts"
import type { RepoRecord } from "./citc/MetadataStore.ts"
import type { RepositoryAdmission } from "./RepositoryAdmission.ts"

/** App policy wraps the public Hub service; the storage SDK keeps its independent ACLs. */
export const admittedCitcHub = (hub: HubService, admission: RepositoryAdmission): HubService => {
  const denied = (actor: string, repo: string) => new HubPermissionError({ actor, repo, action: "admin", message: "repository_not_added" })
  const approvedSlug = (repoId: string) => {
    const parts = repoId.split("/")
    return parts.length === 2 && admission.isApproved(parts[0]!, parts[1]!)
  }
  const isApprovedPublicRepo = (repo: RepoRecord) => repo.visibility === "public" && approvedSlug(repo.id)
  const approvedRepos = (actor: string, scope?: ReadonlyArray<string>) => hub.listRepos(actor, scope).pipe(
    Effect.map((repos) => repos.filter(isApprovedPublicRepo)),
  )
  const requireRepo = (actor: string, repoId: string): Effect.Effect<RepoRecord, HubError> => Effect.gen(function* () {
    if (!approvedSlug(repoId)) return yield* Effect.fail(denied(actor, repoId))
    const repo = yield* hub.getRepo(actor, repoId).pipe(
      Effect.mapError((error): HubError =>
        error._tag === "HubNotFoundError" || error._tag === "HubPermissionError"
          ? denied(actor, repoId)
          : error,
      ),
    )
    if (!isApprovedPublicRepo(repo)) return yield* Effect.fail(denied(actor, repoId))
    return repo
  })
  const requireMounts = (actor: string, mounts: ReadonlyArray<{ readonly repoId: string }>) =>
    Effect.forEach(mounts, (mount) => requireRepo(actor, mount.repoId), { discard: true })
  const filterScope = (scope?: ReadonlyArray<string>) => scope?.filter(approvedSlug)
  const publicMainCommit = (actor: string, sandboxId: string, repoId: string) => Effect.gen(function* () {
    const repo = yield* requireRepo(actor, repoId)
    if (sandboxId !== `main-${repo.org}-${repo.name}`) return yield* Effect.fail(denied(actor, repoId))
    return yield* hub.getPublicSandboxCommit(actor, sandboxId, repoId, { isTrustedOwner: admission.canProvision, expectedRef: repo.defaultBranch })
  })
  const sandboxFor = (actor: string, sandboxId: string, scope?: ReadonlyArray<string>) => Effect.gen(function* () {
    const sandbox = yield* hub.getSandbox(actor, sandboxId, scope)
    yield* requireMounts(actor, sandbox.mounts)
    yield* requireMounts(actor, sandbox.overlay)
    if (sandboxId.startsWith("main-")) {
      if (sandbox.mounts.length !== 1) return yield* Effect.fail(denied(actor, sandboxId))
      yield* publicMainCommit(actor, sandboxId, sandbox.mounts[0]!.repoId)
      // The overlay endpoint refuses edits to shared main. Advertise that same
      // permission to SFS so a file write fails before it can appear saved.
      return { ...sandbox, mounts: sandbox.mounts.map((mount) => ({ ...mount, writable: false })) }
    }
    return sandbox
  })
  return {
    ...hub,
    createRepo: (input) => Effect.gen(function* () {
      const repoId = `${input.org}/${input.name}`
      if (!approvedSlug(repoId) || !admission.canProvision(input.actor) || (input.visibility !== undefined && input.visibility !== "public")) {
        return yield* Effect.fail(denied(input.actor, repoId))
      }
      const org = input.org.trim().toLowerCase()
      const name = input.name.trim().toLowerCase().replace(/\.git$/, "")
      const created = yield* Effect.result(hub.createRepo({ ...input, org, name }))
      const repo = created._tag === "Success" ? created.success : yield* Effect.gen(function* () {
        if (created.failure._tag !== "HubConflictError") return yield* Effect.fail(created.failure)
        const existing = yield* hub.getRepo(input.actor, `${org}/${name}`).pipe(
          Effect.catch(() => Effect.fail(denied(input.actor, `${org}/${name}`))),
        )
        if (existing.visibility !== "public" || (yield* hub.getRole(input.actor, existing.id)) !== "maintainer") {
          return yield* Effect.fail(denied(input.actor, `${org}/${name}`))
        }
        return existing
      })
      // Shared main is provisioned by this explicit operator action, never by its first viewer.
      const mainId = `main-${org}-${name}`
      const mounted = yield* Effect.result(hub.createSandbox({ actor: input.actor, sandboxId: mainId, mounts: [{ repoId: repo.id, ref: repo.defaultBranch }] }))
      if (mounted._tag === "Failure") {
        if (mounted.failure._tag !== "HubConflictError") return yield* Effect.fail(mounted.failure)
        yield* publicMainCommit(input.actor, mainId, repo.id)
      }
      return repo
    }),
    getRepo: (actor, repoId, allowedRepos) => requireRepo(actor, repoId).pipe(Effect.andThen(hub.getRepo(actor, repoId, allowedRepos))),
    listRepos: approvedRepos,
    getRole: (actor, repoId) => requireRepo(actor, repoId).pipe(Effect.andThen(hub.getRole(actor, repoId))),
    grantRole: (input) => requireRepo(input.actor, input.repoId).pipe(Effect.andThen(hub.grantRole(input))),
    resolveRef: (actor, repoId, ref) => requireRepo(actor, repoId).pipe(Effect.andThen(hub.resolveRef(actor, repoId, ref))),
    getCommit: (actor, repoId, commitId) => requireRepo(actor, repoId).pipe(Effect.andThen(hub.getCommit(actor, repoId, commitId))),
    getTree: (actor, repoId, commitId) => requireRepo(actor, repoId).pipe(Effect.andThen(hub.getTree(actor, repoId, commitId))),
    getTreeSfs1: (actor, repoId, commitId) => requireRepo(actor, repoId).pipe(Effect.andThen(hub.getTreeSfs1(actor, repoId, commitId))),
    ...(hub.checkBlobReadAccess
      ? {
        checkBlobReadAccess: (actor: string, sha: string, scope?: ReadonlyArray<string>, sandboxScope?: string) =>
          hub.checkBlobReadAccess!(actor, sha, filterScope(scope), sandboxScope, isApprovedPublicRepo),
      }
      : {}),
    getBlob: (actor, sha, scope, sandboxScope) => hub.getBlob(actor, sha, filterScope(scope), sandboxScope, isApprovedPublicRepo),
    getBlobsBatch: (actor, shas, scope, sandboxScope) => hub.getBlobsBatch(actor, shas, filterScope(scope), sandboxScope, isApprovedPublicRepo),
    commit: (input) => requireRepo(input.actor, input.repoId).pipe(Effect.andThen(hub.commit(input))),
    createStack: (input) => requireRepo(input.actor, input.repoId).pipe(Effect.andThen(hub.createStack(input))),
    getStack: (actor, repoId, stackId) => requireRepo(actor, repoId).pipe(Effect.andThen(hub.getStack(actor, repoId, stackId))),
    rebaseStack: (input) => requireRepo(input.actor, input.repoId).pipe(Effect.andThen(hub.rebaseStack(input))),
    landStack: (input) => requireRepo(input.actor, input.repoId).pipe(Effect.andThen(hub.landStack(input))),
    createSandbox: (input) => input.sandboxId?.startsWith("main-")
      ? Effect.fail(denied(input.actor, "reserved_main_sandbox"))
      : requireMounts(input.actor, input.mounts ?? []).pipe(Effect.andThen(hub.createSandbox(input))),
    getPublicSandboxCommit: publicMainCommit,
    getSandbox: sandboxFor,
    forkSandbox: (input) => input.newSandboxId?.startsWith("main-")
      ? Effect.fail(denied(input.actor, "reserved_main_sandbox"))
      : sandboxFor(input.actor, input.sourceSandboxId, input.allowedRepos).pipe(Effect.andThen(hub.forkSandbox(input))),
    saveOverlay: (input) => Effect.gen(function* () {
      if (input.sandboxId.startsWith("main-")) return yield* Effect.fail(denied(input.actor, "reserved_main_sandbox"))
      // A replacement mount set must not launder an existing revoked mount or overlay.
      yield* sandboxFor(input.actor, input.sandboxId, input.allowedRepos)
      yield* requireMounts(input.actor, input.mounts ?? [])
      yield* requireMounts(input.actor, input.overlay)
      return yield* hub.saveOverlay(input)
    }),
    syncFromPeer: (input) => requireRepo(input.actor, input.repoId).pipe(Effect.andThen(hub.syncFromPeer(input))),
  }
}
