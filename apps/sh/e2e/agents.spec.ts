import { expect, test } from "@playwright/test"
import { resolve } from "node:path"

test.beforeEach(({ baseURL }) => test.skip(!baseURL?.includes("127.0.0.1"), "Uses only locally built pages and synthetic accounts"))

test("sign-in preserves the agent destination and a disconnected model cannot start tasks", async ({ page }) => {
  await page.route("**/api/session", route => route.fulfill({ json: { user: null } }))
  await page.goto("/agents")
  await expect(page.getByRole("link", { name: "Sign in with GitHub" })).toHaveAttribute("href", "/auth/github?returnTo=%2Fagents")
  await expect(page.locator("#workspace")).toBeHidden()
  await page.route("**/api/session", route => route.fulfill({ json: { user: { id: "gh:one", login: "one" } } }))
  await page.route("**/api/me/agent", route => route.fulfill({ status: 409, json: { code: "connect" } }))
  await page.reload()
  await expect(page.locator("#setup")).toBeVisible()
  await expect(page.locator("#run")).toBeDisabled()
  await expect(page.locator("#setup a")).toHaveAttribute("href", "/docs/settings/")
})

test("a saved profile plans an editable workflow through a separate origin without sharing instructions", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 360, height: 790 } })
  const starts: Array<{ user: string; id: string; input: unknown }> = []
  let login = "one"
  const root = resolve(import.meta.dirname, "..")
  await context.route("**/*", async route => {
    const request = route.request()
    const { origin, pathname } = new URL(request.url())
    if (origin === "https://flows.smithers.sh" && /^\/[\w.-]*$/.test(pathname)) {
      return route.fulfill({ path: resolve(root, "../patterns-site/site", pathname.slice(1) || "index.html") })
    }
    if (origin !== "https://smithers.sh") return route.abort()
    if (pathname === "/api/session") return route.fulfill({ json: { user: { id: "gh:" + login, login } } })
    if (pathname === "/api/me/agent") {
      const data = request.postDataJSON()
      if (data.op === "status") return route.fulfill({ json: { connected: true } })
      if (data.op === "start") {
        starts.push(data)
        return route.fulfill({ status: 202, json: { state: "starting" } })
      }
      expect(data.id).toBe(starts.at(-1)?.id)
      return route.fulfill({ json: { state: "completed", answer: "Agent: Read the diff\nApproval: Confirm release\nOutput: Write notes" } })
    }
    if (pathname.startsWith("/assets/") || pathname === "/agents") {
      return route.fulfill({ path: resolve(root, "dist", pathname === "/agents" ? "agents.html" : pathname.slice(1)) })
    }
    return route.abort()
  })
  const page = await context.newPage()
  await page.goto("https://smithers.sh/agents")
  await page.locator("#settings summary").click()
  await page.locator("#name").fill("Release editor")
  await page.locator("#instructions").fill("Private profile instructions")
  await page.locator("#style").selectOption("detailed")
  await page.locator("#save").click()
  await expect(page.getByRole("status")).toContainText("saved")
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
  await page.setViewportSize({ width: 1250, height: 820 })
  await page.goto("https://flows.smithers.sh/")
  await page.getByRole("dialog").getByRole("button", { name: "Explore this sample" }).click()
  await page.locator('[data-action="generate"]:visible').first().click()
  await page.locator("#description").fill("On a push to main, prepare a release")
  const [popup] = await Promise.all([page.waitForEvent("popup"), page.locator("#use-cloud-agent").click()])
  await expect(popup.locator("#task")).toHaveValue("On a push to main, prepare a release")
  await expect(popup.locator("#profiles option:checked")).toHaveText("Release editor")
  expect(starts).toEqual([])
  await popup.locator("#run").click()
  await expect(popup.locator("#send")).toBeVisible()
  expect(starts).toHaveLength(1)
  expect(starts[0]).toMatchObject({ user: "gh:one", input: { mode: "workflow", style: "detailed", instructions: "Private profile instructions" } })
  await popup.locator("#send").click()
  await expect(page.locator("#proposal")).toContainText("Confirm release")
  await page.locator("#use-draft").click()
  await expect(page.locator("#world")).toContainText("Read the diff")
  const draft = await page.evaluate(() => localStorage.getItem("smithers.patterns.draft.v1"))
  expect(draft).toContain("Write notes")
  expect(draft).not.toContain("Private profile")
  expect(draft).not.toContain("gh:one")
  await page.locator('[data-action="undo"]:visible').first().click()
  await expect(page.locator("#world")).not.toContainText("Confirm release")
  login = "two"
  await page.goto("https://smithers.sh/agents")
  await expect(page.locator("#profiles option:checked")).toHaveText("Assistant")
  await expect(page.locator("#instructions")).toHaveValue("")
  await context.close()
})

test("first connection binds the signed-in account and never saves a key with a profile or runs a task", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 })
  await page.route("**/api/session", route => route.fulfill({ json: { user: { id: "gh:one", login: "one" } } }))
  let wrote = false
  let checks = 0
  const fixture = "fixture-only-not-a-provider-key"
  await page.route("**/api/me/agent", route => {
    expect(route.request().headers()["x-smithers-device-person"]).toBe("one")
    expect(route.request().postDataJSON()).toEqual({ op: "status", user: "gh:one" })
    if (!wrote || ++checks === 1) return route.fulfill({ status: 409, json: { code: "connect" } })
    return route.fulfill({ json: { connected: true } })
  })
  await page.route("**/api/me/agent/connect", route => {
    expect(route.request().headers()["x-smithers-device-person"]).toBe("one")
    expect(route.request().postDataJSON()).toEqual({ provider: "anthropic", model: "custom", key: fixture })
    expect(wrote).toBe(false)
    wrote = true
    return route.fulfill({ status: 202, json: {} })
  })
  await page.goto("/agents")
  await expect(page.locator("#setup")).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  await page.getByLabel("Provider", { exact: true }).selectOption("anthropic")
  await page.getByLabel("Model ID").fill("custom")
  const key = page.getByLabel("API key", { exact: true })
  await expect(key).toHaveAttribute("type", "password")
  await key.fill(fixture)
  await key.press("Enter")
  await expect(page.locator("#run")).toBeEnabled()
  await expect(page.locator("#task")).toBeFocused()
  await expect(key).toHaveValue("")
  await expect(page.locator("#setup")).toBeHidden()
  await page.locator("#settings summary").click()
  await page.locator("#save").click()
  await expect(page.getByRole("status")).toContainText("Agent saved")
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.body.innerText]))).not.toContain(fixture)
  expect(checks).toBe(2)
})

test("a concurrent connection remains untouched and switching accounts clears setup before submit", async ({ page }) => {
  let account = "one"
  let attempts = 0
  await page.route("**/api/session", route => route.fulfill({ json: { user: { id: "gh:" + account, login: account } } }))
  await page.route("**/api/me/agent", route => route.fulfill({ status: 409, json: { code: "connect" } }))
  await page.route("**/api/me/agent/connect", route => {
    attempts++
    return route.fulfill({ status: 409, json: { code: "stale" } })
  })
  await page.goto("/agents")
  await page.locator("#api-key").fill("local-fixture")
  await page.locator("#connect").click()
  await expect(page.getByRole("status")).toContainText("already have saved connections")
  await expect(page.locator("#api-key")).toHaveValue("")
  await expect(page.locator("#run")).toBeDisabled()
  await page.locator("#api-key").fill("other-fixture")
  account = "two"
  await page.locator("#connect").click()
  await expect(page.locator("#setup")).toBeHidden()
  await expect(page.locator("#workspace")).toBeHidden()
  await expect(page.locator("#api-key")).toHaveValue("")
  expect(attempts).toBe(1)
})
