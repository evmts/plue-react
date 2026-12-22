import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { expect, test } from "@playwright/test"
import { canonicalSlug } from "../src/protocol/Repository.ts"
import { verifyMountedFork } from "./mounted-fork.ts"
import { provisionDemoRepository } from "./fixtures.ts"

const isProduction = (baseURL: string | undefined): boolean =>
  Boolean(baseURL && !baseURL.includes("127.0.0.1") && !baseURL.includes("localhost"))

const resolveProdSessionFile = (): string | null => {
  const candidates = [
    process.env["E2E_SESSION_FILE"],
    path.join(os.homedir(), ".smithers-e2e", "smithers.sh", "session.json"),
  ].filter((p): p is string => Boolean(p))
  for (const file of candidates) {
    if (fs.existsSync(file)) return file
  }
  return null
}

test.describe("smithers.sh E2E (runs locally pre-deploy AND against production post-deploy)", () => {
  test("landing page features Smithers CI and links directly to ecosystem projects", async ({
    page,
  }) => {
    const errors: Array<string> = []
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`))
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`console.error: ${m.text()}`)
    })

    // Crawlers read the static page before any script runs.
    const raw = await (await page.request.get("/")).text()
    expect(raw).toContain("Optimizing agentic workflows")
    expect(raw).toContain('href="/pricing"')
    expect(raw).toContain('href="https://ci.smithers.sh/"')
    expect(raw).not.toContain('href="/app"')
    const projects = ["Smithers CI", "Smithers Flows", "VibeLang", "Smithers Agents", "Smithers Factory", "Open Source"]
    expect(Array.from(raw.matchAll(/<h3>([^<]+)<\/h3>/g), match => match[1])).toEqual(projects)

    await page.goto("/", { waitUntil: "networkidle" })
    await expect(page).toHaveTitle("Smithers · Optimizing agentic workflows")
    await expect(page.locator(".landing-tagline")).toHaveText("Optimizing agentic workflows")
    expect(await page.locator(".landing-wordmark path").count()).toBeGreaterThan(300)
    const main = page.getByRole("main")
    await expect(main.getByRole("heading", { level: 3 })).toHaveText(projects)
    const ci = main.getByRole("link").first()
    await expect(ci).toHaveAccessibleName("Smithers CI · Featured")
    await expect(main.locator(".landing-project")).toHaveCount(6)
    await expect(main.locator('a[href="https://ci.smithers.sh/"]')).toHaveCount(2)
    await expect(main.getByRole("link", { name: "Smithers CI", exact: true })).toHaveAttribute("href", "https://ci.smithers.sh/")
    await expect(ci).toHaveAttribute("href", "https://ci.smithers.sh/")
    await expect(main.getByRole("link", { name: "Smithers Flows" })).toHaveAttribute("href", "https://flows.smithers.sh/")
    await expect(main.getByRole("link", { name: "Smithers Agents" })).toHaveAttribute("href", "/agents")
    await expect(main.getByRole("link", { name: "VibeLang" })).toHaveAttribute("href", "https://vibelang.sh/play")
    await expect(main.getByRole("link", { name: "Open Source" })).toHaveAttribute("href", "/open-source")
    await expect(page.locator('a[href^="/"]:not([href="/docs"], [href^="/docs/"], [href="/pricing"], [href="/open-source"], [href="/agents"])')).toHaveCount(0)
    const feature = await ci.boundingBox()
    const project = await main.getByRole("link").nth(1).boundingBox()
    expect(feature!.height).toBeGreaterThan(2 * project!.height)
    expect(feature!.width).toBeGreaterThan(2 * project!.width)
    await page.setViewportSize({ width: 360, height: 800 })
    await page.emulateMedia({ colorScheme: "dark" })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
    await page.keyboard.press("Tab")
    await expect(page.getByRole("link", { name: process.env.SH_CLOUD_SALES === "enabled" ? "Pricing" : "Waitlist" })).toBeFocused()
    await page.keyboard.press("Tab")
    await page.keyboard.press("Tab")
    await page.keyboard.press("Tab")
    await expect(ci).toBeFocused()
    expect(errors).toEqual([])
  })

  test("the featured Smithers CI card follows the color scheme and stays readable", async ({ page }) => {
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme })
      await page.goto("/")
      const card = await page.locator(".landing-ci").evaluate((el) => {
        const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!
        const luminance = (color: string) => {
          context.fillStyle = color
          context.fillRect(0, 0, 1, 1)
          const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((value) => {
            const channel = value / 255
            return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
          })
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
        }
        const contrast = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
        const background = luminance(getComputedStyle(el).backgroundColor)
        const button = getComputedStyle(el.querySelector(".landing-open")!)
        return {
          background,
          contrasts: [
            ...[".landing-label", "h2", "p"].map((selector) =>
              contrast(luminance(getComputedStyle(el.querySelector(selector)!).color), background)),
            contrast(luminance(button.color), luminance(button.backgroundColor)),
          ],
        }
      })
      if (colorScheme === "light") expect(card.background).toBeGreaterThan(0.7)
      else expect(card.background).toBeLessThan(0.1)
      for (const value of card.contrasts) expect(value).toBeGreaterThanOrEqual(4.5)
    }
  })

  test("preview and copy read-only advice for the visitor’s own coding agent", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"])
    await page.goto("/")
    const copy = page.getByRole("button", { name: "Copy Prompt" })
    const preview = page.getByLabel("Preview prompt")
    const prompt = page.locator(".repo-prompt p")
    await copy.focus()
    await page.keyboard.press("Tab")
    await expect(preview).toBeFocused()
    await page.keyboard.press("Enter")
    await expect(prompt).toBeVisible()
    const text = await prompt.innerText()
    expect(text).toContain("Smithers CI first")
    expect(text).toContain("read-only advice")
    expect(text).toContain("https://smithers.sh/llms.txt")
    await page.keyboard.press("Escape")
    await expect(prompt).toBeHidden()
    await expect(preview).toBeFocused()
    await copy.click()
    await expect(page.getByRole("button", { name: "Copied" })).toBeVisible()
    await expect(preview).toHaveText("✓ Paste into your coding agent")
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text)
    await expect(copy).toBeVisible()
  })

  test("clipboard refusal selects the prompt for manual copying on a phone", async ({ page, context }) => {
    await context.grantPermissions([])
    await page.setViewportSize({ width: 320, height: 720 })
    await page.goto("/")
    await page.getByRole("button", { name: "Copy Prompt" }).click()
    await expect(page.getByRole("button", { name: "Selected · copy manually" })).toBeVisible()
    const prompt = page.locator(".repo-prompt p")
    await expect(prompt).toBeVisible()
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(await prompt.innerText())
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  })

  test("direct sandbox and repository routes keep their admission screens", async ({ page }) => {
    await page.goto("/app", { waitUntil: "networkidle" })
    await expect(page.locator(".sh-gate h1")).toHaveText("Terminal sandbox")
    await expect(page.getByRole("navigation", { name: "Run locally" })).toBeVisible()

    // An unadded repository explains the hosted preview's limits and keeps the request.
    await page.goto("/pallets/click", { waitUntil: "networkidle" })
    const admission = await page.request.get("/api/repos/pallets/click/admission")
    expect(admission.status()).toBe(200)
    const { approved } = await admission.json()
    if (!approved) {
      await expect(page.locator(".sh-gate-reason")).toContainText("100 files")
      await expect(page.getByRole("button", { name: "Request to add repo", exact: true })).toBeVisible()
    }
  })

  test("public waitlist is reachable without submitting a hosting request", async ({ request, baseURL }) => {
    test.skip(!isProduction(baseURL) && process.env["E2E_WAITLIST_REAL_UPSTREAM"] !== "1", "Requires the bound waitlist service")
    const response = await request.head("/api/waitlist/join", { maxRedirects: 0 })
    expect(response.status()).toBe(405)
    expect(response.headers().allow).toBe("POST")
    expect(response.headers()["cache-control"]).toContain("no-store")

    // Both bodies omit repoUrl, so validation stops before a hosting request can be stored.
    const missingRepo = { data: {}, maxRedirects: 0 }
    const anonymous = await request.post("/api/waitlist/join", missingRepo)
    expect(anonymous.status(), "anonymous request reached the waitlist validator").toBe(400)
    expect(await anonymous.json()).toEqual({ error: "invalid_repo_url" })
    const expired = await request.post("/api/waitlist/join", {
      ...missingRepo, headers: { cookie: "__Host-smithers_session=expired-release-check" },
    })
    expect(expired.status(), "the bound ChatApi checks its session before validating the repo").toBe(401)
    expect(await expired.json()).toEqual({ error: "authentication" })
  })

  test("/sw.js kill-switch evicts legacy PWA caches and missing assets return 404", async ({
    request,
  }) => {
    const swRes = await request.get("/sw.js")
    expect(swRes.status()).toBe(200)
    expect(swRes.headers()["content-type"]).toContain("application/javascript")
    expect(swRes.headers()["cache-control"]).toContain("no-store")
    const swBody = await swRes.text()
    expect(swBody).toContain("skipWaiting")
    expect(swBody).toContain("caches.keys")
    expect(swBody).toContain("unregister")

    // Retired/missing hashed assets must never return 200 text/html
    const missing = await request.get("/assets/Landing-NONEXISTENT.js")
    expect(missing.status()).toBe(404)

    // Unauthenticated API access is refused with 401
    const unauth = await request.get("/api/sandboxes")
    expect(unauth.status()).toBe(401)
  })

  test("Layer 1 CitC Hub health, fail-closed auth, and SFS1/BCH1 round-trip", async ({
    request,
    baseURL,
  }) => {
    const prod = isProduction(baseURL)

    // Public health endpoint reports live storage backend (r2+do-sqlite on Cloudflare prod, SQLite locally)
    const healthRes = await request.get("/api/hub/v1/health")
    expect(healthRes.status()).toBe(200)
    expect(await healthRes.json()).toEqual({
      ok: true,
      service: "smithers-hub",
      storage: prod ? "r2+do-sqlite" : "sqlite",
    })

    // Fail-closed 401 for unauthenticated CitC Hub repo access
    const unauthRepos = await request.get("/api/hub/v1/repos")
    expect(unauthRepos.status()).toBe(401)

    if (!prod) {
      // Local dev sign-in -> mint sh1. bearer -> create repo -> put blob -> commit -> fetch SFS1 + BCH1
      const loginRes = await request.get("/auth/github?login=will&role=maintainer", {
        maxRedirects: 0,
      })
      expect(loginRes.status()).toBe(302)

      const mintRes = await request.post("/api/hub/token", { data: {} })
      expect(mintRes.status()).toBe(200)
      const { token } = (await mintRes.json()) as { token: string }
      expect(token.startsWith("sh1.")).toBe(true)

      // Public hosting approval must never turn into permission to host private source.
      const privateRes = await request.post("/api/hub/v1/repos", {
        headers: { authorization: `Bearer ${token}` },
        data: { org: "e2e", name: "virtual-mono", visibility: "private" },
      })
      expect(privateRes.status()).toBe(403)

      const createRes = await request.post("/api/hub/v1/repos", {
        headers: { authorization: `Bearer ${token}` },
        data: { org: "e2e", name: "virtual-mono", visibility: "public" },
      })
      expect(createRes.status()).toBe(201)

      const putRes = await request.put("/api/hub/v1/blobs/auto", {
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/octet-stream",
        },
        data: Buffer.from("console.log('citc-e2e-ok')\n"),
      })
      expect(putRes.status()).toBe(201)
      const { sha256 } = (await putRes.json()) as { sha256: string }

      const commitUrl = "/api/hub/v1/repos/e2e/virtual-mono/commits"
      const change = {
        targetRef: "main",
        message: "feat: e2e citc commit",
        delta: [{ path: "index.js", op: "put", sha256, mode: 0o100644 }],
      }
      const delegated = await request.post(commitUrl, {
        headers: { authorization: `Bearer ${token}` }, data: change,
      })
      expect(delegated.status()).toBe(403)
      const commitRes = await request.post(commitUrl, {
        headers: { origin: new URL(baseURL!).origin }, data: change,
      })
      expect(commitRes.status()).toBe(201)
      const { commitId } = (await commitRes.json()) as { commitId: string }

      const treeRes = await request.get(
        `/api/hub/v1/repos/e2e/virtual-mono/commits/${commitId}/tree.sfs1`,
        { headers: { authorization: `Bearer ${token}` } },
      )
      expect(treeRes.status()).toBe(200)
      expect(treeRes.headers()["cache-control"]).toBe("private, no-store")
      const treeBuf = await treeRes.body()
      expect(treeBuf.subarray(0, 4).toString("utf8")).toBe("SFS1")

      const batchRes = await request.post("/api/hub/v1/blobs/batch", {
        headers: { authorization: `Bearer ${token}` },
        data: { sha256s: [sha256] },
      })
      expect(batchRes.status()).toBe(200)
      const batchBuf = await batchRes.body()
      expect(batchBuf.subarray(0, 4).toString("utf8")).toBe("BCH1")
    }
  })

  test("clicking Sign in with GitHub on /app hits the server (never swallowed by BrowserRouter)", async ({
    page,
    baseURL,
  }) => {
    const prod = isProduction(baseURL)

    await page.goto("/app", { waitUntil: "networkidle" })
    await page.waitForSelector(".sh-auth-gate a.primary")

    const appAuthRequests: Array<string> = []
    page.on("request", (req) => {
      const u = req.url()
      if (u.includes("/api/auth/sign-in") || u.includes("/auth/github")) appAuthRequests.push(u)
    })

    if (prod) {
      await Promise.all([
        page.waitForURL((u) => u.hostname === "github.com", { timeout: 15_000 }),
        page.locator(".sh-auth-gate a.primary").click(),
      ])
      expect(page.url()).toContain("client_id=")
      expect(decodeURIComponent(decodeURIComponent(page.url()))).toContain(
        "https://smithers.sh/api/auth/callback",
      )
    } else {
      await Promise.all([
        page.waitForResponse((res) => res.url().includes("/auth/github")),
        page.locator(".sh-auth-gate a.primary").click(),
      ])
      await expect(page).toHaveURL(/\/app$/)
      await expect(page.locator(".sh-shell")).toBeVisible()
    }
    expect(appAuthRequests.length).toBeGreaterThan(0)
  })

  test("production OAuth contract, /api/health, and /docs navigation", async ({
    page,
    request,
    baseURL,
  }) => {
    test.skip(!isProduction(baseURL), "Production-only checks (GitHub OAuth cookie, /docs Worker)")

    const healthRes = await request.get("/api/health")
    expect(healthRes.status()).toBe(200)
    expect(healthRes.headers()["x-smithers-request-id"]).toBeTruthy()
    expect(await healthRes.json()).toMatchObject({ ok: true, service: "smithers-sh" })

    const sessionRes = await request.get("/api/session")
    expect(sessionRes.status()).toBe(200)
    expect(await sessionRes.json()).toMatchObject({ authenticated: false, authMode: "github" })

    // Verify /api/auth/sign-in sets PKCE cookie and redirects to GitHub App
    const signInRes = await request.get("/api/auth/sign-in?return=%2Fapp", { maxRedirects: 0 })
    expect(signInRes.status()).toBe(302)
    expect(signInRes.headers()["location"]).toContain("https://github.com/login/oauth/authorize")
    expect(signInRes.headers()["set-cookie"]).toContain("__Host-smithers_sign_in=")

    // Clicking Docs on / must perform a full navigation to the docs Worker
    await page.goto("/", { waitUntil: "networkidle" })
    await Promise.all([
      page.waitForURL("**/docs**", { timeout: 15_000 }),
      page.locator("nav.landing-top a", { hasText: "Docs" }).click(),
    ])
    await expect(page).toHaveTitle(/Smithers/)
  })

  test("signed-in production flow on smithers.sh: /api/session, live WebSocket terminal, MCP token, and zero 5xx", async ({
    browser,
    baseURL,
  }) => {
    const prod = isProduction(baseURL)
    const sessionFile = resolveProdSessionFile()
    test.skip(!prod || !sessionFile, "Requires production BASE_URL and ~/.smithers-e2e/smithers.sh/session.json")
    test.setTimeout(90_000)

    const ctx = await browser.newContext({
      ...(baseURL ? { baseURL } : {}),
      storageState: sessionFile!,
    })
    const page = await ctx.newPage()
    const errors: Array<string> = []
    const serverErrors: Array<string> = []
    page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`))
    page.on("console", (m) => {
      if (m.type() === "error") errors.push(`console.error: ${m.text()}`)
    })
    page.on("response", (res) => {
      if (res.status() >= 500) {
        serverErrors.push(`${res.status()} ${res.request().method()} ${res.url()}`)
      }
    })

    // 1. Verify /api/session returns 200 authenticated: true with real GitHub cookie
    const sessionRes = await page.request.get("/api/session")
    expect(sessionRes.status()).toBe(200)
    const sessionJson = (await sessionRes.json()) as {
      authenticated: boolean
      user: { login: string; role: string } | null
      quota: { activeSandboxes: number } | null
    }
    expect(sessionJson.authenticated).toBe(true)
    expect(sessionJson.user?.login).toBeTruthy()
    expect(sessionJson.quota).not.toBeNull()

    // 2. Open /app -> terminal sandbox loads, WebSocket connects live, user drives, typing echoes & executes
    await page.goto("/app", { waitUntil: "networkidle" })
    await expect(page.locator(".sh-shell")).toBeVisible({ timeout: 15_000 })
    await expect(page.locator(".sh-footer")).toContainText(`@${sessionJson.user!.login}`)
    await expect(page.locator(".sh-section-title", { hasText: "live" })).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.locator(".sh-pill.driving")).toContainText("Driving", { timeout: 10_000 })

    const term = page.locator(".sh-terminal-host pre")
    await expect(term).toContainText(/[$#] /, { timeout: 15_000 })
    await term.click()
    await page.keyboard.type('jj --version && test -x /usr/local/bin/sfs && printf "PROD_%s\\n" LIVE_OK')
    await page.keyboard.press("Enter")
    await expect(term).toContainText("jj 0.39.0", { timeout: 45_000 })
    await expect(term).toContainText("PROD_LIVE_OK", { timeout: 10_000 })

    // 2b. Verify live Layer 1 CitC Hub (R2 ShBlobs + DO SQLite citc_kv) end-to-end on smithers.sh!
    const mintHubRes = await page.request.post("/api/hub/token", { data: {} })
    expect(mintHubRes.status()).toBe(200)
    const { token: hubToken } = (await mintHubRes.json()) as { token: string }
    expect(hubToken.startsWith("sh1.")).toBe(true)

    const prodBlobText = `smithers-citc-prod-e2e-${Date.now()}\n`
    const putBlobRes = await page.request.put("/api/hub/v1/blobs/auto", {
      headers: {
        authorization: `Bearer ${hubToken}`,
        "content-type": "application/octet-stream",
      },
      data: Buffer.from(prodBlobText),
    })
    expect(putBlobRes.status()).toBe(201)
    const { sha256: prodBlobSha } = (await putBlobRes.json()) as { sha256: string }
    expect(prodBlobSha).toHaveLength(64)

    const getBlobRes = await page.request.get(`/api/hub/v1/blobs/${prodBlobSha}`, {
      headers: { authorization: `Bearer ${hubToken}` },
    })
    expect(getBlobRes.status()).toBe(200)
    expect(getBlobRes.headers()["cache-control"]).toBe("private, no-store")
    expect((await getBlobRes.body()).toString("utf8")).toBe(prodBlobText)

    const batchRes = await page.request.post("/api/hub/v1/blobs/batch", {
      headers: { authorization: `Bearer ${hubToken}` },
      data: { sha256s: [prodBlobSha] },
    })
    expect(batchRes.status()).toBe(200)
    expect((await batchRes.body()).subarray(0, 4).toString("utf8")).toBe("BCH1")

    // 3. MCP / CLI pairing is covered with synthetic credentials in `credential-smoke.spec.ts`.

    expect(serverErrors).toEqual([])
    expect(errors).toEqual([])
    await ctx.close()
  })

  test("an explicitly added production repo opens with a writable fork", async ({ browser, baseURL }) => {
    const fixture = process.env["SH_E2E_REPOSITORY"]
    const sessionFile = resolveProdSessionFile()
    test.skip(!isProduction(baseURL) || !sessionFile, "Requires a production session")
    expect(fixture, "Set SH_E2E_REPOSITORY to an already-added disposable public repo").toBeTruthy()
    test.setTimeout(150_000)
    const parts = fixture!.split("/")
    expect(parts).toHaveLength(2)
    const repo = canonicalSlug(parts[0], parts[1])
    expect(repo, "use a canonical owner/repo name").toBe(fixture)

    const ctx = await browser.newContext({ baseURL: baseURL!, storageState: sessionFile! })
    try {
      const page = await ctx.newPage()
      const errors: string[] = []
      page.on("pageerror", error => errors.push(error.message))
      page.on("console", message => { if (message.type() === "error") errors.push(message.text()) })
      page.on("response", response => {
        if (response.status() >= 500) errors.push(`${response.status()} ${new URL(response.url()).pathname}`)
      })
      const admission = await page.request.get(`/api/repos/${repo}/admission`)
      expect(admission.status()).toBe(200)
      expect(await admission.json()).toEqual({ approved: true })
      const inventory = await page.request.get("/api/hub/v1/repos")
      expect(inventory.status()).toBe(200)
      const { repos } = await inventory.json() as { repos: { id: string; visibility: string }[] }
      expect(repos.some(entry => entry.id === repo && entry.visibility === "public"), "fixture is public in Hub").toBe(true)
      const source = await page.request.get(`/api/repos/${repo}/source`)
      expect(source.status()).toBe(200)
      expect(await source.json()).toMatchObject({ state: "ready", sourceCommitOid: expect.stringMatching(/^[a-f0-9]{40}$/) })
      await page.goto(`/${repo}`, { waitUntil: "networkidle" })
      await expect(page.locator(".sh-shell")).toBeVisible({ timeout: 15_000 })
      await expect(page.locator(".sh-section-title", { hasText: "live" })).toBeVisible({
        timeout: 15_000,
      })

      // Fork main and verify we become driver on the forked sandbox, then stop the fork to keep quota clean
      const [forkRes] = await Promise.all([
        page.waitForResponse(
          (res) => res.url().includes("/fork") && res.request().method() === "POST",
          { timeout: 15_000 },
        ),
        page.locator("button", { hasText: "Fork" }).click(),
      ])
      expect(forkRes.status()).toBe(201)
      const forkedPayload = (await forkRes.json()) as { sandbox: { id: string } }
      const sandboxPath = `/api/sandboxes/${encodeURIComponent(forkedPayload.sandbox.id)}`
      try {
        await expect(page).toHaveURL(new URL(`/${repo}/${forkedPayload.sandbox.id}`, baseURL!).href)
        await expect(page.locator(".sh-pill.driving")).toContainText("Driving", { timeout: 45_000 })
        await verifyMountedFork(page.request, new URL(sandboxPath + "/exec", baseURL!).href, repo!)
      } finally {
        const stop = await page.request.post(`${sandboxPath}/stop`)
        expect.soft(stop.status(), "fork stop response").toBe(200)
        if (stop.ok()) expect.soft(await stop.json()).toMatchObject({ sandbox: { status: "stopped" } })
      }
      expect(errors).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  test("full local terminal, multiplayer driver/viewer, fork, stacked changesets, and MCP flow", async ({
    browser,
    baseURL,
    request,
  }) => {
    test.skip(isProduction(baseURL), "Interactive dev sign-in E2E runs locally pre-deploy")

    await provisionDemoRepository(request)

    // --- Maintainer context ---
    const maintainerCtx = await browser.newContext(baseURL ? { baseURL } : {})
    const mPage = await maintainerCtx.newPage()
    const mErrors: Array<string> = []
    mPage.on("pageerror", (e) => mErrors.push(e.message))

    // Sign in as maintainer on /app -> empty sandbox connects and runs real shell command
    await mPage.goto("/app", { waitUntil: "networkidle" })
    await mPage.locator("a", { hasText: "Sign in (Maintainer)" }).click()
    await expect(mPage.locator(".sh-shell")).toBeVisible()
    await expect(mPage.locator(".sh-pill.driving")).toContainText("Driving")
    await expect(mPage.locator(".sh-section-title", { hasText: "live" })).toBeVisible()

    // Type a real command into the mounted terminal and see real shell output
    const term = mPage.locator(".sh-terminal-host pre")
    await term.click()
    await mPage.keyboard.type("echo E2E_TERMINAL_OK")
    await mPage.keyboard.press("Enter")
    await expect(term).toContainText("E2E_TERMINAL_OK")

    // Visit /smithersai/smithers -> main branch sandbox -> fork -> create changeset -> merge to main
    await mPage.goto("/smithersai/smithers", { waitUntil: "networkidle" })
    await expect(mPage.locator(".sh-item.active")).toContainText("main")
    await expect(mPage.locator(".sh-pill.driving")).toContainText("Driving")

    const forkResponse = mPage.waitForResponse(response =>
      response.request().method() === "POST" && new URL(response.url()).pathname.endsWith("/fork"))
    await mPage.locator("button", { hasText: "Fork" }).click()
    const fork = await (await forkResponse).json() as { sandbox: { id: string } }
    await expect(mPage.locator(".sh-item.active")).not.toContainText("main ★")

    await expect(mPage).toHaveURL(new URL(`/smithersai/smithers/${fork.sandbox.id}`, baseURL).href)
    const restored = mPage.waitForEvent("websocket", { predicate: ws => new URL(ws.url()).pathname === `/api/sandboxes/${fork.sandbox.id}/ws` })
    await mPage.reload()
    await restored
    await expect(mPage.locator(".sh-item.active")).not.toContainText("main ★")
    await expect(mPage.locator(".sh-section-title", { hasText: "live" })).toBeVisible()

    const storage = "/api/hub/v1"
    const repo = storage + "/repos/smithersai/smithers"
    const sandbox = await mPage.request.get(storage + "/sandboxes/" + fork.sandbox.id)
    expect(sandbox.status()).toBe(200)
    const { mounts: [mount] } = await sandbox.json()
    const file = { path: "browser-merge.txt", text: "landed by the browser maintainer" }
    const blob = await mPage.request.put(storage + "/blobs/auto", {
      data: Buffer.from(file.text), headers: { "content-type": "application/octet-stream" },
    })
    expect(blob.status()).toBe(201)
    const { sha256 } = await blob.json()
    const commit = await mPage.request.post(repo + "/commits", { data: {
      targetRef: mount.ref, expectedHeadCommitId: mount.baseCommitId,
      message: "Add the browser test file",
      delta: [{ op: "put", path: file.path, sha256, mode: 0o100644 }],
    } })
    expect(commit.status()).toBe(201)

    await mPage.locator("input.sh-input").fill("E2E stacked fix")
    await mPage.locator(".sh-section:has-text('Changesets') button", { hasText: "+" }).click()
    await expect(mPage.locator(".sh-cs-card")).toContainText("E2E stacked fix")
    await expect(mPage.locator(".sh-cs-card")).toContainText("open")

    await mPage.locator(".sh-cs-card button", { hasText: "Merge to main" }).click()
    await expect(mPage.locator(".sh-cs-card")).toContainText("merged")

    const ref = await mPage.request.get(repo + "/refs/main")
    expect(ref.status()).toBe(200)
    const { commitId } = await ref.json()
    const tree = await mPage.request.get(repo + "/commits/" + commitId + "/tree.json")
    expect(tree.status()).toBe(200)
    expect((await tree.json()).entries).toContainEqual(expect.objectContaining({ path: file.path, sha256 }))
    const landedFile = await mPage.request.get(storage + "/blobs/" + sha256)
    expect(await landedFile.text()).toBe(file.text)

    const stopped = await mPage.request.post(`/api/sandboxes/${fork.sandbox.id}/stop`)
    expect(stopped.ok()).toBe(true)
    const revisit = await maintainerCtx.newPage()
    const attemptedSockets: string[] = []
    revisit.on("websocket", (socket) => {
      if (new URL(socket.url()).pathname.startsWith("/api/sandboxes/")) attemptedSockets.push(socket.url())
    })
    await revisit.goto(`/smithersai/smithers/${fork.sandbox.id}`)
    await expect(revisit.getByText("Sandbox unavailable.", { exact: true })).toBeVisible()
    await expect(revisit.locator(".sh-terminal-host")).toHaveCount(0)
    expect(attemptedSockets).toEqual([])
    await revisit.close()

    // --- Non-maintainer context (multiplayer viewer on main + quota-limited fork + MCP token) ---
    const userCtx = await browser.newContext(baseURL ? { baseURL } : {})
    const uPage = await userCtx.newPage()

    await uPage.goto("/smithersai/smithers", { waitUntil: "networkidle" })
    await uPage.locator("a", { hasText: "Sign in (Non-maintainer)" }).click()
    await expect(uPage.locator(".sh-shell")).toBeVisible()
    await expect(uPage.locator(".sh-pill.viewing")).toContainText("Viewing")
    await expect(uPage.locator(".sh-muted", { hasText: "main is maintainer-only" })).toBeVisible()

    // Non-maintainer forks main -> becomes driver of their own fork & quota updates to 1/2
    await uPage.locator("button", { hasText: "Fork" }).click()
    await expect(uPage.locator(".sh-pill.driving")).toContainText("Driving")
    await expect(uPage.locator(".sh-footer")).toContainText("1/2 boxes")

    // Mint MCP / CLI token from the sidebar
    await uPage.locator("button", { hasText: "MCP / CLI" }).click()
    await expect(uPage.locator(".sh-mcp-box")).toContainText("/api/mcp")
    await expect(uPage.locator(".sh-mcp-box")).toContainText("smithers-sh attach")

    expect(mErrors).toEqual([])
    await maintainerCtx.close()
    await userCtx.close()
  })
})

test("the source directory works without scripts, including nested packages on mobile", async ({ browser, baseURL }) => {
  const page = await browser.newPage({ baseURL: baseURL!, javaScriptEnabled: false, viewport: { width: 360, height: 800 } })
  await page.goto("/")
  await page.getByRole("link", { name: "Open Source" }).click()
  await expect(page.getByRole("heading", { name: "Open Source" })).toBeVisible()
  const repo = page.locator('[data-source="smithers"]')
  const cli = page.locator('[data-source="smithers/packages/smithers"]')
  const flows = page.locator('[data-source="smithers/packages/smithers/flows"]')
  const engine = page.locator('[data-source="smithers/packages/smithers/flows/engine"]')
  await expect(repo.locator("td strong")).toHaveText(/^[\d,]+$/)
  await expect(page.locator('[data-source="vibelang"] td strong')).toHaveText(/^[\d,]+$/)
  await expect(page.locator('[data-source="claude-p"] td a')).toHaveAttribute("href", "https://www.npmjs.com/package/claude-p")
  await expect(page.locator('[data-source="home-fixture"], [data-source="socket-lib"]')).toHaveCount(0)
  await expect(cli).toBeHidden()
  for (const row of [repo, cli, flows]) {
    const toggle = row.locator("summary")
    await expect(toggle).toBeVisible()
    await toggle.focus()
    await page.keyboard.press("Enter")
  }
  await expect(engine).toBeVisible()
  await expect(engine.getByRole("link", { name: "@smthrs/engine", exact: true })).toHaveAttribute("href", /flows\/engine$/)
  await expect(engine.locator("td a")).toHaveAttribute("href", "https://www.npmjs.com/package/@smthrs/engine")
  await expect(page.locator('[data-source="zmux"]')).toBeVisible()
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
  }
  await repo.locator("summary").click()
  await expect(engine).toBeHidden()
  await page.close()
})
