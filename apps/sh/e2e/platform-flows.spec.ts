import { spawn, type ChildProcess } from "node:child_process"
import { resolve } from "node:path"
import {
  expect,
  test,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
} from "@playwright/test"

const isLocalLoopback = (baseURL: string | undefined): boolean => {
  if (!baseURL) return true
  try {
    const { hostname } = new URL(baseURL)
    return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]"
  } catch {
    return false
  }
}

interface IsolatedServer {
  readonly url: string
  readonly close: () => Promise<void>
}

const startIsolatedLocalServer = async (): Promise<IsolatedServer> => {
  const appDir = resolve(import.meta.dirname, "..")
  const serverScript = resolve(appDir, "src/server/LocalServer.ts")
  const distDir = resolve(appDir, "dist")

  const childEnv: NodeJS.ProcessEnv = {
    PORT: "0",
    HOST: "127.0.0.1",
    SMITHERS_SH_DIST: distDir,
    SH_PUBLIC_APPROVED_REPOSITORIES:
      "smithersai/smithers,e2e/platform-mono,e2e/platform-extra,e2e/awaiting-setup",
    SH_REPOSITORY_PROVISIONERS: "will",
    AUTH_DEV_MODE: "true",
    SESSION_SECRET: "e2e-isolated-local-session-secret",
  }
  for (const key of ["PATH", "TMPDIR", "TEMP", "TMP"] as const) {
    const value = process.env[key]
    if (value !== undefined) childEnv[key] = value
  }

  const child: ChildProcess = spawn(
    process.execPath,
    ["--import=vibelang/register", serverScript, "--temporary"],
    {
      cwd: appDir,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    },
  )

  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    let stdout = ""
    let stderr = ""
    const timer = setTimeout(() => {
      child.kill("SIGKILL")
      rejectUrl(new Error(`Timed out starting isolated LocalServer.\nstdout: ${stdout}\nstderr: ${stderr}`))
    }, 30_000)

    let settled = false
    const finish = (err: Error | null, found?: string) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) rejectUrl(err)
      else resolveUrl(found!)
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return
      stdout += chunk.toString("utf8")
      const match = /smithers\.sh local hub listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)
      if (match?.[1]) finish(null, match[1])
    })
    child.stderr?.on("data", (chunk: Buffer) => {
      if (settled) return
      stderr += chunk.toString("utf8")
    })
    child.once("error", (err) => finish(err))
    child.once("exit", (code) => {
      finish(new Error(`Isolated LocalServer exited prematurely (${String(code)}).\nstdout: ${stdout}\nstderr: ${stderr}`))
    })
  })

  // Confirm HTTP readiness on /api/session before tests run.
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const res = await fetch(`${url}/api/session`)
      if (res.status === 200) break
    } catch {
      // Retry until ready.
    }
    await new Promise((r) => setTimeout(r, 100))
  }

  const close = async () => {
    if (child.exitCode !== null || child.killed) return
    const exited = new Promise<void>((resolveExit) => {
      const killTimer = setTimeout(() => {
        try {
          child.kill("SIGKILL")
        } catch {
          // Ignore if already gone.
        }
        resolveExit()
      }, 5_000)
      child.once("exit", () => {
        clearTimeout(killTimer)
        resolveExit()
      })
    })
    child.kill("SIGTERM")
    await exited
  }

  return { url, close }
}

const ensureProvisionedRepo = async (
  request: APIRequestContext,
  org: string,
  name: string,
): Promise<void> => {
  const login = await request.get("/auth/github?login=will&role=maintainer&returnTo=%2F", {
    maxRedirects: 0,
  })
  expect(login.status()).toBe(302)
  const inventory = await request.get("/api/hub/v1/repos")
  expect(inventory.status()).toBe(200)
  const { repos } = (await inventory.json()) as { repos: Array<{ org: string; name: string }> }
  if (repos.some((r) => r.org === org && r.name === name)) return
  const created = await request.post("/api/hub/v1/repos", {
    data: { org, name, visibility: "public" },
  })
  expect(created.status()).toBe(201)
}

const commitFileOnFork = async (
  request: APIRequestContext,
  org: string,
  repo: string,
  forkId: string,
  filePath: string,
  content: string,
  message: string,
): Promise<{ readonly sha256: string; readonly commitId: string }> => {
  const sbRes = await request.get(`/api/hub/v1/sandboxes/${encodeURIComponent(forkId)}`)
  expect(sbRes.status()).toBe(200)
  const sbJson = (await sbRes.json()) as {
    mounts: Array<{ ref: string; baseCommitId: string }>
  }
  const mount = sbJson.mounts[0]!
  const blobRes = await request.put("/api/hub/v1/blobs/auto", {
    headers: { "content-type": "application/octet-stream" },
    data: Buffer.from(content),
  })
  expect(blobRes.status()).toBe(201)
  const { sha256 } = (await blobRes.json()) as { sha256: string }
  const commitRes = await request.post(`/api/hub/v1/repos/${org}/${repo}/commits`, {
    data: {
      targetRef: mount.ref,
      expectedHeadCommitId: mount.baseCommitId,
      message,
      delta: [{ op: "put", path: filePath, sha256, mode: 0o100644 }],
    },
  })
  expect(commitRes.status()).toBe(201)
  const { commitId } = (await commitRes.json()) as { commitId: string }
  return { sha256, commitId }
}

const openLocalContext = async (browser: Browser, baseURL: string): Promise<BrowserContext> => {
  const origin = new URL(baseURL).origin
  const ctx = await browser.newContext({ baseURL, serviceWorkers: "block" })
  await ctx.route("**/*", (route) => {
    const reqUrl = route.request().url()
    if (reqUrl.startsWith("data:") || reqUrl.startsWith("blob:") || reqUrl === "about:blank") {
      return route.continue()
    }
    try {
      if (new URL(reqUrl).origin === origin) return route.continue()
    } catch {
      // Abort malformed URLs.
    }
    return route.abort()
  })
  return ctx
}

let isolatedServer: IsolatedServer | null = null

test.describe("smithers.sh Platform E2E Flows", () => {
  test.beforeAll(async ({ playwright: _playwright }, testInfo) => {
    if (!isLocalLoopback(testInfo.project.use.baseURL)) return
    isolatedServer = await startIsolatedLocalServer()
  })

  test.afterAll(async () => {
    await isolatedServer?.close()
    isolatedServer = null
  })

  test.beforeEach(({ baseURL }) => {
    test.skip(!isLocalLoopback(baseURL), "Local built SPA + isolated LocalServer E2E suite")
  })

  // 1
  test("/agents enforces GitHub sign-in gate, hides workspace for non-GitHub dev sessions, and refuses unauthorized /api/me/agent calls", async ({
    browser,
  }) => {
    const baseURL = isolatedServer!.url
    const ctx = await openLocalContext(browser, baseURL)
    try {
      const page = await ctx.newPage()
      const errors: Array<string> = []
      page.on("pageerror", (e) => errors.push(e.message))

      await page.goto("/agents", { waitUntil: "domcontentloaded" })
      await expect(page.getByRole("heading", { name: "Smithers Agents" })).toBeVisible()
      await expect(page.locator("#status")).toHaveText("Sign in to configure your agent.")
      await expect(page.locator("#login")).toBeVisible()
      await expect(page.locator("#login")).toHaveAttribute("href", "/auth/github?returnTo=%2Fagents")
      await expect(page.locator("#setup")).toBeHidden()
      await expect(page.locator("#workspace")).toBeHidden()

      const unauthAgent = await page.request.post("/api/me/agent", { data: { op: "status" } })
      expect(unauthAgent.status()).toBe(401)

      await page.goto("/auth/github?login=e2e-agents&role=user&returnTo=%2Fagents", {
        waitUntil: "domcontentloaded",
      })
      await expect(page.locator("#status")).toHaveText("Sign in with GitHub to continue.")
      await expect(page.locator("#workspace")).toBeHidden()

      const forbiddenAgent = await page.request.post("/api/me/agent", {
        headers: { origin: new URL(baseURL).origin },
        data: { op: "status" },
      })
      expect(forbiddenAgent.status()).toBe(403)
      expect(await forbiddenAgent.json()).toEqual({ code: "forbidden" })
      expect(errors).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  // 2
  test("/cloud and /cloud?gift=1 render waitlist and gift sign-in gates cleanly without console or page errors", async ({
    browser,
  }) => {
    const baseURL = isolatedServer!.url
    const ctx = await openLocalContext(browser, baseURL)
    try {
      const page = await ctx.newPage()
      const errors: Array<string> = []
      page.on("pageerror", (e) => errors.push(e.message))

      await page.goto("/cloud", { waitUntil: "domcontentloaded" })
      await expect(page.getByRole("heading", { name: "Smithers Cloud" })).toBeVisible()
      await expect(page.getByRole("heading", { name: "Private waitlist" })).toBeVisible()
      await expect(page.getByRole("link", { name: "Join the waitlist" })).toHaveAttribute(
        "href",
        "https://ci.smithers.sh/invite",
      )
      await expect(page.getByRole("status")).toContainText("Already have access? Sign in to manage your sessions.")
      await expect(page.getByRole("link", { name: "Sign in with GitHub" })).toHaveAttribute(
        "href",
        "/api/auth/sign-in?return=%2Fcloud",
      )

      await page.goto("/cloud?gift=1", { waitUntil: "domcontentloaded" })
      await expect(page.getByRole("heading", { name: "Team CI gift" })).toBeVisible()
      await expect(page.getByRole("status")).toContainText("Sign in with your invited GitHub account.")
      await expect(page.getByRole("link", { name: "Sign in with GitHub" })).toHaveAttribute(
        "href",
        "/api/auth/sign-in?return=%2Fcloud%3Fgift%3D1",
      )
      expect(errors).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  // 3
  test("/ci standalone viewer distinguishes unauthenticated sign-in gate (401) from signed-in empty run state (404) with framing headers", async ({
    browser,
  }) => {
    const baseURL = isolatedServer!.url
    const anonCtx = await openLocalContext(browser, baseURL)
    const userCtx = await openLocalContext(browser, baseURL)
    try {
      const docRes = await anonCtx.request.get("/ci")
      expect(docRes.status()).toBe(200)
      expect(docRes.headers()["x-frame-options"]).toBe("DENY")
      expect(docRes.headers()["content-security-policy"]).toBe("frame-ancestors 'none'")
      expect(docRes.headers()["x-smithers-request-id"]).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      )

      const anonPage = await anonCtx.newPage()
      await anonPage.goto("/ci", { waitUntil: "domcontentloaded" })
      await expect(anonPage).toHaveTitle("Smithers CI")
      await expect(anonPage.getByRole("link", { name: "Sign in with GitHub" })).toHaveAttribute(
        "href",
        "/api/auth/sign-in?return=%2Fci",
      )

      const userPage = await userCtx.newPage()
      await userPage.goto("/auth/github?login=e2e-ci-viewer&role=user&returnTo=%2Fci", {
        waitUntil: "domcontentloaded",
      })
      await expect(userPage.getByRole("status")).toContainText("No CI run yet.")
    } finally {
      await anonCtx.close()
      await userCtx.close()
    }
  })

  // 4
  test("/auth/github sanitizes hostile returnTo open-redirects to /app and /auth/callback rejects missing or forged OAuth state", async ({
    playwright,
  }) => {
    const api = await playwright.request.newContext({ baseURL: isolatedServer!.url })
    try {
      for (const hostile of [
        "//evil.example/phish",
        "/\\evil.example/phish",
        "/\t/evil.example",
        "https://evil.example/app",
      ]) {
        const res = await api.get(
          `/auth/github?login=e2e-redir&role=user&returnTo=${encodeURIComponent(hostile)}`,
          { maxRedirects: 0 },
        )
        expect(res.status(), hostile).toBe(302)
        expect(res.headers()["location"], hostile).toBe("/app")
      }

      const safe = await api.get("/auth/github?login=e2e-redir&role=user&returnTo=%2Fpricing", {
        maxRedirects: 0,
      })
      expect(safe.status()).toBe(302)
      expect(safe.headers()["location"]).toBe("/pricing")

      const missingState = await api.get("/auth/callback?code=fake-code", { maxRedirects: 0 })
      expect(missingState.status()).toBe(403)
      expect(await missingState.json()).toMatchObject({ error: "invalid_oauth_state" })
      expect(missingState.headers()["set-cookie"]).toContain("Max-Age=0")

      const forgedState = await api.get("/auth/callback?code=fake-code&state=Zm9yZ2Vk.c2ln", {
        headers: { cookie: "sh_oauth_state=nonce-123" },
        maxRedirects: 0,
      })
      expect(forgedState.status()).toBe(403)
      expect(await forgedState.json()).toMatchObject({ error: "invalid_oauth_state" })
    } finally {
      await api.dispose()
    }
  })

  // 5
  test("repository admission API discloses canAdd only to an authenticated provisioner session", async ({
    browser,
  }) => {
    const baseURL = isolatedServer!.url
    const anonCtx = await browser.newContext({ baseURL })
    const userCtx = await browser.newContext({ baseURL })
    const provCtx = await browser.newContext({ baseURL })
    try {
      const slugPath = "/api/repos/unlisted-org/private-check/admission"
      const anonRes = await anonCtx.request.get(slugPath)
      expect(anonRes.status()).toBe(200)
      expect(await anonRes.json()).toEqual({ approved: false })

      await userCtx.request.get("/auth/github?login=e2e-adm-user&role=user", { maxRedirects: 0 })
      const userRes = await userCtx.request.get(slugPath)
      expect(userRes.status()).toBe(200)
      expect(await userRes.json()).toEqual({ approved: false })

      await provCtx.request.get("/auth/github?login=will&role=maintainer", { maxRedirects: 0 })
      const provRes = await provCtx.request.get(slugPath)
      expect(provRes.status()).toBe(200)
      expect(await provRes.json()).toEqual({ approved: false, canAdd: true })

      const approvedRes = await provCtx.request.get("/api/repos/smithersai/smithers/admission")
      expect(approvedRes.status()).toBe(200)
      expect(await approvedRes.json()).toEqual({ approved: true })
    } finally {
      await anonCtx.close()
      await userCtx.close()
      await provCtx.close()
    }
  })

  // 6
  test("logout requires same-origin POST, rejects GET and cross-origin CSRF, and clears browser session", async ({
    browser,
  }) => {
    const ctx = await openLocalContext(browser, isolatedServer!.url)
    try {
      const page = await ctx.newPage()
      await page.goto("/auth/github?login=e2e-logout&role=user&returnTo=%2Fapp", {
        waitUntil: "domcontentloaded",
      })
      await expect(page.locator(".sh-shell")).toBeVisible()

      const getLogout = await page.request.get("/auth/logout", { maxRedirects: 0 })
      expect(getLogout.status()).toBe(405)
      expect(getLogout.headers()["allow"]).toBe("POST")

      const csrfLogout = await page.request.post("/auth/logout", {
        headers: { origin: "https://evil.example" },
        maxRedirects: 0,
      })
      expect(csrfLogout.status()).toBe(403)
      expect(await csrfLogout.json()).toMatchObject({ error: "csrf_rejected" })

      await Promise.all([
        page.waitForURL((u) => u.pathname === "/"),
        page.getByRole("button", { name: "Sign out" }).click(),
      ])

      await page.goto("/app", { waitUntil: "domcontentloaded" })
      await expect(page.locator(".sh-auth-gate")).toBeVisible()
      await expect(page.getByRole("link", { name: "Sign in (Maintainer)" })).toBeVisible()
    } finally {
      await ctx.close()
    }
  })

  // 7
  test("sidebar collapse preference persists across full page reloads without leaving legacy storage keys", async ({
    browser,
  }) => {
    const ctx = await openLocalContext(browser, isolatedServer!.url)
    try {
      const page = await ctx.newPage()
      await page.goto("/auth/github?login=e2e-prefs&role=user&returnTo=%2Fapp", {
        waitUntil: "domcontentloaded",
      })
      await expect(page.locator(".sh-shell")).toBeVisible()

      const collapse = page.getByRole("button", { name: "Collapse sidebar" })
      await expect(collapse).toHaveAttribute("aria-expanded", "true")
      await collapse.click()

      const expand = page.getByRole("button", { name: "Expand sidebar" })
      await expect(expand).toHaveAttribute("aria-expanded", "false")
      await expect(page.locator(".sh-sidebar.collapsed")).toBeVisible()

      await page.reload({ waitUntil: "domcontentloaded" })
      await expect(page.getByRole("button", { name: "Expand sidebar" })).toBeVisible()
      await expect(page.locator(".sh-sidebar.collapsed")).toBeVisible()

      await page.getByRole("button", { name: "Expand sidebar" }).click()
      await expect(page.getByRole("button", { name: "Collapse sidebar" })).toBeVisible()

      const storageState = await page.evaluate(() => ({
        prefs: localStorage.getItem("smithers.sh.preferences.v1"),
        legacy: localStorage.getItem("smithers.sh.local.v1"),
      }))
      expect(storageState).toEqual({
        prefs: JSON.stringify({ sidebarOpen: true }),
        legacy: null,
      })
    } finally {
      await ctx.close()
    }
  })

  // 8
  test("stopping a scratch fork from the sidebar reclaims active quota, rejects exec on the stopped sandbox, and allows a fresh fork", async ({
    browser,
  }) => {
    const baseURL = isolatedServer!.url
    const ctx = await openLocalContext(browser, baseURL)
    try {
      const page = await ctx.newPage()
      await page.goto("/auth/github?login=e2e-stop-reclaim&role=user&returnTo=%2Fapp", {
        waitUntil: "domcontentloaded",
      })
      await expect(page.locator(".sh-pill.driving")).toContainText("Driving")
      await expect(page.locator(".sh-footer")).toContainText("1/2 boxes")

      const fork1Wait = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname.endsWith("/fork"),
      )
      await page.getByRole("button", { name: "Fork" }).click()
      const fork1 = ((await (await fork1Wait).json()) as { sandbox: { id: string; branch: string } }).sandbox
      await expect(page.locator(".sh-footer")).toContainText("2/2 boxes")
      await expect(page.locator(".sh-list li")).toHaveCount(2)

      // Stop fork1 from the sidebar -> quota drops back to 1/2 and stopped sandbox refuses exec with 409.
      const forkRow = page.locator(".sh-list li").filter({ hasText: fork1.branch })
      await forkRow.getByRole("button", { name: "Stop sandbox" }).click()
      await expect(page.locator(".sh-footer")).toContainText("1/2 boxes")
      await expect(page.locator(".sh-list li")).toHaveCount(1)

      const stoppedExec = await page.request.post(`/api/sandboxes/${encodeURIComponent(fork1.id)}/exec`, {
        data: { command: "echo should-not-run" },
      })
      expect(stoppedExec.status()).toBe(409)
      expect(await stoppedExec.json()).toMatchObject({ error: "sandbox_stopped" })

      // Reclaimed slot permits opening a brand-new fork.
      const fork2Wait = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname.endsWith("/fork"),
      )
      await page.getByRole("button", { name: "Fork" }).click()
      const fork2Res = await fork2Wait
      expect(fork2Res.status()).toBe(201)
      await expect(page.locator(".sh-footer")).toContainText("2/2 boxes")
      await expect(page.locator(".sh-list li")).toHaveCount(2)
    } finally {
      await ctx.close()
    }
  })

  // 9
  test("non-maintainer exceeding active sandbox quota sees a dismissible 429 alert banner", async ({
    browser,
  }) => {
    const ctx = await openLocalContext(browser, isolatedServer!.url)
    try {
      const page = await ctx.newPage()
      await page.goto("/auth/github?login=e2e-quota&role=user&returnTo=%2Fapp", {
        waitUntil: "domcontentloaded",
      })
      await expect(page.locator(".sh-pill.driving")).toContainText("Driving")
      await expect(page.locator(".sh-footer")).toContainText("1/2 boxes")

      await page.getByRole("button", { name: "Fork" }).click()
      await expect(page.locator(".sh-footer")).toContainText("2/2 boxes")

      const rejected = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname.endsWith("/fork"),
      )
      await page.getByRole("button", { name: "Fork" }).click()
      expect((await rejected).status()).toBe(429)

      const banner = page.locator(".sh-error-banner[role='alert']")
      await expect(banner).toBeVisible()
      await expect(page.locator(".sh-list li")).toHaveCount(2)
      await banner.getByRole("button").click()
      await expect(banner).toHaveCount(0)
    } finally {
      await ctx.close()
    }
  })

  // 10
  test("multiplayer driver release and claim handoff streams computed shell output to both browsers and returns control", async ({
    browser,
    playwright,
  }) => {
    const baseURL = isolatedServer!.url
    const adminApi = await playwright.request.newContext({ baseURL })
    const ctxA = await openLocalContext(browser, baseURL)
    const ctxB = await openLocalContext(browser, baseURL)
    try {
      await ensureProvisionedRepo(adminApi, "e2e", "platform-mono")
      const pageA = await ctxA.newPage()
      await pageA.goto("/auth/github?login=will&role=maintainer&returnTo=%2Fe2e%2Fplatform-mono", {
        waitUntil: "domcontentloaded",
      })
      await expect(pageA.locator(".sh-section-title", { hasText: "live" })).toBeVisible()
      await expect(pageA.locator(".sh-pill.driving")).toContainText("Driving")

      const pageB = await ctxB.newPage()
      await pageB.goto("/auth/github?login=williamcory&role=maintainer&returnTo=%2Fe2e%2Fplatform-mono", {
        waitUntil: "domcontentloaded",
      })
      await expect(pageB.locator(".sh-section-title", { hasText: "live" })).toBeVisible()
      await expect(pageB.locator(".sh-pill.viewing")).toContainText("Viewing (will)")

      await pageA.getByRole("button", { name: "Release" }).click()
      await expect(pageA.locator(".sh-pill.viewing")).toBeVisible()

      await pageB.getByRole("button", { name: "Drive" }).click()
      await expect(pageB.locator(".sh-pill.driving")).toContainText("Driving")
      await expect(pageA.locator(".sh-pill.viewing")).toContainText("Viewing (williamcory)")

      // Computed shell arithmetic distinguishes executed shell output from typed command echo.
      const termB = pageB.locator(".sh-terminal-host pre")
      await termB.click()
      await pageB.keyboard.type("printf 'HANDOFF_%d\\n' $((21*2))")
      await pageB.keyboard.press("Enter")
      await expect(termB).toContainText("HANDOFF_42")
      await expect(pageA.locator(".sh-terminal-host pre")).toContainText("HANDOFF_42")

      // Hand driver lease back to A and verify A executes computed output visible to B.
      await pageB.getByRole("button", { name: "Release" }).click()
      await pageA.getByRole("button", { name: "Drive" }).click()
      await expect(pageA.locator(".sh-pill.driving")).toContainText("Driving")
      await expect(pageB.locator(".sh-pill.viewing")).toContainText("Viewing (will)")

      const termA = pageA.locator(".sh-terminal-host pre")
      await termA.click()
      await pageA.keyboard.type("printf 'RETURNED_%d\\n' $((9*9))")
      await pageA.keyboard.press("Enter")
      await expect(termA).toContainText("RETURNED_81")
      await expect(termB).toContainText("RETURNED_81")
    } finally {
      await ctxA.close()
      await ctxB.close()
      await adminApi.dispose()
    }
  })

  // 11
  test("credentials are redacted live across /exec responses and WebSocket terminal output while computed output passes through", async ({
    browser,
  }) => {
    const ctx = await openLocalContext(browser, isolatedServer!.url)
    try {
      const page = await ctx.newPage()
      await page.goto("/auth/github?login=e2e-redact&role=user&returnTo=%2Fapp", {
        waitUntil: "domcontentloaded",
      })
      await expect(page.locator(".sh-pill.driving")).toContainText("Driving")
      await expect(page.locator(".sh-section-title", { hasText: "live" })).toBeVisible()

      const listRes = await page.request.get("/api/sandboxes?kind=empty")
      expect(listRes.status()).toBe(200)
      const { sandboxes } = (await listRes.json()) as { sandboxes: Array<{ id: string }> }
      const sandboxId = sandboxes[0]!.id

      const hubTokRes = await page.request.post("/api/hub/token", { data: {} })
      expect(hubTokRes.status()).toBe(200)
      const { token: hubToken } = (await hubTokRes.json()) as { token: string }

      const delTokRes = await page.request.post("/api/tokens", { data: {} })
      expect(delTokRes.status()).toBe(200)
      const { token: delegatedToken } = (await delTokRes.json()) as { token: string }

      const execRes = await page.request.post(`/api/sandboxes/${encodeURIComponent(sandboxId)}/exec`, {
        data: { command: `printf '%s %s sum=%d\\n' '${hubToken}' '${delegatedToken}' $((100+23))` },
      })
      expect(execRes.status()).toBe(200)
      const execBody = (await execRes.json()) as { exitCode: number; output: string }
      expect(execBody.exitCode).toBe(0)
      expect(execBody.output).toContain("[redacted credential]")
      expect(execBody.output).toContain("sum=123")
      expect(execBody.output).not.toContain(hubToken)
      expect(execBody.output).not.toContain(delegatedToken)

      const term = page.locator(".sh-terminal-host pre")
      await term.click()
      await page.keyboard.type("printf 'tok=%s ok=%d\\n' sh1.LivePayloadSecret12.LiveSignaturePart99 $((6*7))")
      await page.keyboard.press("Enter")
      await expect(term).toContainText("ok=42")
      await expect(term).toContainText("[redacted credential]")
      const transcript = await term.innerText()
      expect(transcript).not.toContain("LivePayloadSecret12")
      expect(transcript).not.toContain("LiveSignaturePart99")
    } finally {
      await ctx.close()
    }
  })

  // 12
  test("stacked parent and child changesets enforce parent-first merge order, preserve stackIndex linkage, and land both commits to CitC main", async ({
    browser,
    playwright,
  }) => {
    const baseURL = isolatedServer!.url
    const adminApi = await playwright.request.newContext({ baseURL })
    const tag = crypto.randomUUID().slice(0, 8)
    const ctx = await openLocalContext(browser, baseURL)
    try {
      await ensureProvisionedRepo(adminApi, "e2e", "platform-mono")
      const page = await ctx.newPage()
      await page.goto("/auth/github?login=will&role=maintainer&returnTo=%2Fe2e%2Fplatform-mono", {
        waitUntil: "domcontentloaded",
      })
      await expect(page.locator(".sh-shell")).toBeVisible()
      await expect(page.getByRole("button", { name: "Fork" })).toBeEnabled()

      const fork1Wait = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname.endsWith("/fork"),
      )
      await page.getByRole("button", { name: "Fork" }).click()
      const fork1 = ((await (await fork1Wait).json()) as { sandbox: { id: string } }).sandbox
      await expect(page).toHaveURL(new URL(`/e2e/platform-mono/${fork1.id}`, baseURL).href)

      const parentFile = `stack-parent-${tag}.txt`
      const parentCommit = await commitFileOnFork(
        page.request,
        "e2e",
        "platform-mono",
        fork1.id,
        parentFile,
        `parent-${tag}\n`,
        `Parent commit ${tag}`,
      )

      const parentTitle = `Stack Parent ${tag}`
      await page.getByLabel("Changeset title").fill(parentTitle)
      await page.locator(".sh-section:has-text('Changesets') button", { hasText: "+" }).click()
      const parentCard = page.locator(".sh-cs-card").filter({ hasText: parentTitle })
      await expect(parentCard).toContainText("open")

      const fork2Wait = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname.endsWith("/fork"),
      )
      await page.getByRole("button", { name: "Fork" }).click()
      const fork2 = ((await (await fork2Wait).json()) as { sandbox: { id: string } }).sandbox
      await expect(page).toHaveURL(new URL(`/e2e/platform-mono/${fork2.id}`, baseURL).href)

      const childFile = `stack-child-${tag}.txt`
      const childCommit = await commitFileOnFork(
        page.request,
        "e2e",
        "platform-mono",
        fork2.id,
        childFile,
        `child-${tag}\n`,
        `Child commit ${tag}`,
      )

      const childTitle = `Stack Child ${tag}`
      await page.getByLabel("Changeset title").fill(childTitle)
      await page.locator(".sh-section:has-text('Changesets') button", { hasText: "+" }).click()
      const childCard = page.locator(".sh-cs-card").filter({ hasText: childTitle })
      await expect(childCard).toContainText("open")
      await expect(childCard).toHaveAttribute("style", /margin-left:\s*10px/)

      // Verify persisted parentChangesetId & stackIndex ordering via API.
      const csListRes = await page.request.get("/api/repos/e2e/platform-mono/changesets")
      expect(csListRes.status()).toBe(200)
      const { changesets } = (await csListRes.json()) as {
        changesets: Array<{ id: string; title: string; parentChangesetId: string | null; stackIndex: number }>
      }
      const pRec = changesets.find((c) => c.title === parentTitle)!
      const cRec = changesets.find((c) => c.title === childTitle)!
      expect(cRec.parentChangesetId).toBe(pRec.id)
      expect(cRec.stackIndex).toBeGreaterThan(pRec.stackIndex)

      // Merging child before parent must fail with parent-first error.
      await childCard.getByRole("button", { name: "Merge to main" }).click()
      await expect(page.locator(".sh-error-banner[role='alert']")).toContainText(
        "Merge the verified parent changeset first.",
      )
      await expect(childCard).toContainText("open")

      // Merge parent -> child rebases baseBranch to main, then child merges cleanly.
      await parentCard.getByRole("button", { name: "Merge to main" }).click()
      await expect(parentCard).toContainText("merged")
      await expect(childCard).toContainText("→ main")

      await childCard.getByRole("button", { name: "Merge to main" }).click()
      await expect(childCard).toContainText("merged")

      const refRes = await page.request.get("/api/hub/v1/repos/e2e/platform-mono/refs/main")
      expect(refRes.status()).toBe(200)
      const { commitId } = (await refRes.json()) as { commitId: string }
      const treeRes = await page.request.get(
        `/api/hub/v1/repos/e2e/platform-mono/commits/${commitId}/tree.json`,
      )
      expect(treeRes.status()).toBe(200)
      const { entries } = (await treeRes.json()) as {
        entries: Array<{ path: string; sha256: string }>
      }
      expect(entries).toContainEqual(expect.objectContaining({ path: parentFile, sha256: parentCommit.sha256 }))
      expect(entries).toContainEqual(expect.objectContaining({ path: childFile, sha256: childCommit.sha256 }))
    } finally {
      await ctx.close()
      await adminApi.dispose()
    }
  })

  // 13
  test("overlapping changesets surface a 409 merge conflict alert and preserve the first landed blob on CitC main", async ({
    browser,
    playwright,
  }) => {
    const baseURL = isolatedServer!.url
    const adminApi = await playwright.request.newContext({ baseURL })
    const tag = crypto.randomUUID().slice(0, 8)
    const ctx = await openLocalContext(browser, baseURL)
    try {
      await ensureProvisionedRepo(adminApi, "e2e", "platform-mono")
      const page = await ctx.newPage()
      await page.goto("/auth/github?login=will&role=maintainer&returnTo=%2Fe2e%2Fplatform-mono", {
        waitUntil: "domcontentloaded",
      })
      await expect(page.locator(".sh-shell")).toBeVisible()

      const mainId = "main-e2e-platform-mono"
      const forkARes = await page.request.post(`/api/sandboxes/${mainId}/fork`, {
        data: { branch: `conflict-a-${tag}` },
      })
      expect(forkARes.status()).toBe(201)
      const forkA = ((await forkARes.json()) as { sandbox: { id: string } }).sandbox

      const forkBRes = await page.request.post(`/api/sandboxes/${mainId}/fork`, {
        data: { branch: `conflict-b-${tag}` },
      })
      expect(forkBRes.status()).toBe(201)
      const forkB = ((await forkBRes.json()) as { sandbox: { id: string } }).sandbox

      const sharedFile = `conflict-${tag}.txt`
      const commitA = await commitFileOnFork(
        page.request,
        "e2e",
        "platform-mono",
        forkA.id,
        sharedFile,
        `winner-${tag}\n`,
        "Winner A",
      )
      await commitFileOnFork(
        page.request,
        "e2e",
        "platform-mono",
        forkB.id,
        sharedFile,
        `loser-${tag}\n`,
        "Loser B",
      )

      const titleA = `Conflict Winner ${tag}`
      const titleB = `Conflict Loser ${tag}`
      expect(
        (await page.request.post("/api/changesets", { data: { sandboxId: forkA.id, title: titleA } })).status(),
      ).toBe(201)
      expect(
        (await page.request.post("/api/changesets", { data: { sandboxId: forkB.id, title: titleB } })).status(),
      ).toBe(201)

      await page.goto(`/e2e/platform-mono/${forkB.id}`, { waitUntil: "domcontentloaded" })
      const cardA = page.locator(".sh-cs-card").filter({ hasText: titleA })
      const cardB = page.locator(".sh-cs-card").filter({ hasText: titleB })
      await expect(cardA).toContainText("open")
      await expect(cardB).toContainText("open")

      await cardA.getByRole("button", { name: "Merge to main" }).click()
      await expect(cardA).toContainText("merged")

      const conflictMerge = page.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname.endsWith("/merge"),
      )
      await cardB.getByRole("button", { name: "Merge to main" }).click()
      expect((await conflictMerge).status()).toBe(409)
      await expect(page.locator(".sh-error-banner[role='alert']")).toBeVisible()
      await expect(cardB).toContainText("open")

      const refRes = await page.request.get("/api/hub/v1/repos/e2e/platform-mono/refs/main")
      const { commitId } = (await refRes.json()) as { commitId: string }
      const treeRes = await page.request.get(
        `/api/hub/v1/repos/e2e/platform-mono/commits/${commitId}/tree.json`,
      )
      const { entries } = (await treeRes.json()) as {
        entries: Array<{ path: string; sha256: string }>
      }
      expect(entries).toContainEqual(expect.objectContaining({ path: sharedFile, sha256: commitA.sha256 }))
    } finally {
      await ctx.close()
      await adminApi.dispose()
    }
  })

  // 14
  test("non-maintainers and delegated maintainer tokens are blocked from merging changesets into main", async ({
    browser,
    playwright,
  }) => {
    const baseURL = isolatedServer!.url
    const adminApi = await playwright.request.newContext({ baseURL })
    const tag = crypto.randomUUID().slice(0, 8)
    const userCtx = await openLocalContext(browser, baseURL)
    const maintCtx = await openLocalContext(browser, baseURL)
    const bearerCtx = await openLocalContext(browser, baseURL)
    try {
      await ensureProvisionedRepo(adminApi, "e2e", "platform-mono")
      const uPage = await userCtx.newPage()
      await uPage.goto("/auth/github?login=e2e-cs-user&role=user&returnTo=%2Fe2e%2Fplatform-mono", {
        waitUntil: "domcontentloaded",
      })
      await expect(uPage.locator(".sh-shell")).toBeVisible()
      await expect(uPage.getByRole("button", { name: "Fork" })).toBeEnabled()
      const forkWait = uPage.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname.endsWith("/fork"),
      )
      await uPage.getByRole("button", { name: "Fork" }).click()
      const fork = ((await (await forkWait).json()) as { sandbox: { id: string } }).sandbox

      await commitFileOnFork(
        uPage.request,
        "e2e",
        "platform-mono",
        fork.id,
        `user-only-${tag}.txt`,
        "non-maintainer edit\n",
        "User edit",
      )

      const title = `User CS ${tag}`
      const createWait = uPage.waitForResponse(
        (res) => res.request().method() === "POST" && new URL(res.url()).pathname === "/api/changesets",
      )
      await uPage.getByLabel("Changeset title").fill(title)
      await uPage.locator(".sh-section:has-text('Changesets') button", { hasText: "+" }).click()
      const created = (await (await createWait).json()) as { changeset: { id: string } }

      const card = uPage.locator(".sh-cs-card").filter({ hasText: title })
      await expect(card).toContainText("open")
      await expect(card.getByRole("button", { name: "Merge to main" })).toHaveCount(0)

      const origin = new URL(baseURL).origin
      const userMerge = await uPage.request.post(`/api/changesets/${created.changeset.id}/merge`, {
        headers: { origin },
      })
      expect(userMerge.status()).toBe(403)

      await maintCtx.request.get("/auth/github?login=will&role=maintainer", { maxRedirects: 0 })
      const tokRes = await maintCtx.request.post("/api/tokens", { data: {} })
      expect(tokRes.status()).toBe(200)
      const { token } = (await tokRes.json()) as { token: string }

      const delegatedMerge = await bearerCtx.request.post(`/api/changesets/${created.changeset.id}/merge`, {
        headers: { authorization: `Bearer ${token}`, origin },
      })
      expect(delegatedMerge.status()).toBe(403)
      expect(await delegatedMerge.json()).toMatchObject({ code: "person_session_required" })
    } finally {
      await userCtx.close()
      await maintCtx.close()
      await bearerCtx.close()
      await adminApi.dispose()
    }
  })

  // 15
  test("delegated bearer tokens and cross-origin requests cannot mint /api/tokens or /api/hub/token", async ({
    browser,
  }) => {
    const baseURL = isolatedServer!.url
    const maintCtx = await browser.newContext({ baseURL })
    const bearerCtx = await browser.newContext({ baseURL })
    try {
      await maintCtx.request.get("/auth/github?login=will&role=maintainer", { maxRedirects: 0 })
      const mintRes = await maintCtx.request.post("/api/tokens", { data: {} })
      expect(mintRes.status()).toBe(200)
      const { token } = (await mintRes.json()) as { token: string }

      const remintToken = await bearerCtx.request.post("/api/tokens", {
        headers: { authorization: `Bearer ${token}` },
        data: {},
      })
      expect(remintToken.status()).toBe(403)
      expect(await remintToken.json()).toMatchObject({ code: "session_required" })

      const remintHub = await bearerCtx.request.post("/api/hub/token", {
        headers: { authorization: `Bearer ${token}` },
        data: {},
      })
      expect(remintHub.status()).toBe(403)
      expect(await remintHub.json()).toMatchObject({ code: "session_required" })

      const crossOriginMint = await maintCtx.request.post("/api/tokens", {
        headers: { origin: "https://evil.example" },
        data: {},
      })
      expect(crossOriginMint.status()).toBe(403)
      expect(await crossOriginMint.json()).toMatchObject({ code: "session_required" })
    } finally {
      await maintCtx.close()
      await bearerCtx.close()
    }
  })

  // 16
  test("Code Mode MCP endpoint runs initialize, tools/list, smithers_search, and QuickJS smithers_execute over HTTP", async ({
    browser,
    playwright,
  }) => {
    const baseURL = isolatedServer!.url
    const adminApi = await playwright.request.newContext({ baseURL })
    const maintCtx = await browser.newContext({ baseURL })
    const mcpCtx = await browser.newContext({ baseURL })
    try {
      await ensureProvisionedRepo(adminApi, "e2e", "platform-mono")
      await maintCtx.request.get("/auth/github?login=will&role=maintainer", { maxRedirects: 0 })
      const { token } = (await (await maintCtx.request.post("/api/tokens", { data: {} })).json()) as {
        token: string
      }

      const callMcp = async (method: string, params?: Record<string, unknown>) => {
        const res = await mcpCtx.request.post("/api/mcp", {
          headers: { authorization: `Bearer ${token}` },
          data: { jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) },
        })
        expect(res.status()).toBe(200)
        return (await res.json()) as {
          result?: {
            serverInfo?: { name: string }
            tools?: Array<{ name: string }>
            isError?: boolean
            content?: Array<{ text: string }>
          }
        }
      }

      const init = await callMcp("initialize")
      expect(init.result?.serverInfo?.name).toBe("smithers-code-mode")

      const listed = await callMcp("tools/list")
      expect(listed.result?.tools?.map((t) => t.name)).toEqual(["smithers_search", "smithers_execute"])

      const search = await callMcp("tools/call", {
        name: "smithers_search",
        arguments: { query: "citc" },
      })
      expect(search.result?.content?.[0]?.text).toContain("smithers.citc.putBlob")

      const exec = await callMcp("tools/call", {
        name: "smithers_execute",
        arguments: {
          code: `
            const me = await smithers.hub.whoami();
            const repos = await smithers.citc.listRepos();
            const blob = await smithers.citc.putBlob("mcp-e2e-payload");
            const ref = await smithers.citc.resolveRef("e2e", "platform-mono", "main");
            return { login: me.user.login, hasRepo: repos.some(r => r.id === "e2e/platform-mono"), shaLen: blob.sha256.length, hasCommit: Boolean(ref.commitId) };
          `,
        },
      })
      expect(exec.result?.isError).not.toBe(true)
      const parsed = JSON.parse(exec.result!.content![0]!.text) as {
        result: { login: string; hasRepo: boolean; shaLen: number; hasCommit: boolean }
      }
      expect(parsed.result).toEqual({
        login: "will",
        hasRepo: true,
        shaLen: 64,
        hasCommit: true,
      })
    } finally {
      await maintCtx.close()
      await mcpCtx.close()
      await adminApi.dispose()
    }
  })

  // 17
  test("Code Mode MCP QuickJS realm isolates host globals, freezes prototypes, and returns HTTP 400 -32700 on raw malformed JSON", async ({
    browser,
  }) => {
    const baseURL = isolatedServer!.url
    const maintCtx = await browser.newContext({ baseURL })
    const mcpCtx = await browser.newContext({ baseURL })
    try {
      await maintCtx.request.get("/auth/github?login=will&role=maintainer", { maxRedirects: 0 })
      const { token } = (await (await maintCtx.request.post("/api/tokens", { data: {} })).json()) as {
        token: string
      }

      // Send raw Buffer so Playwright does not JSON.stringify a string body.
      const parseErr = await mcpCtx.request.post("/api/mcp", {
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        data: Buffer.from("{not-json", "utf8"),
      })
      expect(parseErr.status()).toBe(400)
      expect(await parseErr.json()).toMatchObject({ error: { code: -32700 } })

      const methodErr = await mcpCtx.request.post("/api/mcp", {
        headers: { authorization: `Bearer ${token}` },
        data: { jsonrpc: "2.0", id: 2, method: "unknown/method" },
      })
      expect(methodErr.status()).toBe(200)
      expect(await methodErr.json()).toMatchObject({ error: { code: -32601 } })

      const isolationRes = await mcpCtx.request.post("/api/mcp", {
        headers: { authorization: `Bearer ${token}` },
        data: {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "smithers_execute",
            arguments: {
              code: `
                return {
                  fetchType: typeof fetch,
                  processType: typeof process,
                  requireType: typeof require,
                  globalThisType: typeof globalThis,
                  frozenProto: Object.isFrozen(Object.prototype),
                };
              `,
            },
          },
        },
      })
      expect(isolationRes.status()).toBe(200)
      const isoJson = (await isolationRes.json()) as {
        result: { isError?: boolean; content: Array<{ text: string }> }
      }
      expect(isoJson.result.isError).not.toBe(true)
      expect(JSON.parse(isoJson.result.content[0]!.text).result).toEqual({
        fetchType: "undefined",
        processType: "undefined",
        requireType: "undefined",
        globalThisType: "undefined",
        frozenProto: true,
      })
    } finally {
      await maintCtx.close()
      await mcpCtx.close()
    }
  })

  // 18
  test("repo-scoped CitC sh1. hub token grants access only to its authorized repository scope", async ({
    browser,
    playwright,
  }) => {
    const baseURL = isolatedServer!.url
    const adminApi = await playwright.request.newContext({ baseURL })
    const maintCtx = await browser.newContext({ baseURL })
    const scopedCtx = await browser.newContext({ baseURL })
    try {
      await ensureProvisionedRepo(adminApi, "smithersai", "smithers")
      await ensureProvisionedRepo(adminApi, "e2e", "platform-extra")
      await maintCtx.request.get("/auth/github?login=will&role=maintainer", { maxRedirects: 0 })
      const mintRes = await maintCtx.request.post("/api/hub/token", {
        data: { repos: ["e2e/platform-extra"] },
      })
      expect(mintRes.status()).toBe(200)
      const { token } = (await mintRes.json()) as { token: string }

      const allowedRef = await scopedCtx.request.get("/api/hub/v1/repos/e2e/platform-extra/refs/main", {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(allowedRef.status()).toBe(200)

      const deniedRef = await scopedCtx.request.get("/api/hub/v1/repos/smithersai/smithers/refs/main", {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(deniedRef.status()).toBe(401)

      const listRes = await scopedCtx.request.get("/api/hub/v1/repos", {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(listRes.status()).toBe(200)
      const { repos } = (await listRes.json()) as { repos: Array<{ id: string }> }
      expect(repos.map((r) => r.id)).toEqual(["e2e/platform-extra"])
    } finally {
      await maintCtx.close()
      await scopedCtx.close()
      await adminApi.dispose()
    }
  })

  // 19
  test("CitC stack lifecycle creates, commits, rebases over advanced main, rejects delegated land, and lands via person session", async ({
    browser,
    playwright,
  }) => {
    const baseURL = isolatedServer!.url
    const origin = new URL(baseURL).origin
    const tag = crypto.randomUUID().slice(0, 8)
    const adminApi = await playwright.request.newContext({ baseURL })
    const bearerCtx = await browser.newContext({ baseURL })
    try {
      await ensureProvisionedRepo(adminApi, "e2e", "platform-extra")
      const { token } = (await (await adminApi.post("/api/hub/token", { data: {} })).json()) as {
        token: string
      }

      // Create stack anchored at current main.
      const stackRes = await bearerCtx.request.post("/api/hub/v1/repos/e2e/platform-extra/stacks", {
        headers: { authorization: `Bearer ${token}` },
        data: { name: `stack-${tag}` },
      })
      expect(stackRes.status()).toBe(201)
      const stack = (await stackRes.json()) as { stackId: string; headRef: string; baseCommitId: string }

      // Commit a feature file onto the stack headRef using the delegated sh1. bearer token.
      const featBlob = await bearerCtx.request.put("/api/hub/v1/blobs/auto", {
        headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
        data: Buffer.from(`stack-feature-${tag}\n`),
      })
      expect(featBlob.status()).toBe(201)
      const { sha256: featSha } = (await featBlob.json()) as { sha256: string }
      const stackCommit = await bearerCtx.request.post("/api/hub/v1/repos/e2e/platform-extra/commits", {
        headers: { authorization: `Bearer ${token}` },
        data: {
          targetRef: stack.headRef,
          message: `stack feature ${tag}`,
          delta: [{ op: "put", path: `stack-${tag}.txt`, sha256: featSha, mode: 0o100644 }],
        },
      })
      expect(stackCommit.status()).toBe(201)

      // Advance main independently with a disjoint file via person session.
      const mainBlob = await adminApi.put("/api/hub/v1/blobs/auto", {
        headers: { "content-type": "application/octet-stream" },
        data: Buffer.from(`main-advance-${tag}\n`),
      })
      expect(mainBlob.status()).toBe(201)
      const { sha256: mainSha } = (await mainBlob.json()) as { sha256: string }
      const mainAdvance = await adminApi.post("/api/hub/v1/repos/e2e/platform-extra/commits", {
        headers: { origin },
        data: {
          targetRef: "main",
          message: `main advance ${tag}`,
          delta: [{ op: "put", path: `main-${tag}.txt`, sha256: mainSha, mode: 0o100644 }],
        },
      })
      expect(mainAdvance.status()).toBe(201)
      const { commitId: advancedMainId } = (await mainAdvance.json()) as { commitId: string }

      // Rebase stack onto advanced main.
      const rebaseRes = await bearerCtx.request.post(
        `/api/hub/v1/repos/e2e/platform-extra/stacks/${encodeURIComponent(stack.stackId)}/rebase`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      expect(rebaseRes.status()).toBe(200)
      const rebased = (await rebaseRes.json()) as { baseCommitId: string }
      expect(rebased.baseCommitId).toBe(advancedMainId)

      // Delegated sh1. token cannot land onto main (person_only).
      const delegatedLand = await bearerCtx.request.post(
        `/api/hub/v1/repos/e2e/platform-extra/stacks/${encodeURIComponent(stack.stackId)}/land`,
        { headers: { authorization: `Bearer ${token}`, origin } },
      )
      expect(delegatedLand.status()).toBe(403)
      expect(await delegatedLand.json()).toMatchObject({ error: "person_only" })

      // Same-origin person session lands the rebased stack cleanly; both files exist on main.
      const personLand = await adminApi.post(
        `/api/hub/v1/repos/e2e/platform-extra/stacks/${encodeURIComponent(stack.stackId)}/land`,
        { headers: { origin }, data: {} },
      )
      expect(personLand.status()).toBe(200)
      const { commitId: landedId } = (await personLand.json()) as { commitId: string }

      const treeRes = await adminApi.get(
        `/api/hub/v1/repos/e2e/platform-extra/commits/${landedId}/tree.json`,
      )
      expect(treeRes.status()).toBe(200)
      const { entries } = (await treeRes.json()) as { entries: Array<{ path: string; sha256: string }> }
      expect(entries).toContainEqual(expect.objectContaining({ path: `main-${tag}.txt`, sha256: mainSha }))
      expect(entries).toContainEqual(expect.objectContaining({ path: `stack-${tag}.txt`, sha256: featSha }))
    } finally {
      await bearerCtx.close()
      await adminApi.dispose()
    }
  })

  // 20
  test("site worker blocks paid checkout and paid cloud fork creation in waitlist mode while serving /pricing cleanly", async ({
    browser,
  }) => {
    const ctx = await openLocalContext(browser, isolatedServer!.url)
    try {
      const page = await ctx.newPage()
      const checkoutRes = await page.request.post("/api/billing/checkout", { data: { packId: "pack_10" } })
      expect(checkoutRes.status()).toBe(403)
      expect(checkoutRes.headers()["cache-control"]).toContain("no-store")
      expect(checkoutRes.headers()["x-smithers-request-id"]).toBeTruthy()
      expect(await checkoutRes.json()).toEqual({
        code: "waitlist_only",
        waitlist: "https://ci.smithers.sh/invite",
      })

      const cloudForkRes = await page.request.post("/api/cloud")
      expect(cloudForkRes.status()).toBe(403)
      expect(cloudForkRes.headers()["x-smithers-request-id"]).toBeTruthy()
      expect(await cloudForkRes.json()).toEqual({
        code: "waitlist_only",
        waitlist: "https://ci.smithers.sh/invite",
      })

      const errors: Array<string> = []
      page.on("pageerror", (e) => errors.push(e.message))
      page.on("console", (m) => {
        if (m.type() === "error") errors.push(m.text())
      })
      await page.goto("/pricing", { waitUntil: "domcontentloaded" })
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible()
      await expect(page.getByRole("link", { name: "Docs" })).toHaveAttribute("href", "/docs")
      await expect(page.getByRole("link", { name: "My account" })).toHaveAttribute("href", "/cloud")
      expect(errors).toEqual([])
    } finally {
      await ctx.close()
    }
  })
})
