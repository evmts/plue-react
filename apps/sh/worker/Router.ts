import { Effect, Result } from "effect"
import type { ShError } from "../src/protocol/Errors.ts"
import type { ForbiddenError, HubTransportError } from "../src/protocol/Errors.ts"
import { HubTransportError as HubTransportFailure } from "../src/protocol/Errors.ts"
import type {
  CreateChangesetRequest,
  ForkSandboxRequest,
  OpenSandboxRequest,
  RecordCommitRequest,
  SandboxExecRequest,
  SessionInfo,
  User,
} from "../src/protocol/Schemas.ts"
import {
  type AuthConfig,
  authenticateRequest,
  authenticateSessionRequest,
  lookupSession,
  authenticatePersonMergeRequest,
  clearOAuthStateCookieHeader,
  clearSessionCookieHeader,
  exchangeGitHubCode,
  oauthStateCookieHeader,
  readOAuthStateCookie,
  resolveRole,
  sessionCookieHeader,
  signOAuthState,
  signUserToken,
  verifyOAuthState,
} from "./Auth.ts"
import {
  handleCodeModeMcp,
  type JsonRpcRequest,
  type SandboxTerminalBridge,
} from "./CodeModeMcp.ts"
import { mintCitcToken, normalizeCitcActor } from "./CitcBridge.ts"
import type { HubCore } from "./HubCore.ts"
import { requireDriveSandbox, requireRunningSandbox, requireUser } from "./Policy.ts"
import { forwardWaitlistJoin, isWaitlistJoin } from "./WaitlistProxy.ts"

import { canonicalSlug } from "./RepositoryAdmission.ts"
import type { RepositorySources } from "./RepositorySource.ts"
import {
  classifyRouterRateRoute,
  clientRateIdentity,
  type EdgeRateLimiter,
  rateLimitedResponse,
} from "./RateLimit.ts"

export interface SandboxWebSocketHandler {
  readonly upgrade: (request: Request, sandboxId: string, user: User) => Effect.Effect<Response>
}

export interface CitcHubBridge {
  readonly handleHttp: (request: Request, verifiedActor?: string, options?: { readonly personAction?: true }) => Effect.Effect<Response>
  readonly ensureSandbox: (actorLogin: string, sandbox: import("../src/protocol/Schemas.ts").Sandbox) => Effect.Effect<void, ForbiddenError | HubTransportError>
  readonly forkSandbox: (
    actorLogin: string,
    sourceSandboxId: string,
    newSandbox: import("../src/protocol/Schemas.ts").Sandbox,
  ) => Effect.Effect<void, ForbiddenError | HubTransportError>
}

export interface RouterDeps {
  readonly hub: HubCore
  readonly auth: AuthConfig
  readonly terminal: SandboxTerminalBridge
  readonly ws: SandboxWebSocketHandler
  readonly sources?: RepositorySources
  readonly citc?: CitcHubBridge
  readonly rateLimit?: EdgeRateLimiter
}

const json = (body: unknown, status = 200, headers?: Record<string, string>): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...headers,
    },
  })

const errorResponse = (err: ShError): Response => {
  switch (err._tag) {
    case "UnauthorizedError":
      return json({ error: err._tag, message: err.message }, 401)
    case "ForbiddenError":
      return json({ error: err._tag, code: err.code, message: err.message }, 403)
    case "QuotaExceededError":
      return json(
        {
          error: err._tag,
          metric: err.metric,
          current: err.current,
          limit: err.limit,
          message: err.message,
        },
        429,
      )
    case "NotDriverError":
      return json({ error: err._tag, currentDriver: err.currentDriver, message: err.message }, 409)
    case "SandboxNotFoundError":
      return json({ error: err._tag, sandboxId: err.sandboxId, message: "Sandbox not found." }, 404)
    case "ChangesetNotFoundError":
      return json({ error: err._tag, changesetId: err.changesetId, message: "Changeset not found." }, 404)
    case "ChangesetConflictError":
      return json({ error: err._tag, message: err.message }, 409)
    case "HubTransportError":
      return json({ error: err.code ?? err._tag, message: err.message }, err.status ?? 502,
        err.retryAtMs === undefined ? undefined : { "retry-after": new Date(err.retryAtMs).toUTCString() })
  }
}

const readJson = <T>(request: Request): Effect.Effect<T, Error> =>
  Effect.tryPromise({
    try: () => request.json() as Promise<T>,
    catch: () => new Error("Invalid JSON request body"),
  })

/**
 * Only relative same-origin paths are valid OAuth redirect destinations; reject `//host`, `/\host`,
 * and CR/LF/tab. URL parsers drop all three characters, so `/<tab>/host` would resolve to `//host`.
 */
export const safeReturnPath = (raw: string | null | undefined): string =>
  typeof raw === "string" && raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith("/\\") && !/[\r\n\t]/.test(raw)
    ? raw
    : "/app"

const tryDecodeSegment = (raw: string): string | null => {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

export const handleRequest = (
  request: Request,
  deps: RouterDeps,
): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const url = new URL(request.url)
    const path = url.pathname
    const method = request.method.toUpperCase()
    const isSecure = url.protocol === "https:"

    // The hosted waitlist admits signed-out people too; preserve its authentication boundary.
    if (isWaitlistJoin(request)) {
      return yield* forwardWaitlistJoin(request, deps.auth.chatApi)
    }

    // Public status discloses approved slugs. Only the signed-in operator sees the option to add others.
    const admissionMatch = path.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/admission$/)
    if (admissionMatch && method === "GET") {
      let org: string
      let repo: string
      try {
        org = decodeURIComponent(admissionMatch[1]!)
        repo = decodeURIComponent(admissionMatch[2]!)
      } catch {
        return json({ approved: false })
      }
      const approved = deps.hub.admission.isApproved(org, repo)
      if (approved || !canonicalSlug(org, repo) || !request.headers.has("cookie")) return json({ approved })
      const user = yield* authenticateRequest(request, deps.auth)
      return json(user && deps.hub.admission.canProvision(user.login) ? { approved, canAdd: true } : { approved })
    }

    const enforceRateLimit = (userId?: string) =>
      Effect.gen(function* () {
        if (!deps.rateLimit) return undefined
        const route = classifyRouterRateRoute(method, path)
        if (!route) return undefined
        const key = clientRateIdentity(request, userId)
        if (!key) return undefined
        const verdict = yield* Effect.promise(() => deps.rateLimit!.check(route, key))
        return verdict.allowed ? undefined : rateLimitedResponse(verdict.retryAfterSeconds)
      })

    // --- Health check (unauthenticated, O(1)) ---
    if (path === "/api/health" && method === "GET") {
      yield* deps.hub.ping()
      return json({ ok: true, service: "smithers-sh" })
    }

    if (path.startsWith("/auth/") || path.startsWith("/api/auth/")) {
      const throttled = yield* enforceRateLimit()
      if (throttled) return throttled
    }

    // --- Hosted GitHub App OAuth pass-through via CHAT_API (smithers.sh) ---
    if (deps.auth.chatApi && path.startsWith("/api/auth/")) {
      return yield* Effect.promise(() => deps.auth.chatApi!.fetch(request))
    }

    // --- Auth routes ---
    if (path === "/auth/github" && method === "GET") {
      const returnTo = safeReturnPath(url.searchParams.get("returnTo"))
      if (deps.auth.chatApi) {
        return Response.redirect(
          `${url.origin}/api/auth/sign-in?return=${encodeURIComponent(returnTo)}`,
          302,
        )
      }
      if (deps.auth.githubClientId) {
        const nonceBytes = new Uint8Array(24)
        crypto.getRandomValues(nonceBytes)
        const nonce = Array.from(nonceBytes, (b) => b.toString(16).padStart(2, "0")).join("")
        const state = yield* signOAuthState(nonce, returnTo, deps.auth.sessionSecret)
        const redirectUri = `${url.origin}/auth/callback`
        const ghUrl = new URL("https://github.com/login/oauth/authorize")
        ghUrl.searchParams.set("client_id", deps.auth.githubClientId)
        ghUrl.searchParams.set("redirect_uri", redirectUri)
        ghUrl.searchParams.set("scope", "read:user repo")
        ghUrl.searchParams.set("state", state)
        return new Response(null, {
          status: 302,
          headers: {
            location: ghUrl.toString(),
            "set-cookie": oauthStateCookieHeader(nonce, isSecure),
          },
        })
      }
      if (deps.auth.allowDevLogin) {
        const login = url.searchParams.get("login") ?? "will"
        const roleParam = url.searchParams.get("role")
        const role =
          roleParam === "user"
            ? "user"
            : roleParam === "maintainer"
              ? "maintainer"
              : resolveRole(login, deps.auth)
        const devUser: User = {
          id: `dev:${login}`,
          login,
          avatarUrl: `https://github.com/${encodeURIComponent(login)}.png?size=64`,
          role,
        }
        const token = yield* signUserToken(devUser, deps.auth.sessionSecret)
        return new Response(null, {
          status: 302,
          headers: {
            location: returnTo,
            "set-cookie": sessionCookieHeader(token, isSecure),
          },
        })
      }
      return json({ error: "auth_not_configured", message: "GitHub OAuth is not configured." }, 503)
    }

    if (path === "/auth/callback" && method === "GET") {
      const code = url.searchParams.get("code")
      const rawState = url.searchParams.get("state")
      const cookieNonce = readOAuthStateCookie(request, isSecure)
      const clearStateCookie = clearOAuthStateCookieHeader(isSecure)
      if (!rawState || !cookieNonce) {
        return json({ error: "invalid_oauth_state", message: "Missing OAuth state." }, 403, {
          "set-cookie": clearStateCookie,
        })
      }
      const verifiedState = yield* verifyOAuthState(rawState, cookieNonce, deps.auth.sessionSecret)
      if (!verifiedState) {
        return json({ error: "invalid_oauth_state", message: "Invalid or expired OAuth state." }, 403, {
          "set-cookie": clearStateCookie,
        })
      }
      if (!code) {
        return json({ error: "missing_code", message: "Missing OAuth code." }, 400, {
          "set-cookie": clearStateCookie,
        })
      }
      const userResult = yield* Effect.result(exchangeGitHubCode(code, deps.auth))
      if (Result.isFailure(userResult)) {
        return json({ error: "oauth_failed", message: userResult.failure.message }, 401, {
          "set-cookie": clearStateCookie,
        })
      }
      const token = yield* signUserToken(userResult.success, deps.auth.sessionSecret)
      const headers = new Headers({ location: safeReturnPath(verifiedState.returnTo) })
      headers.append("set-cookie", sessionCookieHeader(token, isSecure))
      headers.append("set-cookie", clearStateCookie)
      return new Response(null, {
        status: 302,
        headers,
      })
    }

    if (path === "/auth/logout") {
      if (method !== "POST") {
        return json(
          { error: "method_not_allowed", message: "Use POST /auth/logout to sign out." },
          405,
          { allow: "POST" },
        )
      }
      const secFetchSite = request.headers.get("sec-fetch-site")
      const origin = request.headers.get("origin")
      if (secFetchSite === "cross-site" || (origin !== null && origin !== url.origin)) {
        return json({ error: "csrf_rejected", message: "Cross-origin logout is rejected." }, 403)
      }
      if (deps.auth.chatApi) {
        const cookie = request.headers.get("cookie")
        const res = yield* Effect.promise(() =>
          deps.auth.chatApi!.fetch(
            new Request(`${url.origin}/api/auth/sign-out`, {
              method: "POST",
              headers: cookie ? { cookie } : {},
            }),
          ),
        )
        const headers = new Headers({ location: "/" })
        const setCookie = res.headers.get("set-cookie")
        if (setCookie) headers.append("set-cookie", setCookie)
        headers.append("set-cookie", clearSessionCookieHeader(isSecure))
        return new Response(null, { status: 302, headers })
      }
      return new Response(null, {
        status: 302,
        headers: {
          location: "/",
          "set-cookie": clearSessionCookieHeader(isSecure),
        },
      })
    }

    // --- Layer 1 CitC Hub HTTP API (`/api/hub/v1/*` and container loopback `/v1/*`) ---
    if (deps.citc && (path.startsWith("/api/hub/v1/") || path.startsWith("/v1/"))) {
      // Authenticate optional smithers.sh session cookie / bearer token (direct `sh1.` tokens verify inside `handleHubRequest`)
      const maybeShUser = yield* authenticateRequest(request, deps.auth)
      const throttled = yield* enforceRateLimit(maybeShUser?.id)
      if (throttled) return throttled
      const person = yield* authenticatePersonMergeRequest(request, deps.auth)
      return yield* deps.citc.handleHttp(request, maybeShUser?.login, person && person.id === maybeShUser?.id && person.login === maybeShUser.login ? { personAction: true } : undefined)
    }

    // --- Session info ---
    if (path === "/api/session" && method === "GET") {
      const throttled = yield* enforceRateLimit()
      if (throttled) return throttled
      const maybeUser = yield* lookupSession(request, deps.auth)
      if (maybeUser === undefined) return json({ error: "session_unavailable", message: "Could not check your account. Try again." }, 503)
      if (!maybeUser && !deps.auth.chatApi && !deps.auth.githubClientId && !deps.auth.allowDevLogin) {
        return json({ error: "auth_not_configured", message: "GitHub sign-in is unavailable." }, 503)
      }
      const quota = maybeUser ? yield* deps.hub.quotaOf(maybeUser) : null
      const info: SessionInfo = {
        authenticated: maybeUser !== null,
        user: maybeUser,
        quota,
        authMode: deps.auth.allowDevLogin && !deps.auth.chatApi && !deps.auth.githubClientId ? "dev" : "github",
      }
      return json(info)
    }

    // All remaining /api/* routes require GitHub sign-in
    const userRes = yield* Effect.result(requireUser(yield* authenticateRequest(request, deps.auth)))
    if (Result.isFailure(userRes)) return errorResponse(userRes.failure)
    const user = userRes.success
    const throttled = yield* enforceRateLimit(user.id)
    if (throttled) return throttled

    if (path === "/api/me/agent" || path === "/api/me/agent/connect") {
      if (method !== "POST") return json({ code: "method" }, 405)
      const cookie = request.headers.get("cookie")
      const person = user.personId
      if (!cookie || !person || request.headers.get("x-smithers-device-person") !== person ||
        request.headers.has("authorization") || request.headers.get("origin") !== url.origin ||
        request.headers.get("sec-fetch-site") === "cross-site" ||
        request.headers.get("content-type")?.split(";")[0] !== "application/json") {
        return json({ code: "forbidden" }, 403)
      }
      const api = deps.auth.chatApi
      if (!api) return json({ code: "unavailable" }, 503)
      // Forward only this person's session and the bounded command. ChatApi
      // resolves the cookie itself. Never forward bearer or delegation headers.
      return yield* Effect.tryPromise(() => api.fetch(new Request(url.origin + path, {
        method: "POST", body: request.body,
        headers: { cookie, "content-type": "application/json", "x-smithers-device-person": person },
        duplex: "half", redirect: "error",
      } as RequestInit))).pipe(Effect.catch(() => Effect.succeed(json({ code: "unavailable" }, 503))))
    }

    const sourceRoute = /^\/api\/repos\/([^/]+)\/([^/]+)\/(source|add|add\/launch)$/.exec(path)
    if (sourceRoute) {
      const [, owner, name, action] = sourceRoute
      let slug: string | undefined
      try { slug = canonicalSlug(decodeURIComponent(owner!), decodeURIComponent(name!)) }
      catch { return json({ error: "invalid_repository" }, 400) }
      if (!slug) return json({ error: "invalid_repository" }, 400)
      if (!deps.sources) return json({ error: "source_unavailable", message: "Repository source is unavailable." }, 503)
      if (action === "source" && method === "GET") {
        const state = yield* Effect.result(deps.sources.status(user, slug))
        return Result.isFailure(state) ? errorResponse(state.failure) : json(state.success)
      }
      if (action === "source" || method !== "POST") return json({ error: "method_not_allowed" }, 405)
      const person = yield* authenticatePersonMergeRequest(request, deps.auth)
      if (!person || person.id !== user.id || person.login !== user.login) return json({ error: "person_required", message: "A person must add the repository." }, 403)
      if (action === "add") {
        const state = yield* Effect.result(deps.sources.request(person, slug))
        return Result.isFailure(state) ? errorResponse(state.failure) : json(state.success, state.success.state === "ready" ? 200 : 202)
      }
      const body = yield* Effect.result(readJson<{ requestId?: unknown }>(request))
      if (Result.isFailure(body) || typeof body.success?.requestId !== "string") return json({ error: "invalid_request", message: "An add request ID is required." }, 400)
      const state = yield* Effect.result(deps.sources.launch(person, slug, body.success.requestId))
      return Result.isFailure(state) ? errorResponse(state.failure) : json(state.success)
    }

    // Mint a signed Layer 1 CitC Hub bearer token (`sh1.<payload>.<hmac>`) for `sfs` / `sfsd`
    if (path === "/api/hub/token" && method === "POST") {
      const sessionUser = yield* authenticateSessionRequest(request, deps.auth)
      if (!sessionUser || sessionUser.id !== user.id || sessionUser.login !== user.login) {
        return json({ error: "ForbiddenError", code: "session_required", message: "An interactive session is required to mint hub tokens." }, 403)
      }
      const bodyRes = yield* readJson<{ readonly repos?: ReadonlyArray<string> }>(request).pipe(
        Effect.catch(() => Effect.succeed({} as { readonly repos?: ReadonlyArray<string> })),
      )
      const actor = normalizeCitcActor(user.login)
      const hubToken = mintCitcToken(deps.auth.sessionSecret, actor, bodyRes.repos)
      const hubUrl = `${url.origin}/api/hub`
      return json({
        token: hubToken,
        actor,
        hubUrl,
        ...(bodyRes.repos ? { repos: bodyRes.repos } : {}),
        mountExample: `SFS_HUB_TOKEN=<token> sfsd daemon --hub ${hubUrl} --actor ${actor} --sandbox sb-local --mode nfs`,
      })
    }

    // Mint a bearer token for local CLI, bare-metal client, or external MCP Code Mode agent
    if (path === "/api/tokens" && method === "POST") {
      const sessionUser = yield* authenticateSessionRequest(request, deps.auth)
      if (!sessionUser || sessionUser.id !== user.id || sessionUser.login !== user.login) {
        return json({ error: "ForbiddenError", code: "session_required", message: "An interactive session is required to mint bearer tokens." }, 403)
      }
      const token = yield* signUserToken(user, deps.auth.sessionSecret, 7 * 24 * 3600, "delegated")
      return json({
        token,
        user,
        mcpUrl: `${url.origin}/api/mcp`,
        cliAttachExample: `SMITHERS_TOKEN=<token> smithers-sh attach --url ${url.origin}`,
      })
    }

    // --- Smithers Code Mode MCP endpoint ---
    if (path === "/api/mcp" && method === "POST") {
      const bodyRes = yield* Effect.result(readJson<JsonRpcRequest>(request))
      if (Result.isFailure(bodyRes)) {
        return json(
          { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
          400,
        )
      }
      const citcBridge = deps.citc
        ? {
          request: (
            reqMethod: string,
            reqPath: string,
            reqBody?: string | Uint8Array,
            contentType?: string,
          ) =>
            deps.citc!.handleHttp(
              new Request(`${url.origin}${reqPath}`, {
                method: reqMethod,
                ...(contentType ? { headers: { "content-type": contentType } } : {}),
                ...(reqBody !== undefined
                  ? {
                    body:
                      typeof reqBody === "string"
                        ? reqBody
                        : new Uint8Array(reqBody),
                  }
                  : {}),
              }),
              user.login,
            ),
          mintToken: (repos?: ReadonlyArray<string>) => {
            const actor = normalizeCitcActor(user.login)
            return {
              token: mintCitcToken(deps.auth.sessionSecret, actor, repos),
              actor,
              hubUrl: `${url.origin}/api/hub`,
            }
          },
          ensureSandbox: (sandbox: import("../src/protocol/Schemas.ts").Sandbox) => deps.citc!.ensureSandbox(user.login, sandbox),
        }
        : undefined
      const rpcResp = yield* handleCodeModeMcp(
        deps.hub,
        deps.terminal,
        user,
        bodyRes.success,
        citcBridge,
      )
      return json(rpcResp)
    }

    // --- Sandboxes ---
    if (path === "/api/sandboxes" && method === "GET") {
      const org = url.searchParams.get("org") ?? undefined
      const repo = url.searchParams.get("repo") ?? undefined
      const kind = (url.searchParams.get("kind") as "empty" | "repo" | null) ?? undefined
      const roster = yield* Effect.result(deps.hub.listSandboxes(user, {
        ...(org ? { org } : {}),
        ...(repo ? { repo } : {}),
        ...(kind ? { kind } : {}),
      }))
      if (Result.isFailure(roster)) return errorResponse(roster.failure)
      const sandboxes = roster.success
      const quota = yield* deps.hub.quotaOf(user)
      return json({ sandboxes, quota })
    }

    if (path === "/api/sandboxes/open" && method === "POST") {
      const bodyRes = yield* Effect.result(readJson<OpenSandboxRequest>(request))
      if (Result.isFailure(bodyRes)) {
        return json({ error: "bad_request", message: bodyRes.failure.message }, 400)
      }
      const res = yield* Effect.result(deps.hub.openSandbox(user, bodyRes.success))
      if (Result.isFailure(res)) return errorResponse(res.failure)
      if (deps.citc) {
        const ensured = yield* Effect.result(deps.citc.ensureSandbox(user.login, res.success))
        if (Result.isFailure(ensured)) return errorResponse(ensured.failure)
      }
      const quota = yield* deps.hub.quotaOf(user)
      return json({ sandbox: res.success, quota }, 201)
    }

    const sandboxMatch = path.match(/^\/api\/sandboxes\/([^/]+)(?:\/(fork|stop|commit|exec|ws))?$/)
    if (sandboxMatch) {
      const sandboxId = tryDecodeSegment(sandboxMatch[1]!)
      if (sandboxId === null) return json({ error: "bad_request", message: "Invalid sandbox identifier encoding." }, 400)
      const action = sandboxMatch[2]

      if (!action && method === "GET") {
        const res = yield* Effect.result(deps.hub.getSandboxForUser(user, sandboxId))
        if (Result.isFailure(res)) return errorResponse(res.failure)
        if (deps.citc && res.success.status !== "recovery-required") {
          const access = yield* Effect.result(deps.citc.ensureSandbox(user.login, res.success))
          if (Result.isFailure(access)) return errorResponse(access.failure)
        }
        return json({ sandbox: res.success })
      }

      if (action === "fork" && method === "POST") {
        const bodyRes = yield* readJson<Partial<ForkSandboxRequest>>(request).pipe(
          Effect.catch(() => Effect.succeed({} as Partial<ForkSandboxRequest>)),
        )
        const res = yield* Effect.result(
          deps.hub.forkSandbox(user, {
            sourceSandboxId: sandboxId,
            ...(bodyRes.branch ? { branch: bodyRes.branch } : {}),
          }),
        )
        if (Result.isFailure(res)) return errorResponse(res.failure)
        if (deps.citc && !deps.hub.preparesForks) {
          const ensured = yield* Effect.result(deps.citc.forkSandbox(user.login, sandboxId, res.success))
          if (Result.isFailure(ensured)) return errorResponse(ensured.failure)
        }
        const quota = yield* deps.hub.quotaOf(user)
        return json({ sandbox: res.success, quota }, 201)
      }

      if (action === "stop" && method === "POST") {
        const pending = yield* Effect.result(deps.hub.requestStopSandbox(user, sandboxId))
        if (Result.isFailure(pending)) return errorResponse(pending.failure)
        let sandbox = pending.success
        if (sandbox.status !== "stopped" && sandbox.status !== "recovery-required") {
          if (!deps.terminal.stop) return json({ error: "terminal_stop_unavailable", message: "Stop is not confirmed. Retry Stop." }, 503)
          const stopped = yield* Effect.result(deps.terminal.stop(sandboxId, sandbox.stopOperationId!))
          if (Result.isFailure(stopped)) return stopped.failure instanceof HubTransportFailure
            ? errorResponse(stopped.failure)
            : json({ error: "terminal_stop_failed", message: "Stop is not confirmed. Retry Stop." }, 503)
          const completed = yield* Effect.result(deps.hub.finalizeStopSandbox(user, sandboxId, stopped.success))
          if (Result.isFailure(completed)) return errorResponse(completed.failure)
          sandbox = completed.success
        }
        const quota = yield* deps.hub.quotaOf(user)
        return json({ sandbox, quota })
      }

      if (action === "commit" && method === "POST") {
        const bodyRes = yield* Effect.result(readJson<RecordCommitRequest>(request))
        if (Result.isFailure(bodyRes)) {
          return json({ error: "bad_request", message: bodyRes.failure.message }, 400)
        }
        const res = yield* Effect.result(deps.hub.recordCommit(user, sandboxId, bodyRes.success))
        return Result.isFailure(res) ? errorResponse(res.failure) : json(res.success, 201)
      }

      if (action === "exec" && method === "POST") {
        const sbRes = yield* Effect.result(deps.hub.getSandboxForUser(user, sandboxId, false))
        if (Result.isFailure(sbRes)) return errorResponse(sbRes.failure)
        const running = yield* Effect.result(requireRunningSandbox(sbRes.success))
        if (Result.isFailure(running)) return errorResponse(running.failure)
        const permRes = yield* Effect.result(requireDriveSandbox(user, sbRes.success))
        if (Result.isFailure(permRes)) return errorResponse(permRes.failure)
        const bodyRes = yield* Effect.result(readJson<SandboxExecRequest>(request))
        if (Result.isFailure(bodyRes)) {
          return json({ error: "bad_request", message: bodyRes.failure.message }, 400)
        }
        yield* deps.hub.recordComputeActivity(sandboxId)
        const execRes = yield* Effect.result(
          deps.terminal.exec(sandboxId, bodyRes.success.command, bodyRes.success.timeoutMs),
        )
        return Result.isFailure(execRes)
          ? execRes.failure instanceof HubTransportFailure
            ? errorResponse(execRes.failure)
            : json({ error: "exec_failed", message: execRes.failure.message }, 500)
          : json(execRes.success)
      }

      if (action === "ws" && method === "GET") {
        const sbRes = yield* Effect.result(deps.hub.getSandboxForUser(user, sandboxId, false))
        if (Result.isFailure(sbRes)) return errorResponse(sbRes.failure)
        const running = yield* Effect.result(requireRunningSandbox(sbRes.success))
        if (Result.isFailure(running)) return errorResponse(running.failure)
        if (deps.citc) {
          const access = yield* Effect.result(deps.citc.ensureSandbox(user.login, sbRes.success))
          if (Result.isFailure(access)) return errorResponse(access.failure)
        }
        yield* deps.hub.recordComputeActivity(sandboxId)
        return yield* deps.ws.upgrade(request, sandboxId, user)
      }
    }

    // --- Stacked Changesets ---
    const repoCsMatch = path.match(/^\/api\/repos\/([^/]+)\/([^/]+)\/changesets$/)
    if (repoCsMatch && method === "GET") {
      const org = tryDecodeSegment(repoCsMatch[1]!)
      const repo = tryDecodeSegment(repoCsMatch[2]!)
      if (org === null || repo === null) return json({ error: "bad_request", message: "Invalid repository encoding." }, 400)
      const changesets = yield* Effect.result(deps.hub.listChangesets(org, repo))
      return Result.isFailure(changesets) ? errorResponse(changesets.failure) : json({ changesets: changesets.success })
    }

    if (path === "/api/changesets" && method === "POST") {
      const bodyRes = yield* Effect.result(readJson<CreateChangesetRequest>(request))
      if (Result.isFailure(bodyRes)) {
        return json({ error: "bad_request", message: bodyRes.failure.message }, 400)
      }
      const res = yield* Effect.result(deps.hub.createChangeset(user, bodyRes.success))
      return Result.isFailure(res) ? errorResponse(res.failure) : json({ changeset: res.success }, 201)
    }

    const mergeMatch = path.match(/^\/api\/changesets\/([^/]+)\/merge$/)
    if (mergeMatch && method === "POST") {
      const changesetId = tryDecodeSegment(mergeMatch[1]!)
      if (changesetId === null) return json({ error: "bad_request", message: "Invalid changeset identifier encoding." }, 400)
      const person = yield* authenticatePersonMergeRequest(request, deps.auth)
      if (!person) return json({ error: "ForbiddenError", code: "person_session_required", message: "Sign in as a person to merge this changeset." }, 403)
      const res = yield* Effect.result(deps.hub.mergeChangeset(person, changesetId, "person"))
      return Result.isFailure(res) ? errorResponse(res.failure) : json(res.success)
    }

    return json({ error: "not_found", message: `Route not found: ${method} ${path}` }, 404)
  })
