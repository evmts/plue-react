import { Effect } from "effect"
import { requireRunningSandbox } from "./Policy.ts"
import { ForbiddenError, HubTransportError } from "../src/protocol/Errors.ts"
import { canonicalSlug } from "../src/protocol/Repository.ts"
import type { Sandbox } from "../src/protocol/Schemas.ts"
import { normalizeCitcActor } from "./CitcBridge.ts"
import { Hub, MetadataStore } from "./citc/index.ts"
import type { RepositoryAdmission } from "./RepositoryAdmission.ts"

export interface SandboxExecutionDescriptor {
  readonly sandboxId: string
  readonly actor: string
  readonly repoIds: ReadonlyArray<string>
}

/** Host-only resolver. Identity comes from the durable backing record, never the viewer or URL. */
export const resolveSandboxExecution = (
  sandbox: Sandbox,
  admission: RepositoryAdmission,
): Effect.Effect<SandboxExecutionDescriptor, ForbiddenError | HubTransportError, Hub | MetadataStore> => Effect.gen(function* () {
  yield* requireRunningSandbox(sandbox)
  const refuse = () => new ForbiddenError({ code: "sandbox_execution_unavailable", message: "Sandbox execution is unavailable." })
  const metadata = yield* MetadataStore
  const raw = yield* metadata.get("sandbox", sandbox.id).pipe(Effect.mapError(() => new HubTransportError({ message: "Sandbox service unavailable.", status: 503 })))
  if (raw === undefined) return yield* Effect.fail(refuse())
  const record = yield* Effect.try({ try: () => JSON.parse(raw) as unknown, catch: refuse })
  if (typeof record !== "object" || record === null) return yield* Effect.fail(refuse())
  const value = record as Record<string, unknown>
  if (value.sandboxId !== sandbox.id || typeof value.owner !== "string" || !/^[A-Za-z0-9._@:-]{1,128}$/.test(value.owner) || !Array.isArray(value.mounts)) return yield* Effect.fail(refuse())
  const repoIds: string[] = []
  for (const mount of value.mounts as unknown[]) {
    if (typeof mount !== "object" || mount === null || typeof (mount as Record<string, unknown>).repoId !== "string") return yield* Effect.fail(refuse())
    const repoId = (mount as { repoId: string }).repoId
    const parts = repoId.split("/")
    if (parts.length !== 2 || !admission.isApproved(parts[0]!, parts[1]!)) return yield* Effect.fail(refuse())
    repoIds.push(repoId)
  }
  if (!Array.isArray(value.overlay) || value.overlay.some((entry: unknown) => typeof entry !== "object" || entry === null || !repoIds.includes(String((entry as Record<string, unknown>).repoId)))) {
    return yield* Effect.fail(refuse())
  }
  // A shared main box may expose committed public state only; no legacy owner's unpublished draft.
  if (sandbox.isMain && value.overlay.length !== 0) return yield* Effect.fail(refuse())
  if (sandbox.repo) {
    const repoId = canonicalSlug(sandbox.repo.org, sandbox.repo.repo)
    if (!repoId || repoIds.length !== 1 || repoIds[0] !== repoId) return yield* Effect.fail(refuse())
    const hub = yield* Hub
    const repo = yield* hub.getRepo(value.owner, repoId).pipe(Effect.mapError(refuse))
    if (repo.visibility !== "public") return yield* Effect.fail(refuse())
    if (sandbox.isMain && sandbox.id !== `main-${repoId.replace("/", "-")}`) return yield* Effect.fail(refuse())
    if (sandbox.isMain) {
      yield* hub.getPublicSandboxCommit(value.owner, sandbox.id, repoId, { isTrustedOwner: admission.canProvision, expectedRef: repo.defaultBranch }).pipe(Effect.mapError(refuse))
    }
  } else if (repoIds.length !== 0 || sandbox.isMain) return yield* Effect.fail(refuse())
  if (!sandbox.isMain && value.owner !== normalizeCitcActor(sandbox.ownerLogin)) return yield* Effect.fail(refuse())
  return { sandboxId: sandbox.id, actor: value.owner, repoIds }
}).pipe(Effect.withSpan("sh.sandbox_execution"))
