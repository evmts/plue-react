import { randomUUID } from "node:crypto"
import { expect, test } from "@playwright/test"
import type { APIRequestContext, Page } from "@playwright/test"
import { provisionDemoRepository } from "./fixtures.ts"

type SandboxInventory = {
  id: string
  kind: string
  repo: { org: string; repo: string; defaultBranch: string } | null
  branch: string
  status: string
}
type HubInventory = { id: string; org: string; name: string }

const inventory = async (request: APIRequestContext) => {
  const [sandboxResponse, hubResponse] = await Promise.all([
    request.get("/api/sandboxes"),
    request.get("/api/hub/v1/repos"),
  ])
  expect(sandboxResponse.status(), "sandbox inventory must be readable").toBe(200)
  expect(hubResponse.status(), "CitC Hub inventory must be readable").toBe(200)
  const sandboxBody = await sandboxResponse.json() as { sandboxes: SandboxInventory[] }
  const hubBody = await hubResponse.json() as { repos: HubInventory[] }
  expect(Array.isArray(sandboxBody.sandboxes)).toBe(true)
  expect(Array.isArray(hubBody.repos)).toBe(true)
  return {
    // Ignore terminal leases/timestamps; inventory identity and lifecycle must not change.
    sandboxes: sandboxBody.sandboxes.map(({ id, kind, repo, branch, status }) =>
      ({ id, kind, repo, branch, status })).sort((a, b) => a.id.localeCompare(b.id)),
    repos: hubBody.repos.map(({ id, org, name }) => ({ id, org, name }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  }
}

const guardNavigation = async (page: Page, allowedApi: readonly string[]) => {
  const unexpected: string[] = []
  await page.route("**/*", (route) => {
    const { origin, pathname } = new URL(route.request().url())
    const method = route.request().method()
    // The production edge injects a performance beacon. Suppress its write during this navigation test.
    if (origin === "https://smithers.sh" && pathname === "/cdn-cgi/rum" && method === "POST")
      return route.fulfill({ status: 204 })
    const unexpectedApi = pathname.startsWith("/api/") && !allowedApi.includes(pathname)
    if (!["GET", "HEAD"].includes(method) || unexpectedApi) {
      unexpected.push(`${method} ${pathname}`)
      return route.abort()
    }
    return route.continue()
  })
  await page.routeWebSocket("**/*", (socket) => {
    unexpected.push(`WebSocket ${new URL(socket.url()).pathname}`)
    socket.close()
  })
  page.on("pageerror", (error) => unexpected.push(error.message))

  return unexpected
}

test("Host a repo lets a visitor choose a GitHub repository before requesting it", async ({ page }) => {
  const repo = `navigation-fixture/host-${randomUUID()}.js`
  const reservedName = `host-${randomUUID()}.js`
  const unexpected = await guardNavigation(page, [
    "/api/session", `/api/repos/${repo}/admission`, `/api/repos/docs/${reservedName}/admission`,
  ])
  await page.goto("/host")
  const field = page.getByRole("textbox", { name: "GitHub repository" })
  await expect(field).toBeVisible()
  await page.reload()
  await field.fill("https://example.org/owner/repo")
  await field.press("Enter")
  await expect(page.getByRole("alert")).toBeVisible()
  await field.fill(`https://github.com/${repo.toUpperCase()}.git`)
  await field.press("Enter")
  await expect(page).toHaveURL(url => url.pathname === "/" + repo)
  await expect(page.getByRole("button", { name: "Request to add repo", exact: true })).toBeVisible()
  await page.goBack()
  await field.fill(`docs/${reservedName}`)
  await page.getByRole("button", { name: "Continue" }).click()
  await expect(page).toHaveURL(url => url.pathname === `/app/repos/docs/${reservedName}`)
  const request = page.getByRole("button", { name: "Request to add repo", exact: true })
  await expect(request).toBeVisible()
  await page.reload()
  await expect(request).toBeVisible()
  expect(unexpected).toEqual([])
})

test("first visit and reload offer to request an unadded repo without writing", async ({ page }) => {
  const repo = `gh14-navigation/unadded-${randomUUID()}.js`
  const admissionPath = `/api/repos/${repo}/admission`
  const expectUnapproved = async () => {
    const admission = await page.request.get(admissionPath, { maxRedirects: 0 })
    expect(admission.status(), "public repository admission lookup").toBe(200)
    expect(await admission.json()).toEqual({ approved: false })
  }
  await expectUnapproved()

  const unexpected = await guardNavigation(page, ["/api/session", admissionPath])

  const expectRequestButton = async () => {
    await expect(page.getByRole("heading", { name: repo, exact: true })).toBeVisible()
    await expect(page.getByRole("button", { name: "Request to add repo", exact: true })).toBeVisible()
    await expect(page.locator(".sh-terminal-host, .sh-shell")).toHaveCount(0)
  }
  const document = await page.goto(`/${repo}`, { waitUntil: "networkidle" })
  expect(document?.status(), "repository URL must serve its page").toBe(200)
  await expectRequestButton()
  await page.reload({ waitUntil: "networkidle" })
  await expectRequestButton()
  await expectUnapproved()
  expect(unexpected).toEqual([])
})

test("dotted repository documents and missing static files have distinct responses", async ({ request }) => {
  const path = "/navigation-fixture/example.json"
  const id = randomUUID()
  const head = await request.head(path, { headers: { accept: "text/html", "x-smithers-request-id": id } })
  expect(head.status()).toBe(200)
  expect(head.headers()["content-type"]).toContain("text/html")
  expect(head.headers()["cache-control"]).toContain("no-store")
  expect(head.headers()["x-smithers-request-id"]).toBe(id)
  expect(await head.body()).toHaveLength(0)
  for (const headers of [
    { accept: "application/json" },
    { accept: "text/html;q=0, application/json" },
    { accept: "*/*", "sec-fetch-dest": "script" },
  ]) {
    const asset = await request.get(path, { headers })
    expect(asset.status()).toBe(404)
    expect(asset.headers()["content-type"]).not.toContain("text/html")
    expect(asset.headers()["cache-control"]).toContain("no-store")
  }
  const encoded = "/navigation-fixture/example%2Ejson"
  const encodedPage = await request.get(encoded, { headers: { accept: "Text/HTML" } })
  expect(encodedPage.status()).toBe(200)
  expect(encodedPage.headers()["content-type"]).toContain("text/html")
  const encodedScript = await request.head(encoded, { headers: { "sec-fetch-dest": "script" } })
  expect(encodedScript.status()).toBe(404)
  expect(encodedScript.headers().vary).toContain("Sec-Fetch-Dest")
  expect(await encodedScript.body()).toHaveLength(0)
  for (const missing of ["/assets/missing-build.js", "/docs/missing.js", "/missing-icon.svg", "/navigation-fixture/example/missing.js"]) {
    const asset = await request.get(missing, { headers: { accept: "text/html" } })
    expect(asset.status()).toBe(404)
  }
  const icon = await request.get("/icon.svg")
  expect(icon.status()).toBe(200)
  expect(icon.headers()["content-type"]).toContain("image/svg+xml")
})

test("GH-14: signed-in navigation and reload never add an unadded repository", async ({
  page,
  baseURL,
}, testInfo) => {
  // Keep resource and waitlist regression tests on the local app only.
  const local = baseURL && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
  test.skip(!local, "Local-only regression: never provision production resources")

  const suffix = randomUUID()
  const login = "will"
  const org = "gh14-navigation"
  const repo = `unadded-${suffix}`
  const repositoryPath = `/${org}/${repo}`

  // The real dev login sets this browser context's cookie. Do not visit /app:
  // its existing startup behavior would create an unrelated empty sandbox.
  const signIn = await page.request.get(
    `/auth/github?login=${login}&role=maintainer&returnTo=%2F`,
    { maxRedirects: 0 },
  )
  expect(signIn.status()).toBe(302)
  const session = await page.request.get("/api/session")
  expect(session.status()).toBe(200)
  expect(await session.json()).toMatchObject({
    authenticated: true,
    authMode: "dev",
    user: { login },
  })

  await provisionDemoRepository(page.request)

  // Seed a real approved workspace first; a route change must discard it.
  await page.goto("/smithersai/smithers")
  await expect(page.locator(".sh-item.active")).toContainText("main")
  await expect(page.locator(".sh-section-title", { hasText: "live" })).toBeVisible()
  const before = await inventory(page.request)
  expect(before.sandboxes.some((s) => s.repo?.org === org && s.repo.repo === repo)).toBe(false)
  expect(before.repos.some((r) => r.org === org && r.name === repo)).toBe(false)

  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))

  const sandboxRequests: string[] = []
  const sockets: string[] = []
  page.on("request", (request) => {
    if (new URL(request.url()).pathname.startsWith("/api/sandboxes")) sandboxRequests.push(request.method())
  })
  page.on("websocket", (socket) => sockets.push(socket.url()))

  // Exercise the browser router without replacing the loaded document/cache.
  await page.evaluate((url) => {
    history.pushState(null, "", url)
    dispatchEvent(new PopStateEvent("popstate"))
  }, repositoryPath)
  await expect(page).toHaveURL(new URL(repositoryPath, baseURL!).href)
  await expect(page.getByRole("button", { name: "Add repo", exact: true })).toBeVisible()
  await expect(page.locator(".sh-terminal-host, .sh-shell")).toHaveCount(0)
  const afterNavigation = await inventory(page.request)

  await page.reload()
  await expect(page).toHaveURL(new URL(repositoryPath, baseURL!).href)
  await expect(page.getByRole("button", { name: "Add repo", exact: true })).toBeVisible()
  await expect(page.locator(".sh-terminal-host, .sh-shell")).toHaveCount(0)
  const afterReload = await inventory(page.request)
  expect(errors, "navigation and reload must render without browser errors").toEqual([])

  await testInfo.attach("GH-14 inventories", {
    body: JSON.stringify({ before, afterNavigation, afterReload }, null, 2),
    contentType: "application/json",
  })

  expect(sandboxRequests, "unapproved routes must not read or open sandboxes").toEqual([])
  expect(sockets, "unapproved routes must not mount terminal sockets").toEqual([])
  expect(afterNavigation.sandboxes, "navigation must preserve sandbox inventory")
    .toEqual(before.sandboxes)
  expect(afterNavigation.repos, "navigation must preserve CitC Hub inventory")
    .toEqual(before.repos)
  expect(afterReload.sandboxes, "reload must preserve the original sandbox inventory")
    .toEqual(before.sandboxes)
  expect(afterReload.repos, "reload must preserve the original CitC Hub inventory")
    .toEqual(before.repos)

  // Approval remains sufficient for a visitor to open the existing repo; no
  // individual add request is inferred from the visitor's personal roster.
  const main = before.sandboxes.find((sandbox) => sandbox.repo?.org === "smithersai" &&
    sandbox.repo.repo === "smithers" && sandbox.branch === "main")!
  await page.goto(`/smithersai/smithers/${main.id}`)
  await expect(page.locator(".sh-item.active")).toContainText("main")
  await expect(page.locator(".sh-section-title", { hasText: "live" })).toBeVisible()
  await page.goto(`/SmithersAI/Smithers.git/${main.id}`)
  await expect(page.locator(".sh-item.active")).toContainText("main")
  await expect(page.locator(".sh-section-title", { hasText: "live" })).toBeVisible()
})


test("unapproved deep links stay gated and signed-out visitors can request with honest failure/retry", async ({ page, baseURL }) => {
  const local = baseURL && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
  test.skip(!local, "Local-only request regression")
  test.skip(process.env["E2E_WAITLIST_REAL_UPSTREAM"] === "1", "This case exercises the real local service's unavailable upstream")
  const repo = `unadded-${randomUUID()}`
  const sandboxRequests: string[] = []
  const submissions: unknown[] = []
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (path.startsWith("/api/sandboxes")) sandboxRequests.push(path)
    if (path === "/api/waitlist/join") submissions.push(request.postDataJSON())
  })
  await page.goto(`/gh14-navigation/${repo}/not-an-approved-sandbox`)
  const button = page.getByRole("button", { name: "Request to add repo", exact: true })
  await expect(button).toBeVisible()
  await expect(page.locator(".sh-terminal-host, .sh-shell")).toHaveCount(0)
  // Two clicks in one browser turn must submit once, even before HTTP settles.
  const failed = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/waitlist/join")
  await button.evaluate((node: HTMLButtonElement) => { node.click(); node.click() })
  expect((await failed).status()).toBe(503)
  await expect(page.getByRole("alert")).toHaveText("Request failed. Try again.")
  await expect(button).toBeEnabled()
  expect(submissions).toEqual([{ repoUrl: `https://github.com/gh14-navigation/${repo}` }])
  const retry = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/waitlist/join")
  await button.click()
  expect((await retry).status()).toBe(503)
  await expect(page.getByRole("alert")).toBeVisible()
  expect(submissions).toHaveLength(2)
  expect(sandboxRequests).toEqual([])
  await expect(page.getByRole("status")).toHaveCount(0)
})

test("a real repository request receipt preserves admission and duplicate position", async ({ page, baseURL }) => {
  const local = baseURL && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
  test.skip(!local || process.env["E2E_WAITLIST_REAL_UPSTREAM"] !== "1", "Requires local app connected to real disposable waitlist backend")
  const org = `gh14-${randomUUID().replaceAll("-", "")}`
  const repo = ".github"
  const url = `/${org}/.GitHub.git`
  await page.goto("/host")
  await page.getByRole("textbox", { name: "GitHub repository" }).fill(`https://github.com${url}`)
  await page.getByRole("button", { name: "Continue" }).click()
  await expect(page).toHaveURL(location => location.pathname === `/${org}/${repo}`)
  const submit = async () => {
    const response = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/waitlist/join")
    await page.getByRole("button", { name: "Request to add repo", exact: true }).click()
    const receipt = await response
    expect(receipt.ok()).toBe(true)
    const body = await receipt.json() as { status: string; repoUrl: string; position: number }
    expect(body).toMatchObject({ status: "submitted", repoUrl: `https://github.com/${org}/${repo}` })
    await expect(page.getByRole("status")).toHaveText(`Requested · #${body.position}`)
    await expect(page.getByRole("button", { name: "Request to add repo", exact: true })).toHaveCount(0)
    await expect(page.locator(".sh-terminal-host, .sh-shell")).toHaveCount(0)
    return body.position
  }
  const position = await submit()
  await page.goto(`/${org}/${repo}`)
  expect(await submit()).toBe(position)
  const admission = await page.request.get(`/api/repos/${org}/${repo}/admission`)
  expect(admission.status()).toBe(200)
  expect(await admission.json()).toEqual({ approved: false })
})


test("legacy workspace cache migrates to sidebar preference without mounting an unapproved terminal", async ({ page, baseURL }) => {
  const local = baseURL && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
  test.skip(!local, "Local-only storage migration")
  await page.goto("/")
  await page.evaluate(() => {
    localStorage.setItem("smithers.sh.local.v1", JSON.stringify({
      sidebarOpen: false,
      sandboxes: [{ id: "retired-terminal", repo: { org: "legacy", repo: "private" } }],
      changesets: [{ title: "retired changeset" }],
      lastSandboxId: "retired-terminal",
      updatedAt: 100,
    }))
    localStorage.removeItem("smithers.sh.preferences.v1")
  })
  await page.goto(`/gh14-navigation/cache-${randomUUID()}`)
  await expect(page.getByRole("button", { name: "Request to add repo", exact: true })).toBeVisible()
  await expect(page.locator(".sh-terminal-host, .sh-shell")).toHaveCount(0)
  expect(await page.evaluate(() => ({
    old: localStorage.getItem("smithers.sh.local.v1"),
    preferences: JSON.parse(localStorage.getItem("smithers.sh.preferences.v1")!),
  }))).toEqual({ old: null, preferences: { sidebarOpen: false } })
})

test("approved but unprovisioned repository requires an explicit Add even after reload", async ({ page, baseURL }) => {
  const local = baseURL && ["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname)
  test.skip(!local, "Local-only unprovisioned approval fixture")
  const login = await page.request.get("/auth/github?login=will&role=maintainer&returnTo=%2F", { maxRedirects: 0 })
  expect(login.status()).toBe(302)
  const before = await inventory(page.request)
  expect(before.repos.some((repo) => repo.org === "e2e" && repo.name === "awaiting-setup")).toBe(false)
  const admission = await page.request.get("/api/repos/e2e/awaiting-setup/admission")
  expect(await admission.json()).toEqual({ approved: true })
  const writes: string[] = []
  page.on("request", request => { if (request.method() === "POST") writes.push(new URL(request.url()).pathname) })
  await page.goto("/host")
  await page.getByRole("textbox", { name: "GitHub repository" }).fill("e2e/awaiting-setup")
  await page.getByRole("button", { name: "Continue" }).click()
  const add = page.getByRole("button", { name: "Add repo", exact: true })
  await expect(add).toBeEnabled()
  await page.reload()
  await expect(add).toBeEnabled()
  await expect(page.locator(".sh-terminal-host, .sh-shell")).toHaveCount(0)
  expect(writes).not.toContain("/api/repos/e2e/awaiting-setup/add")
  expect(writes).not.toContain("/api/repos/e2e/awaiting-setup/add/launch")
  expect(writes).not.toContain("/api/sandboxes/open")
  expect(await inventory(page.request)).toEqual(before)
})

test("scratch fork selection and reload reopen the same sandbox", async ({ page, baseURL }) => {
  test.skip(!baseURL || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(baseURL).hostname), "Uses local development sign-in")
  const rootOpened = page.waitForResponse(r => new URL(r.url()).pathname === "/api/sandboxes/open" && r.request().method() === "POST")
  await page.goto("/auth/github?login=scratch-route&returnTo=%2Fapp")
  const root = (await (await rootOpened).json()).sandbox
  await expect(page.locator(".sh-pill.driving")).toBeVisible()
  const forked = page.waitForResponse(r => new URL(r.url()).pathname === `/api/sandboxes/${root.id}/fork` && r.request().method() === "POST")
  await page.getByRole("button", { name: "Fork", exact: true }).click()
  const fork = (await (await forked).json()).sandbox
  const target = new URL(`/app/${fork.id}`, baseURL).href
  await expect(page).toHaveURL(target)
  const restored = page.waitForEvent("websocket", { predicate: ws => new URL(ws.url()).pathname === `/api/sandboxes/${fork.id}/ws` })
  await page.reload()
  await restored
  await expect(page.locator(".sh-pill.driving")).toBeVisible()
  await page.getByRole("button", { name: root.branch, exact: true }).click()
  await expect(page).toHaveURL(new URL(`/app/${root.id}`, baseURL).href)
  await page.goBack()
  await expect(page).toHaveURL(target)
  await expect(page.locator(".sh-item.active")).toContainText(fork.branch)
  const opens: string[] = []
  page.on("request", req => { if (new URL(req.url()).pathname === "/api/sandboxes/open") opens.push(req.method()) })
  await page.goto("/app/missing-sandbox")
  await expect(page.getByRole("alert")).toHaveText("Sandbox unavailable.")
  expect(opens).toEqual([])
})
