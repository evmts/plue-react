import { Effect } from "effect"
import { describe, expect, it, vi } from "vitest"
import { WAITLIST_JOIN_ROUTE } from "@smthrs/mvp/contracts/waitlist"
import { type AuthConfig, type AuthUpstreamFetcher, signUserToken } from "../worker/Auth.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { handleRequest, type RouterDeps } from "../worker/Router.ts"
import { forwardWaitlistJoin, isWaitlistJoin } from "../worker/WaitlistProxy.ts"
import { handleSiteRequest } from "../worker/index.ts"

const auth: AuthConfig = {
  sessionSecret: "waitlist-regression-test",
  maintainerLogins: new Set(),
  allowDevLogin: false,
}

const deps = (chatApi?: AuthUpstreamFetcher): RouterDeps => ({
  auth: { ...auth, ...(chatApi ? { chatApi } : {}) },
  hub: new HubCore({ store: makeMemoryHubStore() }),
  terminal: {
    exec: () => Effect.die("Waitlist must not execute code"),
    screen: () => Effect.die("Waitlist must not open a terminal"),
    send: () => Effect.die("Waitlist must not send terminal input"),
  },
  ws: { upgrade: () => Effect.die("Waitlist must not open a socket") },
})

const joinRequest = (headers?: Record<string, string>) => new Request(`https://smithers.sh${WAITLIST_JOIN_ROUTE}`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-smithers-request-id": "0abf94f9-e111-4dcd-9d35-d44cd368bfaf", ...headers },
  body: JSON.stringify({ repoUrl: "https://github.com/acme/widget", workflowNote: "ci" }),
})

describe("hosted repository waitlist forwarding", () => {
  it.each(["signed-out", "signed-in"] as const)("forwards %s requests before the terminal sign-in gate and preserves upstream refusal", async (access) => {
    const token = await Effect.runPromise(signUserToken(
      { id: "42", login: "alice", avatarUrl: "", role: "user" }, auth.sessionSecret,
    ))
    const cookie = access === "signed-in" ? `smithers_sh_session=${token}` : undefined
    const received: Request[] = []
    // A faulty upstream exercises forwarding without inventing a successful storage receipt.
    const app = deps({ fetch: async (input) => {
      const request = input instanceof Request ? input : new Request(input)
      received.push(request)
      return new Response('{"error":"rate_limit"}', {
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "60", "cache-control": "no-store" },
      })
    } })
    const request = joinRequest(cookie ? { cookie } : undefined)
    const response = await handleSiteRequest(request, {
      ASSETS: { fetch: async () => { throw new Error("Waitlist must not serve static assets") } },
      SH_API: { fetch: (req) => Effect.runPromise(handleRequest(req, app)) },
    })
    expect(response.status).toBe(429)
    expect(await response.json()).toEqual({ error: "rate_limit" })
    expect(response.headers.get("retry-after")).toBe("60")
    expect(response.headers.get("x-smithers-request-id")).toBe("0abf94f9-e111-4dcd-9d35-d44cd368bfaf")
    expect(received).toHaveLength(1)
    expect(received[0]!.url).toBe(`https://smithers.sh${WAITLIST_JOIN_ROUTE}`)
    expect(received[0]!.method).toBe("POST")
    expect(received[0]!.headers.get("cookie")).toBe(cookie ?? null)
    expect(received[0]!.headers.get("x-smithers-request-id")).toBe("0abf94f9-e111-4dcd-9d35-d44cd368bfaf")
    expect(await received[0]!.json()).toEqual({ repoUrl: "https://github.com/acme/widget", workflowNote: "ci" })
    expect(await Effect.runPromise(app.hub.listSandboxes({ id: "42", login: "alice", avatarUrl: "", role: "user" }, {}))).toEqual([])
  })

  it("keeps the hosted waitlist off the sandbox service binding", async () => {
    const fetch = vi.fn(async () => new Response(null, { status: 200 }))
    const response = await Effect.runPromise(forwardWaitlistJoin(joinRequest(), { fetch }, "sandbox"))
    expect(response.status).toBe(403)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(fetch).not.toHaveBeenCalled()
  })

  it.each([false, true])("returns honest unavailable when the binding is absent (signed in: %s)", async (signedIn) => {
    const token = await Effect.runPromise(signUserToken(
      { id: "42", login: "alice", avatarUrl: "", role: "user" }, auth.sessionSecret,
    ))
    const response = await Effect.runPromise(handleRequest(joinRequest(signedIn ? { authorization: `Bearer ${token}` } : undefined), deps()))
    expect(response.status).toBe(503)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.json()).toEqual({ error: "waitlist_unavailable", message: "Repository waitlist is unavailable.", requestId: "0abf94f9-e111-4dcd-9d35-d44cd368bfaf" })
  })

  it("returns unavailable without leaking upstream exception content", async () => {
    const response = await Effect.runPromise(handleRequest(joinRequest(), deps({ fetch: async () => {
      throw new Error("secret customer payload")
    } })))
    expect(response.status).toBe(503)
    expect(await response.text()).not.toContain("secret customer payload")
  })

  it.each(["customer payload secret", "x".repeat(500), "", "https://example.com/customer"])("replaces invalid correlation IDs before forwarding or diagnostics: %s", async (requestId) => {
    let forwardedId: string | null = null
    const app = deps({ fetch: async (input) => {
      const request = input instanceof Request ? input : new Request(input)
      forwardedId = request.headers.get("x-smithers-request-id")
      return new Response(null, { status: 503 })
    } })
    let siteId: string | null = null
    const response = await handleSiteRequest(joinRequest({ "x-smithers-request-id": requestId }), {
      ASSETS: { fetch: async () => { throw new Error("Unexpected asset request") } },
      SH_API: { fetch: (request) => {
        siteId = request.headers.get("x-smithers-request-id")
        return Effect.runPromise(handleRequest(request, app))
      } },
    })
    expect(forwardedId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    expect(siteId).toBe(forwardedId)
    expect(response.headers.get("x-smithers-request-id")).toBe(forwardedId)
  })

  it.each([401, 403, 413, 503])("preserves upstream status %s and body without converting refusals into submissions", async (status) => {
    const response = await Effect.runPromise(handleRequest(joinRequest({ authorization: "Bearer refused" }), deps({ fetch: async () =>
      new Response('{"error":"upstream_refusal"}', { status, headers: { "content-type": "application/json" } }),
    })))
    expect(response.status).toBe(status)
    expect(await response.json()).toEqual({ error: "upstream_refusal" })
  })

  it.each(["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"])("forwards %s to the hosted service and retains its 405/Allow response before terminal authentication", async (method) => {
    for (const signedIn of [false, true]) {
      const token = await Effect.runPromise(signUserToken(
        { id: "42", login: "alice", avatarUrl: "", role: "user" }, auth.sessionSecret,
      ))
      const request = new Request(`https://smithers.sh${WAITLIST_JOIN_ROUTE}`, {
        method,
        ...(signedIn ? { headers: { authorization: `Bearer ${token}` } } : {}),
      })
      const received: Request[] = []
      const app = deps({ fetch: async (input) => {
        received.push(input instanceof Request ? input : new Request(input))
        return new Response(null, { status: 405, headers: { allow: "POST", "cache-control": "no-store" } })
      } })
      const response = await handleSiteRequest(request, {
        ASSETS: { fetch: async () => { throw new Error("Unexpected asset request") } },
        SH_API: { fetch: (req) => Effect.runPromise(handleRequest(req, app)) },
      })
      expect(response.status).toBe(405)
      expect(response.headers.get("allow")).toBe("POST")
      expect(response.headers.get("cache-control")).toBe("no-store")
      expect(await response.text()).toBe("")
      expect(received).toHaveLength(1)
      expect(received[0]!.method).toBe(method)
      expect(received[0]!.headers.get("authorization")).toBe(signedIn ? `Bearer ${token}` : null)
    }
  })

  it.each(["GET", "HEAD", "PUT", "PATCH", "DELETE", "OPTIONS"])("returns unavailable consistently for %s when no hosted service is configured", async (method) => {
    const response = await Effect.runPromise(handleRequest(new Request(`https://smithers.sh${WAITLIST_JOIN_ROUTE}`, { method }), deps()))
    expect(response.status).toBe(503)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.json()).toMatchObject({ error: "waitlist_unavailable" })
  })

  it.each(["error", "string", "object"] as const)("redacts thrown %s values from outer site transport failure diagnostics", async (kind) => {
    const secret = "sensitive customer request and credentials"
    const error = new Error(secret)
    error.name = secret
    const failure = kind === "error" ? error : kind === "string" ? secret : { payload: secret }
    const errors: unknown[][] = []
    const diagnostic = vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args) })
    try {
      const response = await handleSiteRequest(joinRequest(), {
        ASSETS: { fetch: async () => { throw new Error("Unexpected asset request") } },
        SH_API: { fetch: async () => { throw failure } },
      })
      expect(response.status).toBe(502)
      expect(response.headers.get("cache-control")).toBe("no-store")
      expect(await response.json()).toEqual({
        error: "upstream_error", stage: "site.sh_api", requestId: "0abf94f9-e111-4dcd-9d35-d44cd368bfaf", message: "Upstream API request failed.",
      })
      expect(errors).toHaveLength(1)
      const record = JSON.parse(String(errors[0]![0]))
      expect(record).toMatchObject({
        event: "site.api_exception", requestId: "0abf94f9-e111-4dcd-9d35-d44cd368bfaf", method: "POST", path: WAITLIST_JOIN_ROUTE, outcome: "transport_failed",
      })
      expect(record).not.toHaveProperty("errorName")
      expect(record).not.toHaveProperty("errorMessage")
      expect(JSON.stringify(errors)).not.toContain(secret)
    } finally {
      diagnostic.mockRestore()
    }
  })

  it("matches only the existing waitlist path for every verb", () => {
    expect(isWaitlistJoin(joinRequest())).toBe(true)
    expect(isWaitlistJoin(new Request(`https://smithers.sh${WAITLIST_JOIN_ROUTE}`))).toBe(true)
    expect(isWaitlistJoin(new Request(`https://smithers.sh${WAITLIST_JOIN_ROUTE}/extra`, { method: "POST" }))).toBe(false)
  })
})
