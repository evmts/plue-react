import { Clock, Effect, Metric, Result } from "effect"
import type { RepositorySourceStatus as Status } from "../src/protocol/RepositorySource.ts"
import type { User } from "../src/protocol/Schemas.ts"
import { ForbiddenError, HubTransportError } from "../src/protocol/Errors.ts"
import { admittedCitcHub } from "./CitcAdmission.ts"
import type { ChangesetJournal } from "./ChangesetFlowHost.vibe"
import type { PublicSource } from "./PublicSource.ts"
import { canonicalSlug, sourceRequestKey, type RepositoryAdmission } from "./RepositoryAdmission.ts"
import {
  RepositorySourceFlowError,
  type RepositorySourceCallbacks,
  type RepositorySourceInput,
  type RepositorySourcePin,
  type RepositorySourceReceipt,
} from "./RepositorySourceFlowHost.vibe"
import { Hub, type HubError, type TreeEntry } from "./citc/index.ts"

type SourceState = "requested" | "importing" | "failed" | "ready"
type ImportRecord = {
  readonly input: RepositorySourceInput
  readonly previousReceipt?: RepositorySourceReceipt | undefined
  readonly operatorAdded?: true
  readonly state: SourceState
  readonly workspaceAvailable: boolean
  readonly receipt?: RepositorySourceReceipt
  readonly failure?: { code: string; message: string; retryable: boolean; retryAtMs?: number }
}
type Operations = {
  readonly import: (
    input: RepositorySourceInput,
  ) => Effect.Effect<RepositorySourceReceipt, RepositorySourceFlowError>
}
type ImportError = ForbiddenError | HubTransportError
export interface RepositorySources {
  readonly status: (user: User, slug: string) => Effect.Effect<Status, ImportError>
  readonly request: (user: User, slug: string) => Effect.Effect<Status, ImportError>
  readonly launch: (user: User, slug: string, requestId: string) => Effect.Effect<Status, ImportError>
  readonly checkOpen: (org: string, repo: string) => Effect.Effect<void, HubTransportError>
}

const pinKey = (id: string) => "repo-source/pin/" + id
const forbidden = () =>
  new ForbiddenError({ code: "repository_source_forbidden", message: "Repository source access denied." })
const unavailable = (code: string, message: string, status = 503, retryAtMs?: number) =>
  new HubTransportError({ code, message, status, ...(retryAtMs === undefined ? {} : { retryAtMs }) })
const flowError = (code: string, message: string, retryable: boolean, retryAtMs?: number) =>
  new RepositorySourceFlowError({ code, message, retryable, ...(retryAtMs === undefined ? {} : { retryAtMs }) })
const storageError = (err: HubError) =>
  err._tag === "HubStorageError"
    ? flowError("source_storage_unavailable", "Repository storage is unavailable.", true)
    : err._tag === "HubPermissionError"
      ? flowError("source_storage_forbidden", "Repository storage access denied.", false)
      : flowError("source_storage_conflict", "The source could not be installed in this workspace.", false)
const operations = Metric.counter("smithers_sh_repository_source_operations", { incremental: true })
const count = (operation: string, outcome: string) =>
  Metric.update(Metric.withAttributes(operations, { operation, outcome }), 1)

export const repositorySources = (
  journal: ChangesetJournal,
  admission: RepositoryAdmission,
  reader: PublicSource,
) =>
  Effect.gen(function* () {
    const raw = yield* Hub
    const hub = admittedCitcHub(raw, admission)
    const read = (slug: string) =>
      journal.get(sourceRequestKey(slug)).pipe(Effect.map((text) => (text ? (JSON.parse(text) as ImportRecord) : null)))
    const authorized = (input: RepositorySourceInput) =>
      admission.canProvision(input.actorLogin) && canonicalSlug(input.owner, input.repo) === input.owner + "/" + input.repo
    const canReplace = (user: User, row: ImportRecord) => {
      if (!admission.canProvision(user.login)) return false
      if (row.state === "ready") return !admission.isApproved(row.input.owner, row.input.repo)
      if (!admission.canProvision(row.input.actorLogin)) return true
      if (row.input.actorId !== user.id) return false
      return row.input.actorLogin !== user.login || (row.state === "failed" && row.failure?.retryable === false)
    }
    const fenced = (input: RepositorySourceInput) =>
      Effect.gen(function* () {
        if (!authorized(input))
          return yield* Effect.fail(flowError("source_forbidden", "Repository approval is required.", false))
        const row = yield* read(input.owner + "/" + input.repo)
        if (
          row?.input.operationId !== input.operationId ||
          row.input.actorId !== input.actorId ||
          row.input.actorLogin !== input.actorLogin
        ) {
          return yield* Effect.fail(flowError("source_conflict", "The repository add request changed.", false))
        }
      })
    const callbacks: RepositorySourceCallbacks = {
      pin: (input) =>
        Effect.gen(function* () {
          yield* fenced(input)
          const key = pinKey(input.operationId)
          const prior = yield* journal.get(key)
          if (prior) return JSON.parse(prior) as RepositorySourcePin
          const pin = yield* reader
            .resolve(input.owner, input.repo)
            .pipe(Effect.mapError((e) => flowError(e.code, e.message, e.retryable, e.retryAtMs)))
          if (yield* journal.compareAndSwap(key, null, JSON.stringify(pin))) return pin
          const winner = yield* journal.get(key)
          if (!winner)
            return yield* Effect.fail(
              flowError("source_pin_unavailable", "Could not reserve the source revision.", true),
            )
          return JSON.parse(winner) as RepositorySourcePin
        }),
      enumerate: (input, pin) =>
        fenced(input).pipe(
          Effect.andThen(reader.enumerate(pin)),
          Effect.mapError((e) => flowError(e.code, e.message, e.retryable, e.retryAtMs)),
        ),
      stage: (input, pin, entry) =>
        Effect.gen(function* () {
          yield* fenced(input)
          const bytes = yield* reader
            .readBlob(pin, entry)
            .pipe(Effect.mapError((e) => flowError(e.code, e.message, e.retryable, e.retryAtMs)))
          const sha256 = yield* raw.putBlob(input.actorLogin, bytes).pipe(Effect.mapError(storageError))
          return {
            path: entry.path,
            size: bytes.byteLength,
            mode: parseInt(entry.mode, 8),
            kind: entry.mode === "120000" ? ("symlink" as const) : ("file" as const),
            sha256,
          }
        }),
      finalize: (input, pin, staged) =>
        Effect.gen(function* () {
          yield* fenced(input)
          const slug = input.owner + "/" + input.repo
          if (canonicalSlug(pin.owner, pin.repo) !== slug)
            return yield* Effect.fail(
              flowError("source_identity_mismatch", "Source repository identity changed.", false),
            )
          // Re-admit the verified hosted snapshot without replacing the branch or its later edits.
          const prior = (yield* read(slug))?.previousReceipt
          if (prior && prior.sourceCommitOid === pin.commitSha && prior.gitTreeOid === pin.treeSha && prior.defaultBranch === pin.defaultBranch) {
            const readmitted = yield* Effect.result(
              raw.readmitSourceSnapshot({
                actor: input.actorLogin,
                repoId: slug,
                receipt: prior,
                sharedMain: {
                  sandboxId: "main-" + input.owner + "-" + input.repo,
                  isTrustedOwner: admission.canProvision,
                },
              }),
            )
            if (Result.isSuccess(readmitted)) return readmitted.success
            if (readmitted.failure._tag !== "HubNotFoundError") return yield* Effect.fail(storageError(readmitted.failure))
          }
          const entries = yield* Effect.forEach(staged, (entry) =>
            Effect.gen(function* () {
              if (entry.kind === "file") return entry as TreeEntry
              const bytes = yield* raw.getBlob(input.actorLogin, entry.sha256).pipe(Effect.mapError(storageError))
              const target = yield* Effect.try({
                try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
                catch: () => flowError("unsupported_symlink", "A source symlink cannot be represented.", false),
              })
              return { ...entry, target } as TreeEntry
            }),
          )
          return yield* raw
            .installSourceSnapshot({
              actor: input.actorLogin,
              repoId: slug,
              canonicalRepo: slug,
              defaultBranch: pin.defaultBranch,
              sourceCommitOid: pin.commitSha,
              expectedTreeOid: pin.treeSha,
              entries,
              sharedMain: {
                sandboxId: "main-" + input.owner + "-" + input.repo,
                isTrustedOwner: admission.canProvision,
              },
            })
            .pipe(Effect.mapError(storageError))
        }),
    }
    const connect = (engine: Operations): RepositorySources => {
      const status = (user: User, slug: string) =>
        Effect.gen(function* () {
          const [owner, repo] = slug.split("/")
          const operator = admission.canProvision(user.login)
          if (!owner || !repo || canonicalSlug(owner, repo) !== slug || (!operator && !admission.isApproved(owner, repo))) return yield* Effect.fail(forbidden())
          const record = yield* read(slug)
          if (!record || (record.state === "ready" && !admission.isApproved(owner, repo))) {
            const existing = yield* hub.getRepo(user.login, slug).pipe(
              Effect.as(true),
              Effect.catch((error) =>
                error._tag === "HubNotFoundError" || error._tag === "HubPermissionError"
                  ? Effect.succeed(false)
                  : Effect.fail(unavailable("source_status_unavailable", "Repository status unavailable.")),
              ),
            )
            return {
              state: existing ? "existing" : "unadded",
              canAdd: operator,
              canResume: false,
            } satisfies Status
          }
          const samePerson = operator && record.input.actorId === user.id && record.input.actorLogin === user.login
          return {
            state: record.state,
            workspaceAvailable: record.workspaceAvailable,
            canAdd: canReplace(user, record),
            canResume: samePerson && record.state !== "ready" && record.failure?.retryable !== false,
            ...(samePerson ? { requestId: record.input.operationId } : {}),
            ...(record.failure?.retryAtMs === undefined ? {} : { retryAtMs: record.failure.retryAtMs }),
            ...(record.receipt ? { sourceCommitOid: record.receipt.sourceCommitOid } : {}),
            ...(record.failure ? { error: record.failure.message, retryable: record.failure.retryable } : {}),
          } satisfies Status
        })
      return {
        status,
        request: (user, slug) =>
          Effect.gen(function* () {
            const [owner, repo] = slug.split("/")
            if (!owner || !repo || canonicalSlug(owner, repo) !== slug || !admission.canProvision(user.login))
              return yield* Effect.fail(forbidden())
            const prior = yield* journal.get(sourceRequestKey(slug))
            const previous = prior ? (JSON.parse(prior) as ImportRecord) : null
            if (previous && !canReplace(user, previous)) return yield* status(user, slug)
            const workspaceAvailable = previous?.workspaceAvailable ?? (yield* hub
              .getRepo(user.login, slug)
              .pipe(
                Effect.as(true),
                Effect.catch((error) =>
                  error._tag === "HubNotFoundError" || error._tag === "HubPermissionError"
                    ? Effect.succeed(false)
                    : Effect.fail(unavailable("source_status_unavailable", "Repository status unavailable.")),
                ),
              ))
            const input: RepositorySourceInput = {
              operationId: crypto.randomUUID(),
              actorId: user.id,
              actorLogin: user.login,
              owner,
              repo,
            }
            const previousReceipt = previous?.state === "ready" ? previous.receipt : previous?.previousReceipt
            const added = yield* journal.compareAndSwap(
              sourceRequestKey(slug),
              prior,
              JSON.stringify({ state: "requested", workspaceAvailable, input, previousReceipt } satisfies ImportRecord),
            )
            yield* count("request", added ? "accepted" : "duplicate")
            return yield* status(user, slug)
          }).pipe(Effect.withSpan("sh.repository_source.request")),
        launch: (user, slug, id) =>
          Effect.gen(function* () {
            const key = sourceRequestKey(slug)
            const before = yield* journal.get(key)
            const record = before ? (JSON.parse(before) as ImportRecord) : undefined
            if (
              !record ||
              record.input.actorId !== user.id ||
              record.input.actorLogin !== user.login ||
              record.input.operationId !== id ||
              !authorized(record.input)
            )
              return yield* Effect.fail(forbidden())
            if (record.state === "ready") return yield* status(user, slug)
            if (record.state === "failed" && record.failure?.retryable === false) {
              return yield* Effect.fail(unavailable(record.failure.code, record.failure.message, 409))
            }
            if (record.failure?.retryAtMs !== undefined && (yield* Clock.currentTimeMillis) < record.failure.retryAtMs) {
              yield* count("launch", "deferred")
              return yield* Effect.fail(unavailable(record.failure.code, record.failure.message, 503, record.failure.retryAtMs))
            }
            const running = JSON.stringify({
              state: "importing",
              previousReceipt: record.previousReceipt,
              workspaceAvailable: record.workspaceAvailable,
              input: record.input,
            } satisfies ImportRecord)
            if (before !== running && !(yield* journal.compareAndSwap(key, before, running))) {
              return yield* Effect.fail(
                unavailable("request_changed", "The add request changed. Reopen the repository.", 409),
              )
            }
            const result = yield* Effect.result(engine.import(record.input))
            if (Result.isFailure(result)) {
              const { code, message, retryable, retryAtMs } = result.failure
              const failed = JSON.stringify({
                state: "failed",
                previousReceipt: record.previousReceipt,
                workspaceAvailable: record.workspaceAvailable,
                input: record.input,
                failure: { code, message, retryable, ...(retryAtMs === undefined ? {} : { retryAtMs }) },
              } satisfies ImportRecord)
              if (!(yield* journal.compareAndSwap(key, running, failed))) {
                const latest = yield* read(slug)
                if (latest?.input.operationId === id && latest.state === "ready") return yield* status(user, slug)
              }
              yield* count("launch", "failed")
              return yield* Effect.fail(unavailable(code, message, retryable ? 503 : 409, retryAtMs))
            }
            const settled = JSON.stringify({
              state: "ready",
              operatorAdded: true as const,
              workspaceAvailable: record.workspaceAvailable,
              input: record.input,
              receipt: result.success,
            } satisfies ImportRecord)
            if (!(yield* journal.compareAndSwap(key, running, settled))) {
              const latest = yield* journal.get(key)
              // A duplicate launch may have reported a transient failure before this
              // launch obtained the storage receipt. Only settle the same request.
              if (latest !== settled) {
                const prior = latest ? (JSON.parse(latest) as ImportRecord) : null
                if (
                  prior?.input.operationId !== id ||
                  prior.state !== "failed" ||
                  !(yield* journal.compareAndSwap(key, latest, settled))
                ) {
                  if ((yield* journal.get(key)) !== settled)
                    return yield* Effect.fail(
                      unavailable("receipt_unrecorded", "Source installed. Retry to recover its receipt."),
                    )
                }
              }
            }
            yield* count("launch", "ready")
            return yield* status(user, slug)
          }).pipe(Effect.withSpan("sh.repository_source.launch")),
        checkOpen: (org, repo) =>
          Effect.gen(function* () {
            const slug = canonicalSlug(org, repo)
            const row = slug ? yield* read(slug) : null
            if (row && !row.workspaceAvailable && row.state !== "ready")
              return yield* Effect.fail(
                unavailable("repository_source_pending", "Repository source is not ready.", 409),
              )
          }),
      }
    }
    return { connect, callbacks }
  })
