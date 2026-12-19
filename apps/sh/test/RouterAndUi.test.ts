import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { makeFetchHubClient } from "../src/client/HubClient.ts"
import { AppRoute, repositoryRoute } from "../src/ui/routes.ts"
import { hostingRepositorySlug } from "../src/protocol/Repository.ts"
import { type AuthConfig, signUserToken, workerAuthConfig } from "../worker/Auth.ts"
import type { SandboxTerminalBridge } from "../worker/CodeModeMcp.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { makeDurableObjectHubStore } from "../worker/HubObject.ts"
import { handleRequest } from "../worker/Router.ts"
import { handleSiteRequest } from "../worker/index.ts"

const auth: AuthConfig = {
  sessionSecret: "test-secret-smithers-sh",
  maintainerLogins: new Set(["will"]),
  allowDevLogin: true,
}

const makeTestApp = (config: AuthConfig = auth) => {
  const hub = new HubCore({ admission: repositoryAdmission("smithersai/smithers"), store: makeMemoryHubStore() })
  const terminal: SandboxTerminalBridge = {
    exec: (id, cmd) => Effect.succeed({ exitCode: 0, output: `${id}:${cmd}`, durationMs: 1 }),
    screen: (id) => Effect.succeed(`screen:${id}`),
    send: () => Effect.void,
  }
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const req = new Request(url.startsWith("http") ? url : `http://smithers.sh${url}`, init)
    return Effect.runPromise(
      handleRequest(req, {
        hub,
        auth: config,
        terminal,
        ws: { upgrade: () => Effect.succeed(new Response("ok", { status: 200 })) },
      }),
    )
  }
  return { hub, fetchImpl }
}

describe("HTTP Router, Client SDK, and @effect/ui Routes", () => {
  it("keeps hosted authentication closed when an identity binding or signing secret is missing", async () => {
    const secret = { SESSION_SECRET: "local-fixture-secret" }
    expect(() => workerAuthConfig({})).toThrow("signing secret")
    expect(() => workerAuthConfig({ AUTH_DEV_MODE: "true", SESSION_SECRET: "" })).toThrow("signing secret")
    for (const settings of [secret, { ...secret, AUTH_DEV_MODE: "false" }]) {
      const closed = workerAuthConfig(settings)
      expect(closed.allowDevLogin).toBe(false)
      const { fetchImpl } = makeTestApp(closed)
      const response = await fetchImpl("https://smithers.sh/auth/github?login=will&role=maintainer")
      expect(response.headers.get("set-cookie")).toBeNull()
      expect(response.status).toBe(503)
      expect((await fetchImpl("https://smithers.sh/api/session")).status).toBe(503)
    }
    expect(workerAuthConfig({ ...secret, AUTH_DEV_MODE: "true" }).allowDevLogin).toBe(true)
    expect(workerAuthConfig({ ...secret, AUTH_DEV_MODE: "true", GITHUB_CLIENT_ID: "client" }).allowDevLogin).toBe(false)
  })

  it("serves a no-store /sw.js kill-switch that clears legacy PWA caches and unregisters itself", async () => {
    const noopFetcher = {
      fetch: async () => new Response("not found", { status: 404 }),
    }
    const res = await handleSiteRequest(new Request("https://smithers.sh/sw.js"), {
      ASSETS: noopFetcher,
      SH_API: noopFetcher,
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toContain("application/javascript")
    expect(res.headers.get("cache-control")).toContain("no-store")
    const body = await res.text()
    expect(body).toContain("skipWaiting")
    expect(body).toContain("caches.keys")
    expect(body).toContain("unregister")
  })

  it("matches /, /app, /:org/:repo, and /:org/:repo/:sandboxId and leaves /api/*, /auth/*, and /docs to the server", () => {
    expect(AppRoute.Landing()._tag).toBe("Landing")
    expect(AppRoute.App()._tag).toBe("App")
    const repo = AppRoute.Repo({ params: { org: "smithersai", repo: "zmux" } })
    expect(repo._tag).toBe("Repo")
    expect(repo.params).toEqual({ org: "smithersai", repo: "zmux" })
    const sb = AppRoute.RepoSandbox({
      params: { org: "smithersai", repo: "zmux", sandboxId: "sb-123" },
    })
    expect(sb.params.sandboxId).toBe("sb-123")

    // Client routes parse as Some
    expect(Option.isSome(AppRoute.parse("/"))).toBe(true)
    expect(Option.isSome(AppRoute.parse("/app"))).toBe(true)
    expect(Option.isSome(AppRoute.parse("/smithersai/smithers"))).toBe(true)
    expect(Option.isSome(AppRoute.parse("/smithersai/smithers/sb-123"))).toBe(true)

    expect(AppRoute.parse("/host")).toEqual(Option.some(AppRoute.Host()))
    expect(AppRoute.parse("/host/hello")).toEqual(Option.some(repositoryRoute("host", "hello")))
    expect(AppRoute.parse("/app/repos/api/tool.js")).toEqual(Option.some(repositoryRoute("api", "tool.js")))
    expect(AppRoute.parse("/app/repos/api/tool.js/sb-123")).toEqual(Option.some(repositoryRoute("api", "tool.js", "sb-123")))
    // Server-handled routes MUST parse as None so BrowserRouter never intercepts clicks on them!
    expect(Option.isNone(AppRoute.parse("/api/auth/sign-in?return=%2Fapp"))).toBe(true)
    expect(Option.isNone(AppRoute.parse("/auth/github?returnTo=%2Fapp"))).toBe(true)
    expect(Option.isNone(AppRoute.parse("/auth/logout"))).toBe(true)
    expect(Option.isNone(AppRoute.parse("/docs"))).toBe(true)
    expect(Option.isNone(AppRoute.parse("/docs/quickstart"))).toBe(true)
  })

  it("selects only a GitHub repository root from hosting form input", () => {
    for (const value of [" Example/Project.git ", "HTTPS://GITHUB.COM:443/Example/Project/?tab=readme#top"]) {
      expect(hostingRepositorySlug(value)).toBe("example/project")
    }
    expect(hostingRepositorySlug("org/.github")).toBe("org/.github")
    for (const value of ["", "foo", "//github.com/org/repo", "https://example.org/org/repo",
      "https://user@github.com/org/repo", "https://github.com:8000/org/repo", "org/repo/tree/main",
      "org/../other", "org/repo%2fname", "https://github.com/org/repo/issues", "https://github.com.evil.test/org/repo"]) {
      expect(hostingRepositorySlug(value)).toBeUndefined()
    }
  })

  it("authenticates users via CHAT_API service binding and proxies /api/auth/*", async () => {
    const hub = new HubCore({ admission: repositoryAdmission("smithersai/smithers"), store: makeMemoryHubStore() })
    const terminal: SandboxTerminalBridge = {
      exec: (id, cmd) => Effect.succeed({ exitCode: 0, output: `${id}:${cmd}`, durationMs: 1 }),
      screen: (id) => Effect.succeed(`screen:${id}`),
      send: () => Effect.void,
    }
    const chatApi = {
      fetch: async (input: RequestInfo | URL) => {
        const req = input instanceof Request ? input : new Request(input)
        const u = new URL(req.url)
        if (u.pathname === "/api/auth/session") {
          const cookie = req.headers.get("cookie") ?? ""
          if (cookie.includes("host_sess=valid")) {
            return new Response(
              JSON.stringify({ signedIn: true, personId: "42", login: "will", role: "admin" }),
              { headers: { "content-type": "application/json" } },
            )
          }
          return new Response(JSON.stringify({ signedIn: false, available: true }), {
            headers: { "content-type": "application/json" },
          })
        }
        if (u.pathname === "/api/auth/sign-in") {
          return Response.redirect("https://github.com/login/oauth/authorize?client_id=test", 302)
        }
        return new Response("not found", { status: 404 })
      },
    }
    const hostedAuth: AuthConfig = {
      sessionSecret: "test-secret",
      chatApi,
      maintainerLogins: new Set(["will"]),
      allowDevLogin: false,
    }
    const call = (path: string, headers?: Record<string, string>) =>
      Effect.runPromise(
        handleRequest(new Request(`https://smithers.sh${path}`, headers ? { headers } : {}), {
          hub,
          auth: hostedAuth,
          terminal,
          ws: { upgrade: () => Effect.succeed(new Response("ok")) },
        }),
      )

    const signInRes = await call("/api/auth/sign-in?return=%2Fapp")
    expect(signInRes.status).toBe(302)
    expect(signInRes.headers.get("location")).toContain("github.com/login/oauth")

    const sessionRes = await call("/api/session", { cookie: "host_sess=valid" })
    const session = (await sessionRes.json()) as {
      authenticated: boolean
      authMode: string
      user: { login: string; role: string }
    }
    expect(session.authenticated).toBe(true)
    expect(session.authMode).toBe("github")
    expect(session.user.login).toBe("will")
    expect(session.user.role).toBe("maintainer")
  })

  it("only forwards same-origin JSON agent requests with a cookie and no delegated credentials", async () => {
    const received: Request[] = []
    const { fetchImpl } = makeTestApp({
      ...auth, allowDevLogin: false,
      chatApi: { fetch: async input => {
        const request = input instanceof Request ? input : new Request(input)
        if (new URL(request.url).pathname === "/api/auth/session") {
          return Response.json(request.headers.has("cookie")
            ? { signedIn: true, personId: "42", login: "will", role: "admin" }
            : { signedIn: false, available: true })
        }
        received.push(request)
        return Response.json({ state: "starting" }, { status: 202 })
      } },
    })
    const send = (headers: Record<string, string>) =>
      fetchImpl("https://smithers.sh/api/me/agent?ignored=true", { method: "POST", headers, body: '{"op":"status"}' })
    const base = { origin: "https://smithers.sh", cookie: "host_sess=valid", "content-type": "application/json", "x-smithers-device-person": "42" }
    expect((await send({ origin: base.origin })).status).toBe(401)
    for (const invalid of [
      { ...base, "x-smithers-device-person": "other" }, { ...base, "x-smithers-device-person": "" },
      { ...base, origin: "https://other.example" }, { ...base, origin: "" },
      { ...base, "content-type": "text/plain" }, { ...base, "sec-fetch-site": "cross-site" },
    ]) expect((await send(invalid)).status).toBe(403)
    expect((await send({ ...base, authorization: "Bearer invalid" })).ok).toBe(false)
    expect(received).toHaveLength(0)
    expect((await send({ ...base, "x-actor": "forged" })).status).toBe(202)
    expect(received).toHaveLength(1)
    expect(received[0]!.url).toBe("https://smithers.sh/api/me/agent")
    expect(received[0]!.headers.get("cookie")).toBe(base.cookie)
    expect(received[0]!.headers.has("x-actor")).toBe(false)
    expect(received[0]!.headers.get("x-smithers-device-person")).toBe("42")
    expect(await received[0]!.json()).toEqual({ op: "status" })
    const connect = "https://smithers.sh/api/me/agent/connect"
    expect((await fetchImpl(connect, { method: "DELETE", headers: base })).status).toBe(405)
    expect((await fetchImpl(connect, { method: "POST", headers: { ...base, origin: "https://flows.smithers.sh" } })).status).toBe(403)
    expect((await fetchImpl(connect, { method: "POST", headers: base, body: "{}" })).status).toBe(202)
    expect(received).toHaveLength(2)
    expect(received[1]!.url).toBe(connect)
    expect(received[1]!.headers.get("x-smithers-device-person")).toBe("42")
  })

  it("serves delegated sandbox operations and rejects unverified changesets and person-only merge", async () => {
    const { fetchImpl } = makeTestApp()

    // Unauthenticated session
    const anonClient = makeFetchHubClient({ baseUrl: "http://smithers.sh", fetchImpl })
    const anonSession = await Effect.runPromise(anonClient.session())
    expect(anonSession.authenticated).toBe(false)

    // Authenticated maintainer client (same protocol used by browser, CLI, and bare-metal clients)
    const token = await Effect.runPromise(
      signUserToken({ id: "gh:1", login: "will", avatarUrl: "", role: "maintainer" }, auth.sessionSecret),
    )
    const client = makeFetchHubClient({ baseUrl: "http://smithers.sh", token, fetchImpl })

    const session = await Effect.runPromise(client.session())
    expect(session.authenticated).toBe(true)
    expect(session.user?.login).toBe("will")

    // Empty sandbox at smithers.sh/
    const empty = await Effect.runPromise(client.openSandbox({ kind: "empty" }))
    expect(empty.sandbox.kind).toBe("empty")

    // Repo sandbox at smithers.sh/smithersai/smithers
    const repoMain = await Effect.runPromise(
      client.openSandbox({ kind: "repo", org: "smithersai", repo: "smithers" }),
    )
    expect(repoMain.sandbox.isMain).toBe(true)

    // A delegated caller can record a fork commit. Capturing its files requires storage.
    const forked = await Effect.runPromise(
      client.forkSandbox({ sourceSandboxId: repoMain.sandbox.id, branch: "will/minimal" }),
    )
    await Effect.runPromise(
      client.recordCommit(forked.sandbox.id, {
        sha: "11223344",
        message: "feat: minimal terminal",
        author: "will",
        branch: "will/minimal",
      }),
    )
    await expect(Effect.runPromise(client.createChangeset({
      sandboxId: forked.sandbox.id, title: "Minimal terminal",
    }))).rejects.toMatchObject({ status: 409 })
    await expect(Effect.runPromise(client.mergeChangeset("fixture-change"))).rejects.toMatchObject({ status: 403 })

    // Mint MCP / CLI token
    const minted = await Effect.runPromise(client.mintToken())
    expect(minted.mcpUrl).toBe("http://smithers.sh/api/mcp")
    expect(minted.cliAttachExample).toContain("smithers-sh attach")
  })

  it("rejects Alchemy Effect-wrapped sql.exec immediately and accepts raw synchronous SqlStorage", () => {
    // Regression test for the production signed-in 500 caused by passing state.storage.sql
    // (whose .exec() returns an Effect without .toArray()) instead of state.storage.sql.raw.
    const alchemyWrapper = {
      exec: () => Effect.void,
    }
    expect(() => makeDurableObjectHubStore(alchemyWrapper as never)).toThrow(/state\.storage\.sql\.raw/)

    const rawSql = {
      exec: () => ({ toArray: () => [] }),
    }
    const store = makeDurableObjectHubStore(rawSql)
    expect(typeof store.listSandboxes).toBe("function")
  })

  it("serves /api/health and propagates x-smithers-request-id in site Worker without breaking 101 upgrades", async () => {
    const { fetchImpl } = makeTestApp()
    const res = await handleSiteRequest(new Request("https://smithers.sh/api/health"), {
      ASSETS: { fetch: async () => new Response("Not found", { status: 404 }) },
      SH_API: { fetch: (req) => fetchImpl(req) },
    })
    expect(res.status).toBe(200)
    expect(res.headers.get("x-smithers-request-id")).toBeTruthy()
    expect(await res.json()).toEqual({ ok: true, service: "smithers-sh" })
  })
})

describe("P1-2 OAuth state CSRF, POST logout, and session-purpose / no query token enforcement", () => {
  it("enforces HMAC state nonce cookie binding on standalone GitHub OAuth /auth/github -> /auth/callback", async () => {
    const ghAuth: AuthConfig = {
      sessionSecret: "oauth-csrf-test-secret",
      githubClientId: "gh-client-123",
      githubClientSecret: "gh-secret-456",
      maintainerLogins: new Set(["will"]),
      allowDevLogin: false,
    }
    const { fetchImpl } = makeTestApp(ghAuth)

    const start = await fetchImpl("https://smithers.sh/auth/github?returnTo=%2Fsmithersai%2Fsmithers")
    expect(start.status).toBe(302)
    const redirectLocation = new URL(start.headers.get("location")!)
    expect(redirectLocation.origin).toBe("https://github.com")
    const signedState = redirectLocation.searchParams.get("state")!
    expect(signedState).toBeTruthy()
    expect(signedState).not.toBe("/smithersai/smithers")
    const stateCookie = start.headers.get("set-cookie")!
    expect(stateCookie).toContain("__Host-sh_oauth_state=")
    expect(stateCookie).toContain("HttpOnly")
    expect(stateCookie).toContain("SameSite=Lax")
    expect(stateCookie).toContain("Secure")
    const cookiePair = stateCookie.split(";")[0]!

    // Missing cookie -> 403 and clears state cookie
    const missingCookie = await fetchImpl(`https://smithers.sh/auth/callback?code=abc&state=${encodeURIComponent(signedState)}`)
    expect(missingCookie.status).toBe(403)
    expect(missingCookie.headers.get("set-cookie")).toContain("Max-Age=0")

    // Mismatched cookie nonce -> 403
    const wrongCookie = await fetchImpl(
      `https://smithers.sh/auth/callback?code=abc&state=${encodeURIComponent(signedState)}`,
      { headers: { cookie: "__Host-sh_oauth_state=forgednonce" } },
    )
    expect(wrongCookie.status).toBe(403)

    // Matching signed state + HttpOnly nonce cookie completes OAuth and clears state cookie
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
      if (target === "https://github.com/login/oauth/access_token") {
        return new Response(JSON.stringify({ access_token: "gho_test" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (target === "https://api.github.com/user") {
        return new Response(JSON.stringify({ id: 7, login: "will", avatar_url: "" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      throw new Error(`Unexpected outbound fetch in OAuth test: ${target}`)
    }) as typeof fetch
    try {
      const ok = await fetchImpl(
        `https://smithers.sh/auth/callback?code=gh_code_1&state=${encodeURIComponent(signedState)}`,
        { headers: { cookie: cookiePair } },
      )
      expect(ok.status).toBe(302)
      expect(ok.headers.get("location")).toBe("/smithersai/smithers")
      const setCookies = ok.headers.getSetCookie()
      expect(setCookies.some((c) => c.startsWith("smithers_sh_session="))).toBe(true)
      expect(setCookies.some((c) => c.startsWith("__Host-sh_oauth_state=;") && c.includes("Max-Age=0"))).toBe(true)
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("restricts /auth/logout to same-origin POST requests", async () => {
    const { fetchImpl } = makeTestApp()
    const getLogout = await fetchImpl("https://smithers.sh/auth/logout")
    expect(getLogout.status).toBe(405)
    expect(getLogout.headers.get("allow")).toBe("POST")
    expect(getLogout.headers.get("set-cookie")).toBeNull()

    const crossOrigin = await fetchImpl("https://smithers.sh/auth/logout", {
      method: "POST",
      headers: { origin: "https://attacker.example", "sec-fetch-site": "cross-site" },
    })
    expect(crossOrigin.status).toBe(403)
    expect(crossOrigin.headers.get("set-cookie")).toBeNull()

    const sameOrigin = await fetchImpl("https://smithers.sh/auth/logout", {
      method: "POST",
      headers: { origin: "https://smithers.sh", "sec-fetch-site": "same-origin" },
    })
    expect(sameOrigin.status).toBe(302)
    expect(sameOrigin.headers.get("set-cookie")).toContain("smithers_sh_session=;")
    expect(sameOrigin.headers.get("set-cookie")).toContain("Max-Age=0")
  })

  it("rejects ?token= query authentication, delegated cookies, and delegated tokens on minting endpoints", async () => {
    const { fetchImpl } = makeTestApp()
    const user = { id: "gh:1", login: "will", avatarUrl: "", role: "maintainer" as const }
    const sessionToken = await Effect.runPromise(signUserToken(user, auth.sessionSecret, 3600, "session"))
    const delegatedToken = await Effect.runPromise(signUserToken(user, auth.sessionSecret, 3600, "delegated"))

    // 1. ?token= query parameter authentication is rejected
    const querySess = await fetchImpl(`https://smithers.sh/api/session?token=${encodeURIComponent(sessionToken)}`)
    expect(querySess.status).toBe(200)
    expect(await querySess.json()).toMatchObject({ authenticated: false, user: null })
    expect((await fetchImpl(`https://smithers.sh/api/sandboxes?token=${encodeURIComponent(sessionToken)}`)).status).toBe(401)

    // 2. Delegated token placed inside session cookie is rejected (requiredPurpose: "session")
    const delegatedCookieSess = await fetchImpl("https://smithers.sh/api/session", {
      headers: { cookie: `smithers_sh_session=${delegatedToken}` },
    })
    expect(await delegatedCookieSess.json()).toMatchObject({ authenticated: false, user: null })
    expect((await fetchImpl("https://smithers.sh/api/sandboxes", {
      headers: { cookie: `smithers_sh_session=${delegatedToken}` },
    })).status).toBe(401)

    // 3. Delegated bearer token cannot mint new tokens on /api/tokens or /api/hub/token, while still allowed on /api/mcp
    expect((await fetchImpl("https://smithers.sh/api/tokens", {
      method: "POST",
      headers: { authorization: `Bearer ${delegatedToken}` },
    })).status).toBe(403)
    expect((await fetchImpl("https://smithers.sh/api/hub/token", {
      method: "POST",
      headers: { authorization: `Bearer ${delegatedToken}`, "content-type": "application/json" },
      body: "{}",
    })).status).toBe(403)
    expect((await fetchImpl("https://smithers.sh/api/mcp", {
      method: "POST",
      headers: { authorization: `Bearer ${delegatedToken}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    })).status).toBe(200)

    // 4. Cross-site cookie requests to minting endpoints are rejected; same-origin cookie succeeds
    expect((await fetchImpl("https://smithers.sh/api/tokens", {
      method: "POST",
      headers: { cookie: `smithers_sh_session=${sessionToken}`, origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    })).status).toBe(403)
    expect((await fetchImpl("https://smithers.sh/api/tokens", {
      method: "POST",
      headers: { cookie: `smithers_sh_session=${sessionToken}`, origin: "https://smithers.sh", "sec-fetch-site": "same-origin" },
    })).status).toBe(200)
  })
})
