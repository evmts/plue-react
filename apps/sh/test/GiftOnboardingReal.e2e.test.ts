/**
 * Real-backend browser onboarding & Team CI gift E2E (no `page.route` API/page mocks):
 * 1. Serves the built `apps/sh/dist` static bundle & SPA through `handleSiteRequest`
 *    backed by real `Router.handleRequest`, `HubCore`, `cloudGifts`, `cloudSessions`,
 *    `agentCi`, cookie auth (`/api/auth/sign-in` + `/api/auth/session`), and `WebSocketServer`.
 * 2. Drives Chromium through `/` -> `/pricing` calculator -> `/cloud` -> `/cloud?gift=1` ->
 *    real 302 GitHub sign-in flow -> wrong/valid gift code -> `Start 15 min · Sponsored` ->
 *    real forked `/example/sdk/cloud-*` SPA page -> real `agentCi` local check ->
 *    time-gated clock non-expiry -> `hosted_github` confirmation -> explicit `Stop session` ->
 *    30-day expiry at 390px mobile with zero wallet charges.
 */
import { chromium, expect as see } from "@playwright/test"
import { Effect } from "effect"
import { execFileSync } from "node:child_process"
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, readFileSync, statSync } from "node:fs"
import http from "node:http"
import { extname, join, resolve, sep } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { afterAll, describe, expect, it } from "vitest"
import { WebSocketServer } from "ws"
import { giftActivatePath, giftForkPath, redeemGiftPath, type CloudGift } from "../src/protocol/CloudGift.ts"
import type { Sandbox, User } from "../src/protocol/Schemas.ts"
import { authenticateRequest, type AuthConfig } from "../worker/Auth.ts"
import { agentCi } from "../worker/cloud/AgentCi.ts"
import { digest } from "../worker/cloud/Cache.ts"
import { cloudSessions, paidBox } from "../worker/cloud/Cloud.ts"
import { cloudGifts } from "../worker/cloud/Gifts.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { handleSiteRequest, type SiteFetcher } from "../worker/index.ts"
import { handleRequest } from "../worker/Router.ts"

const shRoot = resolve(import.meta.dirname, "..")
const distDir = join(shRoot, "dist")

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8"
}

const makeDiskAssetsFetcher = (rootDir: string): SiteFetcher => {
  const root = resolve(rootDir)
  return {
    fetch: async (request: Request) => {
      const url = new URL(request.url)
      let decoded: string
      try {
        decoded = decodeURIComponent(url.pathname)
      } catch {
        return new Response("Bad request", { status: 400 })
      }
      const rel = /^\/pricing\/?$/.test(decoded) ? "pricing.html" : decoded.replace(/^\/+/, "") || "index.html"
      const target = resolve(root, rel)
      if ((target !== root && !target.startsWith(root + sep)) || !existsSync(target) || statSync(target).isDirectory()) {
        return new Response("Not found", { status: 404 })
      }
      const bytes = readFileSync(target)
      const ct = MIME_BY_EXT[extname(target).toLowerCase()] ?? "application/octet-stream"
      return new Response(bytes, { status: 200, headers: { "content-type": ct } })
    }
  }
}

const readCookieValue = (header: string | null, name: string): string | undefined => {
  if (!header) return undefined
  for (const part of header.split(";")) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim())
  }
  return undefined
}

const readBody = (req: http.IncomingMessage): Promise<Buffer> =>
  new Promise((resolveBody, rejectBody) => {
    const chunks: Array<Buffer> = []
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)))
    req.on("end", () => resolveBody(Buffer.concat(chunks)))
    req.on("error", rejectBody)
  })

describe("smithers.sh real-backend Gift + Pricing + Cloud onboarding E2E", () => {
  let cleanup: (() => Promise<void>) | undefined

  afterAll(async () => {
    if (cleanup) await cleanup()
  })

  it("walks / -> /pricing -> /cloud?gift=1 -> cookie sign-in -> gift redeem -> real fork -> CI -> stop -> expiry without page.route mocks", async () => {
    if (!existsSync(join(distDir, "index.html")) || !existsSync(join(distDir, "pricing.html"))) {
      execFileSync("pnpm", ["run", "build"], { cwd: shRoot, stdio: "inherit" })
    }

    const db = new DatabaseSync(":memory:")
    const sql = {
      exec(query: string, ...args: Array<unknown>) {
        const rows = db.prepare(query).all(...(args as Array<SQLInputValue>))
        return { toArray: () => rows }
      }
    }
    const transaction = <A>(body: () => A) => {
      db.exec("BEGIN")
      try {
        const out = body()
        db.exec("COMMIT")
        return out
      } catch (err) {
        db.exec("ROLLBACK")
        throw err
      }
    }

    const code = randomBytes(32).toString("base64url")
    let time = Date.UTC(2026, 11, 17, 20)
    const now = () => time
    const admission = { isApproved: () => true, canProvision: () => true }
    const hub = new HubCore({ store: makeMemoryHubStore(), admission, now })
    const alice: User = { id: "gh:alice", personId: "alice", role: "user", login: "alice", avatarUrl: "" }
    await Effect.runPromise(hub.openSandbox(alice, { kind: "repo", org: "example", repo: "sdk" }))
    await Effect.runPromise(hub.openSandbox(alice, { kind: "repo", org: "example", repo: "other" }))

    const offer = {
      team: "Example",
      repo: "example/sdk",
      members: ["alice", "bob"],
      fundingId: "pilot",
      codeHash: digest(code),
      redeemBy: time + 86_400_000,
      forkMicroUsd: 94_200,
      ciMicroUsd: 94_200,
      overheadMicroUsd: 3_000
    }
    const paid = { ...offer, expiresAt: time + 86_400_000, netMicroUsd: 9_999_999, fundingId: "paid" }

    const sessionsByCookie = new Map<string, { readonly personId: string; readonly login: string; readonly role: "user" | "maintainer" }>()
    const walletCalls: Array<string> = []
    const work: Array<Promise<void>> = []
    const leaseSecret = randomUUID() + randomUUID()

    const auth: AuthConfig = {
      allowDevLogin: false,
      sessionSecret: leaseSecret,
      maintainerLogins: new Set(["operator"]),
      chatApi: {
        async fetch(input) {
          const req = input instanceof Request ? input : new Request(String(input))
          const url = new URL(req.url)
          if (url.pathname === "/api/auth/sign-in") {
            const sid = randomUUID()
            sessionsByCookie.set(sid, { personId: "alice", login: "alice", role: "user" })
            const target = url.searchParams.get("return") ?? "/cloud"
            const safe = target.startsWith("/") && !target.startsWith("//") ? target : "/cloud"
            return new Response(null, {
              status: 302,
              headers: {
                location: safe,
                "set-cookie": `sh_e2e_sid=${encodeURIComponent(sid)}; Path=/; HttpOnly; SameSite=Lax`
              }
            })
          }
          if (url.pathname === "/api/auth/session") {
            const sid = readCookieValue(req.headers.get("cookie"), "sh_e2e_sid")
            const session = sid ? sessionsByCookie.get(sid) : undefined
            return Response.json(session ? { signedIn: true, ...session } : { signedIn: false })
          }
          if (url.pathname === "/api/auth/sign-out") {
            const sid = readCookieValue(req.headers.get("cookie"), "sh_e2e_sid")
            if (sid) sessionsByCookie.delete(sid)
            return new Response(null, { status: 204 })
          }
          walletCalls.push(req.url)
          return new Response(null, { status: 402 })
        }
      }
    }

    const gifts = cloudGifts(sql, JSON.stringify(offer), admission, transaction)
    const cloud = cloudSessions({
      hub,
      sql,
      secret: leaseSecret,
      now,
      gifts,
      schedule: async () => {},
      auth,
      prepare: () => Effect.void,
      stop: (sandboxId, operationId) =>
        Effect.succeed({
          sandboxId,
          operationId,
          computeStopped: true as const,
          checkpointKind: "pristine" as const,
          checkpointId: operationId
        })
    })
    const check = agentCi({
      sql,
      transaction,
      now,
      plans: JSON.stringify([paid]),
      active: cloud.active,
      ...(gifts ? { giftFunding: gifts.funding, onGiftCheckPassed: gifts.recordLocalAgentCheck } : {}),
      background: (task) => void work.push(task)
    })

    const assets = makeDiskAssetsFetcher(distDir)
    const terminalBridge = {
      exec: () => Effect.succeed({ exitCode: 0, output: "", durationMs: 0 }),
      screen: () => Effect.succeed(""),
      send: () => Effect.void,
      stop: (sandboxId: string, operationId: string) =>
        Effect.gen(function*() {
          if (paidBox(sandboxId)) yield* cloud.stopped(sandboxId)
          return {
            sandboxId,
            operationId,
            computeStopped: true as const,
            checkpointKind: "pristine" as const,
            checkpointId: operationId
          }
        })
    }

    const apiFetcher: SiteFetcher = {
      fetch: async (req: Request) => {
        const path = new URL(req.url).pathname
        if (
          path.startsWith("/api/billing/") ||
          path === "/api/cloud" ||
          path === redeemGiftPath ||
          path === giftForkPath ||
          path === giftActivatePath
        ) {
          return Effect.runPromise(cloud.route(req))
        }
        return Effect.runPromise(
          handleRequest(req, {
            hub,
            auth,
            terminal: terminalBridge,
            ws: { upgrade: () => Effect.succeed(new Response(null, { status: 426 })) }
          })
        )
      }
    }

    const wss = new WebSocketServer({ noServer: true })
    const server = http.createServer(async (req, res) => {
      const host = req.headers.host ?? "127.0.0.1"
      const url = `http://${host}${req.url ?? "/"}`
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v)
        else if (Array.isArray(v)) headers.set(k, v.join(", "))
      }
      const method = req.method ?? "GET"
      const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req)
      const webReq = new Request(url, {
        method,
        headers,
        ...(body === undefined || body.length === 0 ? {} : { body: new Uint8Array(body) })
      })
      const webRes = await handleSiteRequest(webReq, { ASSETS: assets, SH_API: apiFetcher })
      res.statusCode = webRes.status
      webRes.headers.forEach((value, key) => res.setHeader(key, value))
      const buf = Buffer.from(await webRes.arrayBuffer())
      res.end(buf)
    })

    server.on("upgrade", async (req, socket, head) => {
      const host = req.headers.host ?? "127.0.0.1"
      const url = new URL(req.url ?? "/", `http://${host}`)
      const m = url.pathname.match(/^\/api\/sandboxes\/([^/]+)\/ws$/)
      if (!m) {
        socket.destroy()
        return
      }
      const sandboxId = decodeURIComponent(m[1]!)
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v)
        else if (Array.isArray(v)) headers.set(k, v.join(", "))
      }
      const user = await Effect.runPromise(authenticateRequest(new Request(url.toString(), { headers }), auth))
      if (!user) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n")
        socket.destroy()
        return
      }
      const sb: Sandbox | null = await Effect.runPromise(
        hub.getSandboxForUser(user, sandboxId, false).pipe(Effect.catch(() => Effect.succeed(null)))
      )
      if (!sb) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n")
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(JSON.stringify({ type: "replay", data: "Cloud fork ready\r\n", cols: 80, rows: 24 }))
        ws.send(
          JSON.stringify({
            type: "lease",
            lease: sb.lease,
            youAreDriver: true,
            canDrive: true
          })
        )
      })
    })

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen))
    const addr = server.address()
    if (!addr || typeof addr === "string") throw new Error("missing loopback port")
    const base = `http://127.0.0.1:${addr.port}`

    const browser = await chromium.launch()
    cleanup = async () => {
      await browser.close()
      for (const c of wss.clients) c.terminate()
      wss.close()
      server.closeAllConnections()
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
      db.close()
    }

    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, timezoneId: "America/Los_Angeles" })
    const pageErrors: Array<string> = []
    const apiUrls: Array<string> = []
    page.on("pageerror", (err) => pageErrors.push(err.message))
    page.on("request", (req) => {
      expect(req.url()).not.toContain(code)
      const parsed = new URL(req.url())
      if (parsed.pathname.startsWith("/api/")) apiUrls.push(req.url())
    })

    // 1. Public marketing funnel: / -> /pricing waitlist -> /cloud?gift=1
    await page.goto(base + "/", { waitUntil: "networkidle" })
    await page.getByRole("link", { name: /Pricing|Waitlist/ }).click()
    if (process.env.SH_CLOUD_SALES === "enabled") {
      await see(page.getByRole("heading", { name: "Smithers Cloud pricing" })).toBeVisible()
      await page.getByRole("radio", { name: /60 min/ }).check()
      await see(page.locator("#held")).toHaveText("$0.36")
      await page.getByRole("link", { name: "Check Cloud access" }).click()
    } else {
      await see(page.getByRole("heading", { name: "Smithers Cloud waitlist" })).toBeVisible()
      await see(page.getByRole("link", { name: "Join the waitlist" })).toHaveAttribute("href", "https://ci.smithers.sh/invite")
      await page.getByRole("link", { name: "My account" }).click()
    }
    await see(page.getByRole("link", { name: "Sign in with GitHub" })).toBeVisible()

    // 2. Visit Team CI gift page, sign in via real 302 cookie auth flow.
    await page.goto(base + "/cloud?gift=1")
    await see(page.getByRole("link", { name: "Sign in with GitHub" })).toHaveAttribute(
      "href",
      "/api/auth/sign-in?return=%2Fcloud%3Fgift%3D1"
    )
    await page.getByRole("link", { name: "Sign in with GitHub" }).click()
    await page.waitForURL(`${base}/cloud?gift=1`)

    // 3. Reject wrong gift code, then redeem real code.
    const input = page.getByLabel("One-use gift code")
    await see(input).toHaveAttribute("type", "password")
    await input.fill("wrong-gift-code")
    await input.press("Enter")
    await see(page.getByRole("status")).toContainText("Could not redeem")
    await see(input).toHaveValue("")

    await input.fill(code)
    await input.press("Enter")
    await see(page.getByText("Gift redeemed · Clock pending")).toBeVisible()
    await see(page.getByText(/No card · No automatic renewal/)).toBeVisible()
    await see(page.getByText("Pending", { exact: true })).toHaveCount(2)

    // 4. Launch real sponsored fork and land on the real SPA workspace URL.
    await page.getByRole("button", { name: "Start 15 min · Sponsored" }).click()
    await page.waitForURL(`${base}/example/sdk/cloud-*`)
    const forkBoxId = new URL(page.url()).pathname.split("/").pop()!
    expect(forkBoxId.startsWith("cloud-")).toBe(true)

    // 5. Real agentCi run marks local_agent working; verify Stop session works on active sponsored fork at $0.
    await Effect.runPromise(
      check(forkBoxId, crypto.randomUUID(), alice.id, offer.repo, () => Effect.succeed(1), () =>
        Effect.succeed({
          durationMs: 25,
          exitCode: 0,
          output: JSON.stringify({
            ok: true,
            counts: { ran: 1, failed: 0, hit: 0, skipped: 0 },
            results: [{ label: "//:test", status: "ran", durationMs: 25 }]
          })
        })
      )
    )
    await Promise.all(work)

    await page.goto(base + "/cloud?gift=1")
    await see(page.getByText("Gift redeemed · Clock pending")).toBeVisible()
    await see(page.getByText("1 / 1 used")).toHaveCount(2)
    await see(page.getByText("Working", { exact: true })).toHaveCount(1)
    await see(page.getByText("Pending", { exact: true })).toHaveCount(1)

    await page.getByRole("button", { name: "Stop session" }).click()
    await see(page.getByRole("button", { name: "Stop session" })).toHaveCount(0)
    time += 15_000
    await Effect.runPromise(cloud.sweep())
    expect(walletCalls).toEqual([])

    // 6. Advancing 5 days while hosted_github stays pending leaves 30-day clock pending.
    time += 5 * 86_400_000
    await Effect.runPromise(cloud.sweep())
    await page.reload()
    await see(page.getByText("Gift redeemed · Clock pending")).toBeVisible()

    // 7. Confirm hosted GitHub checks -> starts 30-day clock.
    await page.getByRole("button", { name: "Confirm hosted GitHub checks work" }).click()
    await see(page.getByText("Gift active")).toBeVisible()
    await see(page.getByText(/^Ends /)).toBeVisible()

    // 8. Advance 30 days -> expire gift, verify mobile layout at 390px and zero errors.
    time += 30 * 86_400_000
    await Effect.runPromise(cloud.sweep())
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload()
    await see(page.getByText("Gift expired")).toBeVisible()
    await see(page.getByRole("button", { name: /Start|Add|Confirm|Stop/ })).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    expect(pageErrors).toEqual([])
    expect(apiUrls.every((u) => u.startsWith(base))).toBe(true)
    const giftState = (await (
      await Effect.runPromise(
        cloud.route(
          new Request(`${base}/api/cloud`, {
            headers: {
              cookie: [...sessionsByCookie.keys()].map((k) => `sh_e2e_sid=${encodeURIComponent(k)}`).join("; ")
            }
          })
        )
      )
    ).json()) as { readonly gift?: CloudGift }
    expect(giftState.gift?.state).toBe("expired")
  }, 90_000)
})
