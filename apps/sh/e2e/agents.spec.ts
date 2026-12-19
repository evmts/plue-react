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
    if (origin === "https://patterns.smithers.sh" && /^\/[\w.-]*$/.test(pathname)) {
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
  await page.goto("https://patterns.smithers.sh/")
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
