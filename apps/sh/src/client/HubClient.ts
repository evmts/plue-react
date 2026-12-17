import { Context, Effect, Layer, Schema } from "effect"
import { DEVICE_PERSON_HEADER } from "@smthrs/mvp/contracts/auth"
import { WAITLIST_JOIN_ROUTE } from "@smthrs/mvp/contracts/waitlist"
import type { WaitlistJoinResponse } from "@smthrs/mvp/contracts/waitlist"
import { RepositorySourceStatus } from "../protocol/RepositorySource.ts"
import { HubTransportError } from "../protocol/Errors.ts"
import type {
  Changeset,
  CommitInfo,
  CreateChangesetRequest,
  ForkSandboxRequest,
  OpenSandboxRequest,
  QuotaUsage,
  RecordCommitRequest,
  Sandbox,
  SandboxExecResponse,
  SessionInfo,
} from "../protocol/Schemas.ts"

export interface HubClientService {
  readonly baseUrl: string
  readonly wsUrlFor: (sandboxId: string, authentication?: "query" | "header") => string
  readonly session: () => Effect.Effect<SessionInfo, HubTransportError>
  readonly repositorySource: (org: string, repo: string) => Effect.Effect<RepositorySourceStatus, HubTransportError>
  readonly addRepositorySource: (org: string, repo: string) => Effect.Effect<RepositorySourceStatus, HubTransportError>
  readonly launchRepositorySource: (org: string, repo: string, requestId: string) => Effect.Effect<RepositorySourceStatus, HubTransportError>
  readonly repositoryAdmission: (org: string, repo: string) => Effect.Effect<{ readonly approved: boolean; readonly canAdd?: boolean }, HubTransportError>
  readonly requestRepository: (repoUrl: string, personId?: string | null) => Effect.Effect<WaitlistJoinResponse, HubTransportError>
  readonly listSandboxes: (filter?: {
    readonly org?: string
    readonly repo?: string
    readonly kind?: "empty" | "repo"
  }) => Effect.Effect<{ readonly sandboxes: ReadonlyArray<Sandbox>; readonly quota: QuotaUsage }, HubTransportError>
  readonly openSandbox: (
    req: OpenSandboxRequest,
  ) => Effect.Effect<{ readonly sandbox: Sandbox; readonly quota: QuotaUsage }, HubTransportError>
  readonly getSandbox: (sandboxId: string) => Effect.Effect<Sandbox, HubTransportError>
  readonly forkSandbox: (
    req: ForkSandboxRequest,
  ) => Effect.Effect<{ readonly sandbox: Sandbox; readonly quota: QuotaUsage }, HubTransportError>
  readonly stopSandbox: (
    sandboxId: string,
  ) => Effect.Effect<{ readonly sandbox: Sandbox; readonly quota: QuotaUsage }, HubTransportError>
  readonly recordCommit: (
    sandboxId: string,
    req: RecordCommitRequest,
  ) => Effect.Effect<{ readonly sandbox: Sandbox; readonly commit: CommitInfo }, HubTransportError>
  readonly execSandbox: (
    sandboxId: string,
    command: string,
    timeoutMs?: number,
  ) => Effect.Effect<SandboxExecResponse, HubTransportError>
  readonly listChangesets: (
    org: string,
    repo: string,
  ) => Effect.Effect<ReadonlyArray<Changeset>, HubTransportError>
  readonly createChangeset: (
    req: CreateChangesetRequest,
  ) => Effect.Effect<Changeset, HubTransportError>
  readonly mergeChangeset: (
    changesetId: string,
  ) => Effect.Effect<{ readonly changeset: Changeset; readonly mainSandbox: Sandbox }, HubTransportError>
  readonly mintToken: () => Effect.Effect<
    { readonly token: string; readonly mcpUrl: string; readonly cliAttachExample: string },
    HubTransportError
  >
  readonly mintHubToken: (repos?: ReadonlyArray<string>) => Effect.Effect<
    { readonly token: string; readonly actor: string; readonly hubUrl: string; readonly mountExample: string },
    HubTransportError
  >
  readonly hubHealth: () => Effect.Effect<
    { readonly ok: boolean; readonly service: string; readonly storage: string },
    HubTransportError
  >
}

export class HubClient extends Context.Service<HubClient, HubClientService>()("@smthrs/sh/HubClient") {}

export interface FetchHubClientOptions {
  readonly baseUrl?: string
  readonly token?: string
  readonly fetchImpl?: typeof fetch
}

/**
 * Client-agnostic HTTP client for smithers.sh.
 * Runs identically in the browser (`smithers.sh`), local CLI (`smithers-sh`), and bare-metal clients.
 */
export const makeFetchHubClient = (options: FetchHubClientOptions = {}): HubClientService => {
  const baseUrl = (options.baseUrl ?? "").replace(/\/$/, "")
  const fetcher = options.fetchImpl ?? globalThis.fetch.bind(globalThis)

  const requestJson = <T>(path: string, init?: RequestInit): Effect.Effect<T, HubTransportError> =>
    Effect.tryPromise({
      try: async () => {
        const headers: Record<string, string> = {
          ...(init?.body ? { "content-type": "application/json" } : {}),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        }
        const res = await fetcher(`${baseUrl}${path}`, {
          credentials: "include",
          ...init,
          headers: { ...headers, ...(init?.headers as Record<string, string> | undefined) },
        })
        const decoded: unknown = await res.json().catch(() => ({}))
        const data = decoded !== null && typeof decoded === "object" && !Array.isArray(decoded)
          ? decoded as Record<string, unknown> : {}
        if (!res.ok) {
          throw new HubTransportError({
            status: res.status,
            ...(typeof data["code"] === "string" ? { code: data["code"] } : {}),
            message: typeof data["message"] === "string" ? data["message"] : `HTTP ${res.status}`,
          })
        }
        return data as T
      },
      catch: (err) =>
        err instanceof HubTransportError
          ? err
          : new HubTransportError({
              message: err instanceof Error ? err.message : String(err),
            }),
    })

  const session = () => requestJson<SessionInfo>("/api/session")

  const sourceStatus = (org: string, repo: string, suffix: string, init?: RequestInit) =>
    requestJson<unknown>(`/api/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/${suffix}`, init).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(RepositorySourceStatus)),
      Effect.mapError((error) => error instanceof HubTransportError ? error : new HubTransportError({ message: "Invalid repository source status." })),
    )

  const wsUrlFor = (sandboxId: string, authentication: "query" | "header" = "query"): string => {
    const resolvedBase =
      baseUrl ||
      (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8787")
    const wsBase = resolvedBase.replace(/^https:/, "wss:").replace(/^http:/, "ws:")
    const tokenQuery = authentication === "query" && options.token ? `?token=${encodeURIComponent(options.token)}` : ""
    return `${wsBase}/api/sandboxes/${encodeURIComponent(sandboxId)}/ws${tokenQuery}`
  }

  return {
    baseUrl,
    wsUrlFor,
    session,
    repositorySource: (org, repo) => sourceStatus(org, repo, "source"),
    addRepositorySource: (org, repo) => sourceStatus(org, repo, "add", { method: "POST" }),
    launchRepositorySource: (org, repo, requestId) => sourceStatus(org, repo, "add/launch", { method: "POST", body: JSON.stringify({ requestId }) }),
    repositoryAdmission: (org, repo) =>
      requestJson<{ readonly approved?: unknown; readonly canAdd?: unknown }>(
        `/api/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/admission`,
      ).pipe(Effect.flatMap((data) => typeof data.approved === "boolean"
        ? Effect.succeed({ approved: data.approved, canAdd: data.canAdd === true })
        : Effect.fail(new HubTransportError({ message: "Could not check repository admission." })))),
    requestRepository: (repoUrl, expectedPerson) => Effect.gen(function* () {
      let personId = expectedPerson
      if (personId == null) {
        const current = yield* session().pipe(Effect.mapError(error => new HubTransportError({ code: "session_unavailable", message: error.message })))
        if (current.authenticated === true && current.user?.personId && expectedPerson === undefined) personId = current.user.personId
        else if (current.authenticated !== false || current.user !== null) {
          return yield* Effect.fail(new HubTransportError({ status: 401, message: "Check your account and try again." }))
        }
      }
      const canonicalUrl = repoUrl.replace(/\.git$/i, "").toLowerCase()
      return yield* requestJson<{ readonly status?: unknown; readonly repoUrl?: unknown; readonly position?: unknown }>(
        WAITLIST_JOIN_ROUTE, {
          method: "POST",
          ...(personId == null ? { credentials: "omit" } : { headers: { [DEVICE_PERSON_HEADER]: personId } }),
          body: JSON.stringify({ repoUrl: canonicalUrl }),
        },
      ).pipe(Effect.flatMap((data) => data.status === "submitted" && data.repoUrl === canonicalUrl &&
          typeof data.position === "number" && Number.isSafeInteger(data.position) && data.position > 0
        ? Effect.succeed({ status: "submitted" as const, repoUrl: canonicalUrl, position: data.position })
        : Effect.fail(new HubTransportError({ message: "No request receipt received. Try again." }))))
    }),
    listSandboxes: (filter) => {
      const qs = new URLSearchParams()
      if (filter?.org) qs.set("org", filter.org)
      if (filter?.repo) qs.set("repo", filter.repo)
      if (filter?.kind) qs.set("kind", filter.kind)
      const q = qs.toString()
      return requestJson(`/api/sandboxes${q ? `?${q}` : ""}`)
    },
    openSandbox: (req) =>
      requestJson("/api/sandboxes/open", { method: "POST", body: JSON.stringify(req) }),
    getSandbox: (sandboxId) =>
      requestJson<{ readonly sandbox: Sandbox }>(`/api/sandboxes/${encodeURIComponent(sandboxId)}`).pipe(
        Effect.map((r) => r.sandbox),
      ),
    forkSandbox: (req) =>
      requestJson(`/api/sandboxes/${encodeURIComponent(req.sourceSandboxId)}/fork`, {
        method: "POST",
        body: JSON.stringify(req.branch ? { branch: req.branch } : {}),
      }),
    stopSandbox: (sandboxId) =>
      requestJson(`/api/sandboxes/${encodeURIComponent(sandboxId)}/stop`, { method: "POST" }),
    recordCommit: (sandboxId, req) =>
      requestJson(`/api/sandboxes/${encodeURIComponent(sandboxId)}/commit`, {
        method: "POST",
        body: JSON.stringify(req),
      }),
    execSandbox: (sandboxId, command, timeoutMs) =>
      requestJson(`/api/sandboxes/${encodeURIComponent(sandboxId)}/exec`, {
        method: "POST",
        body: JSON.stringify(timeoutMs !== undefined ? { command, timeoutMs } : { command }),
      }),
    listChangesets: (org, repo) =>
      requestJson<{ readonly changesets: ReadonlyArray<Changeset> }>(
        `/api/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/changesets`,
      ).pipe(Effect.map((r) => r.changesets)),
    createChangeset: (req) =>
      requestJson<{ readonly changeset: Changeset }>("/api/changesets", {
        method: "POST",
        body: JSON.stringify(req),
      }).pipe(Effect.map((r) => r.changeset)),
    mergeChangeset: (changesetId) =>
      requestJson(`/api/changesets/${encodeURIComponent(changesetId)}/merge`, { method: "POST" }),
    mintToken: () => requestJson("/api/tokens", { method: "POST" }),
    mintHubToken: (repos) =>
      requestJson("/api/hub/token", {
        method: "POST",
        body: JSON.stringify(repos ? { repos } : {}),
      }),
    hubHealth: () => requestJson("/api/hub/v1/health"),
  }
}

export const HubClientLive = (options?: FetchHubClientOptions): Layer.Layer<HubClient> =>
  Layer.succeed(HubClient, makeFetchHubClient(options))
