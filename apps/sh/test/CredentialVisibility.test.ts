import { Router } from "@effect/ui"
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { TestHost } from "@effect/ui/testing"
import { Effect, Layer, Redacted } from "effect"
import { describe, expect, it } from "vitest"
import { HubClient, makeFetchHubClient } from "../src/client/HubClient.ts"
import { Clipboard, ClipboardError, PairingCredential } from "../src/client/PairingCredential.ts"
import { App, AppCommandsLayer } from "../src/ui/App.ts"
import { AppRoute } from "../src/ui/routes.ts"
import { type AuthConfig, signUserToken } from "../worker/Auth.ts"
import type { SandboxTerminalBridge } from "../worker/CodeModeMcp.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { handleCitcHubHttp, mintCitcToken } from "../worker/CitcBridge.ts"
import { HubLive, MetadataStoreMemory, ObjectStoreMemory } from "../worker/citc/index.ts"
import { REDACTED_CREDENTIAL, redactCredentials } from "../worker/Redaction.ts"
import { handleRequest, safeReturnPath } from "../worker/Router.ts"

const auth: AuthConfig = {
  sessionSecret: "synthetic-test-secret-not-a-real-credential",
  maintainerLogins: new Set(),
  allowDevLogin: true,
}
const syntheticUser = {
  id: "synthetic:1",
  login: "synthetic-test-user",
  avatarUrl: "",
  role: "user",
} as const

const makeSyntheticHub = () => {
  const hub = new HubCore({ store: makeMemoryHubStore() })
  const terminal: SandboxTerminalBridge = {
    exec: () => Effect.succeed({ exitCode: 0, output: "", durationMs: 1 }),
    screen: () => Effect.succeed(""),
    send: () => Effect.void,
  }
  const minted: Array<string> = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
    const req = new Request(url, init)
    const res = await Effect.runPromise(
      handleRequest(req, {
        hub,
        auth,
        terminal,
        ws: { upgrade: () => Effect.succeed(new Response("ok", { status: 200 })) },
      }),
    )
    if (new URL(url).pathname === "/api/tokens") {
      const body = (await res.clone().json()) as { readonly token: string }
      minted.push(body.token)
    }
    return res
  }
  return { hub, terminal, fetchImpl, minted }
}

const visibleStrings = (node: TestHost.TestNode): ReadonlyArray<string> => {
  if (node._tag === "Text") return [node.text]
  const attrs = "attributes" in node && node.attributes ? Object.values(node.attributes) : []
  const props =
    "properties" in node && node.properties
      ? Object.values(node.properties).filter((v): v is string => typeof v === "string")
      : []
  const children = "children" in node && node.children ? node.children.flatMap(visibleStrings) : []
  return [...attrs, ...props, ...children]
}

const expectCredentialHidden = (
  root: { readonly container: TestHost.TestNode; readonly model: () => unknown; readonly log: () => ReadonlyArray<any> },
  credential: string,
) => {
  const shaped = /sh1\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|eyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/
  const everything = [
    ...visibleStrings(root.container),
    JSON.stringify(root.model()),
    TestHost.formatLog(root.log()),
  ]
  for (const s of everything) {
    expect(s.includes(credential), "credential text leaked into DOM/model/log").toBe(false)
    expect(shaped.test(s), "credential-shaped string leaked into DOM/model/log").toBe(false)
  }
}

const makeClipboard = (opts?: { refuse?: boolean }) => {
  const copied: Array<string> = []
  const layer = Layer.succeed(Clipboard, {
    writeText: (text) =>
      opts?.refuse
        ? Effect.fail(new ClipboardError({ message: "Copy failed. Allow clipboard access and retry." }))
        : Effect.sync(() => {
            copied.push(Redacted.value(text))
          }),
  })
  return { copied, layer }
}

const openApp = (
  synthetic: ReturnType<typeof makeSyntheticHub>,
  clipboard: ReturnType<typeof makeClipboard>,
) =>
  Effect.gen(function* () {
    const token = yield* signUserToken(syntheticUser, auth.sessionSecret)
    const client = makeFetchHubClient({
      baseUrl: "http://smithers.test",
      token,
      fetchImpl: synthetic.fetchImpl,
    })
    const layers = AppCommandsLayer.pipe(
      Layer.provideMerge(Layer.succeed(HubClient, client)),
      Layer.provideMerge(clipboard.layer),
      Layer.provideMerge(Router.memory({ routes: AppRoute, url: "/app" })),
      Layer.provideMerge(TestHost.layer()),
    )
    return { layers }
  })

describe("credential visibility, redaction, and request hardening", () => {
  it("never renders the MCP / CLI bearer credential in DOM, model, or logs while Copy token/command copy it", async () => {
    const synthetic = makeSyntheticHub()
    const clipboard = makeClipboard()
    const { layers } = await Effect.runPromise(openApp(synthetic, clipboard))

    await Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, Router.props(AppRoute))
      yield* play.click(HtmlLocator.role("button", { name: "MCP / CLI" }))
      yield* play.expect(HtmlLocator.role("button", { name: "Copy token" })).toExist()

      expect(synthetic.minted).toHaveLength(1)
      const credential = synthetic.minted[0]!
      expectCredentialHidden(play.root, credential)
      expect(play.root.text()).toContain("MCP: http://smithers.test/api/mcp")
      expect(play.root.text()).toContain("CLI: smithers-sh attach --url http://smithers.test")

      yield* play.click(HtmlLocator.role("button", { name: "Copy token" }))
      expect(clipboard.copied[0]).toBe(credential)
      yield* play.expect(HtmlLocator.role("button", { name: "Copied token" })).toExist()

      yield* play.click(HtmlLocator.role("button", { name: "Copy command" }))
      expect(clipboard.copied[1]).toBe(
        `SMITHERS_TOKEN=${credential} smithers-sh attach --url http://smithers.test`,
      )
      yield* play.expect(HtmlLocator.role("button", { name: "Copied command" })).toExist()
      yield* play.expect(HtmlLocator.role("button", { name: "Copy token" })).toExist()

      expect(synthetic.minted).toHaveLength(1)
      expectCredentialHidden(play.root, credential)

      const paired = yield* makeFetchHubClient({
        baseUrl: "http://smithers.test",
        token: clipboard.copied[0]!,
        fetchImpl: synthetic.fetchImpl,
      }).session()
      expect(paired.authenticated).toBe(true)
      expect(paired.user?.login).toBe(syntheticUser.login)
    }).pipe(Effect.scoped, Effect.provide(layers), Effect.runPromise)
  })

  it("reports clipboard refusal without revealing the credential", async () => {
    const synthetic = makeSyntheticHub()
    const clipboard = makeClipboard({ refuse: true })
    const { layers } = await Effect.runPromise(openApp(synthetic, clipboard))

    await Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, Router.props(AppRoute))
      yield* play.click(HtmlLocator.role("button", { name: "MCP / CLI" }))
      yield* play.click(HtmlLocator.role("button", { name: "Copy token" }))

      expect(play.root.text()).toContain("Copy failed. Allow clipboard access and retry.")
      yield* play.expect(HtmlLocator.role("button", { name: "Copied token" })).toBeAbsent()
      expectCredentialHidden(play.root, synthetic.minted[0]!)
    }).pipe(Effect.scoped, Effect.provide(layers), Effect.runPromise)
  })

  it("never reuses a held pairing credential after switching userId", async () => {
    let calls = 0
    const clipboard = makeClipboard()
    const fakeHub = Layer.succeed(HubClient, {
      mintToken: () =>
        Effect.sync(() => {
          calls += 1
          return {
            token: `eyJuser${calls}PayloadPlaceholder123456.sigPlaceholder123456`,
            mcpUrl: "http://smithers.test/api/mcp",
            cliAttachExample: "SMITHERS_TOKEN=<token> smithers-sh attach --url http://smithers.test",
          }
        }),
    } as unknown as typeof HubClient.Service)

    await Effect.gen(function* () {
      const pairing = yield* PairingCredential
      yield* pairing.mint("user-a")
      yield* pairing.copy("user-a", "token")
      expect(calls).toBe(1)
      expect(clipboard.copied[0]).toContain("user1")

      // Switching user must mint fresh instead of returning user-a's cached credential.
      yield* pairing.copy("user-b", "token")
      expect(calls).toBe(2)
      expect(clipboard.copied[1]).toContain("user2")
      expect(clipboard.copied[1]).not.toBe(clipboard.copied[0])
    }).pipe(
      Effect.provide(PairingCredential.layer.pipe(Layer.provide(Layer.merge(fakeHub, clipboard.layer)))),
      Effect.runPromise,
    )
  })

  it("shows no credential and mints none while signed out", async () => {
    const synthetic = makeSyntheticHub()
    const clipboard = makeClipboard()
    const anonymous = makeFetchHubClient({
      baseUrl: "http://smithers.test",
      fetchImpl: synthetic.fetchImpl,
    })
    const layers = AppCommandsLayer.pipe(
      Layer.provideMerge(Layer.succeed(HubClient, anonymous)),
      Layer.provideMerge(clipboard.layer),
      Layer.provideMerge(Router.memory({ routes: AppRoute, url: "/app" })),
      Layer.provideMerge(TestHost.layer()),
    )

    await Effect.gen(function* () {
      const play = yield* HtmlPlay.make(App, Router.props(AppRoute))
      expect(play.root.text()).toContain("Sign in with GitHub to open a terminal sandbox.")
      yield* play.expect(HtmlLocator.role("button", { name: "MCP / CLI" })).toBeAbsent()
      expectCredentialHidden(play.root, "unused")
      expect(synthetic.minted).toEqual([])
      expect(clipboard.copied).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(layers), Effect.runPromise)
  })

  it("keeps bearer tokens out of /api/tokens and /api/hub/token example commands and redacts terminal output", async () => {
    const synthetic = makeSyntheticHub()
    const sessionToken = await Effect.runPromise(signUserToken(syntheticUser, auth.sessionSecret))
    const headers = { authorization: `Bearer ${sessionToken}`, "content-type": "application/json" }

    const tokenRes = await synthetic.fetchImpl("http://smithers.test/api/tokens", { method: "POST", headers })
    expect(tokenRes.status).toBe(200)
    const tokenBody = (await tokenRes.json()) as { token: string; cliAttachExample: string }
    expect(tokenBody.cliAttachExample).toContain("smithers-sh attach --url http://smithers.test")
    expect(tokenBody.cliAttachExample).not.toContain(tokenBody.token)

    const hubRes = await synthetic.fetchImpl("http://smithers.test/api/hub/token", {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    })
    expect(hubRes.status).toBe(200)
    const hubBody = (await hubRes.json()) as { token: string; mountExample: string }
    expect(hubBody.mountExample).not.toContain(hubBody.token)

    const hubToken = mintCitcToken(auth.sessionSecret, "alice")
    const output = `SFS_HUB_TOKEN=${hubToken}\nSESSION=${tokenBody.token}\nPLAIN=hello\n`
    const redacted = redactCredentials(output)
    expect(redacted).not.toContain(hubToken)
    expect(redacted).not.toContain(tokenBody.token)
    expect(redacted).toContain(`SFS_HUB_TOKEN=${REDACTED_CREDENTIAL}`)
    expect(redacted).toContain(`SESSION=${REDACTED_CREDENTIAL}`)
    expect(redacted).toContain("PLAIN=hello")
  })

  it("blocks protocol-relative open redirects and handles malformed URL encoding without 500s", async () => {
    expect(safeReturnPath("/smithersai/smithers")).toBe("/smithersai/smithers")
    expect(safeReturnPath("//evil.com/phish")).toBe("/app")
    expect(safeReturnPath("/\\evil.com/phish")).toBe("/app")
    expect(safeReturnPath("https://evil.com")).toBe("/app")
    expect(safeReturnPath("/app\r\nSet-Cookie: bad=1")).toBe("/app")

    const synthetic = makeSyntheticHub()
    const loginRes = await synthetic.fetchImpl(
      "http://smithers.test/auth/github?login=alice&returnTo=//evil.com/steal",
    )
    expect(loginRes.status).toBe(302)
    expect(loginRes.headers.get("location")).toBe("/app")

    // Malformed cookie percent-encoding must not crash with 500
    const sessionRes = await synthetic.fetchImpl("http://smithers.test/api/session", {
      headers: { cookie: "smithers_sh_session=%zz" },
    })
    expect(sessionRes.status).toBe(200)
    expect(await sessionRes.json()).toMatchObject({ authenticated: false })

    const token = await Effect.runPromise(signUserToken(syntheticUser, auth.sessionSecret))
    const authHeaders = { authorization: `Bearer ${token}` }

    // Malformed route segment encoding returns 400, not 500
    expect((await synthetic.fetchImpl("http://smithers.test/api/sandboxes/%zz", { headers: authHeaders })).status).toBe(400)
    expect((await synthetic.fetchImpl("http://smithers.test/api/repos/%zz/repo/changesets", { headers: authHeaders })).status).toBe(400)
    expect((await synthetic.fetchImpl("http://smithers.test/api/changesets/%zz/merge", { method: "POST", headers: authHeaders })).status).toBe(400)

    // CitC Hub malformed path encoding returns 400, not 500
    const citcLayer = HubLive.pipe(Layer.provide(Layer.mergeAll(MetadataStoreMemory, ObjectStoreMemory())))
    const citcRes = await Effect.runPromise(
      handleCitcHubHttp(new Request("http://smithers.test/api/hub/v1/%zz"), {
        sessionSecret: auth.sessionSecret,
        storageBackend: "memory",
      }).pipe(Effect.provide(citcLayer)),
    )
    expect(citcRes.status).toBe(400)
  })
})
