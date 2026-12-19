// 3rd-party contributor onboarding, prepaid cloud compute credits, and one-click forks (decision 0175).
import { expect, test as devicesTest } from "./devices"
import { step, test } from "./fixtures"
import { requires } from "./target"

test("landing page clearly explains the three contributor paths (BYOA free, Fork & maintain, Cloud sandboxes)", async ({ page }) => {
  await step("Open /: the three contributor paths are visible above the fold", async () => {
    await page.goto("/")
    const paths = page.getByRole("region", { name: "Ways to contribute" })
    await expect(paths).toBeVisible({ timeout: 30_000 })
    await expect(paths.getByRole("heading", { name: "Bring your own agent" })).toBeVisible()
    await expect(paths.getByText("Free", { exact: true })).toBeVisible()
    await expect(paths.getByRole("heading", { name: "Fork & maintain" })).toBeVisible()
    await expect(paths.getByRole("heading", { name: "Cloud sandboxes" })).toBeVisible()
    await expect(paths.getByText("~$0.15/hr", { exact: false })).toBeVisible()
  })
})

test("settings keeps the ledger available without selling prepaid packs", async ({ page }) => {
  await step("Open /app/settings: Cloud compute & credits section loads from /api/billing/account", async () => {
    await page.goto("/app/settings")
    const billing = page.getByRole("region", { name: "Cloud compute credits" })
    await expect(billing).toBeVisible({ timeout: 30_000 })
    await expect(billing.getByRole("heading", { name: "Cloud compute & credits" })).toBeVisible()
    await expect(billing.getByText("Use your own agent locally for free", { exact: false })).toBeVisible()
    const refresh = billing.getByRole("button", { name: "Refresh", exact: true })
    await expect(refresh).toBeEnabled()
    const mode = await page.evaluate(() =>
      document.documentElement.dataset.theme ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"))
    await expect(billing).toHaveAttribute("data-theme", mode)
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === "/api/billing/account")
    await refresh.press("Enter")
    const accountRes = await refreshed
    await expect(refresh).toBeEnabled()
    expect(accountRes.status()).toBe(200)
    expect(await accountRes.json()).toMatchObject({ salesEnabled: false, stripeConfigured: false, packs: [], rates: [] })
    await expect(billing.locator(".billing-rates, .billing-packs, .billing-grant-form")).toHaveCount(0)
  })
})

devicesTest("non-member contributor sees fork and local agent onboarding on /app and Fork button on read-only repos", async ({ devices }) => {
  requires("devPeople")
  devicesTest.setTimeout(120_000)
  const [contrib] = await devices.openAs(`reader-${devices.word}`, "Contributor")
  const page = contrib.page

  await step("On /app: contributors can browse, fork and connect an agent for free", async () => {
    await page.goto("/app")
    await contrib.ready()
    const options = page.locator(".first-run-contributor")
    await expect(options).toBeVisible({ timeout: 30_000 })
    await expect(options.getByRole("link", { name: "smithersai/smithers" })).toBeVisible()
    await expect(options.getByRole("link", { name: "Connect your agent (Free)" })).toBeVisible()
    await expect(options.getByRole("link", { name: "Add cloud credits" })).toHaveCount(0)
  })

  await step("On /app/settings: non-member has no paid compute access", async () => {
    const res = await page.request.get("/api/billing/account")
    expect(res.status()).toBe(200)
    expect(await res.json()).toMatchObject({
      isDeploymentMember: false,
      computeAccess: "none",
      balanceMicroUsd: 0,
    })
  })
})
