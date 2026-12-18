import { expect, test } from "@playwright/test"

if (process.env.SH_CLOUD_SALES === "enabled") test("pricing is public, quoted in the HTML and adjustable without an account or purchase", async ({ page, baseURL }) => {
  const requests: string[] = []
  page.on("request", req => {
    const url = new URL(req.url())
    if (url.origin !== new URL(baseURL!).origin || url.pathname.startsWith("/api/")) requests.push(req.url())
  })
  const response = await page.goto("/pricing")
  const html = await response!.text()
  expect(html).toContain("<title>Smithers Cloud pricing · $0.006 per minute</title>")
  const rate = /\$0\.006 per minute, billed by the second/
  await expect(page.locator('meta[name="description"]')).toHaveAttribute("content", rate)
  await expect(page.locator('meta[property="og:description"]')).toHaveAttribute("content", rate)
  expect(html).toContain("$10, $25, or $50")
  expect(html).not.toContain("{{")
  expect(html).toContain('id="used">$0.06')
  await expect(page.getByText(/Paid forks require an enabled account/)).toBeVisible()
  const slider = page.getByRole("slider", { name: "Stop after", exact: true })
  await expect(page.locator('[aria-live="polite"]')).toHaveText("Compute cost$0.06")
  const verify = async (hold: string, cost: string, credit: string) => {
    await expect(page.locator("#held")).toHaveText(hold)
    await expect(page.locator("#used")).toHaveText(cost)
    await expect(page.locator("#returned")).toHaveText(credit)
  }
  await verify("$0.09", "$0.06", "$0.03")
  await slider.press("Home")
  await verify("$0.09", "$0.00", "$0.09")
  await slider.press("ArrowRight")
  await expect(slider).toHaveAttribute("aria-valuetext", "1 minute")
  await verify("$0.09", "$0.006", "$0.084")
  await page.getByRole("radio", { name: /60 min/ }).check()
  await verify("$0.36", "$0.006", "$0.354")
  await slider.press("End")
  await verify("$0.36", "$0.36", "$0.00")
  await page.getByRole("radio", { name: /15 min/ }).check()
  await expect(slider).toHaveValue("15")
  await verify("$0.09", "$0.09", "$0.00")
  await page.getByRole("radio", { name: /60 min/ }).check()
  await expect(slider).toHaveValue("60")
  await verify("$0.36", "$0.36", "$0.00")
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 760 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
  }
  await slider.press("ArrowLeft")
  await expect(slider).toHaveCSS("outline-style", "solid")
  const action = page.getByRole("link", { name: "Check Cloud access" })
  await action.hover()
  await expect(action.locator("span")).toHaveCSS("transform", "none")
  await page.getByText("Do I pay for each agent or check?").click()
  await expect(page.getByText(/One fork has one clock/)).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  expect(requests).toEqual([])
})

if (process.env.SH_CLOUD_SALES === "enabled") test("the homepage and Cloud link to pricing and retain a selected workspace", async ({ page }) => {
  await page.goto("/", { waitUntil: "networkidle" })
  await page.getByRole("link", { name: "Pricing" }).click()
  await expect(page.getByRole("heading", { name: "Smithers Cloud pricing" })).toBeVisible()
  await page.route("**/api/billing/account", route => route.fulfill({ status: 401 }))
  await page.goto("/cloud?source=sb-1")
  await page.getByRole("link", { name: "Pricing and cost calculator" }).click()
  await expect(page.getByRole("link", { name: "Check Cloud access" })).toHaveAttribute("href", "/cloud?source=sb-1")
  await page.getByRole("link", { name: "Check Cloud access" }).click()
  await expect(page).toHaveURL(/\/cloud\?source=sb-1$/)
})

if (process.env.SH_CLOUD_SALES === "enabled") test.describe("pricing without JavaScript", () => {
  test.use({ javaScriptEnabled: false })

  test("local and Cloud rates, links and a worked example are readable before scripts load", async ({ page }) => {
    await page.goto("/pricing")
    const local = page.getByRole("heading", { name: "Local", exact: true })
    const cloud = page.getByRole("heading", { name: "Smithers Cloud", exact: true })
    await expect(local).toBeVisible()
    await expect(cloud).toBeVisible()
    const cloudCard = page.locator(".rate").filter({ has: cloud })
    const localCard = page.locator(".rate").filter({ has: local })
    await expect(cloudCard.getByText("$0.006 / min", { exact: true })).toBeVisible()
    await expect(cloudCard.getByText("Billed by the second", { exact: true })).toBeVisible()
    await expect(localCard.getByText("$0 / min", { exact: true })).toBeVisible()
    await expect(page.getByRole("link", { name: "Run locally" })).toHaveAttribute(
      "href", "https://ci.smithers.sh/docs/getting-started/affected",
    )
    await expect(page.getByRole("link", { name: "Check Cloud access" })).toHaveAttribute("href", "/cloud")
    await expect(page.getByText(/Example for a 15-minute limit/)).toBeVisible()
    await expect(page.locator("#used")).toHaveText("$0.06")
    await expect(page.getByRole("slider")).toHaveCount(0)
    const top = (heading: typeof local) => heading.evaluate(node => node.getBoundingClientRect().top)
    expect(await top(local)).toBeCloseTo(await top(cloud), 0)
    await page.setViewportSize({ width: 320, height: 760 })
    expect(await top(cloud)).toBeLessThan(await top(local))
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  })
})

if (process.env.SH_CLOUD_SALES !== "enabled") {
  test("the homepage and Cloud offer invitations alone", async ({ page }) => {
    await page.goto("/", { waitUntil: "networkidle" })
    await page.getByRole("link", { name: "Waitlist" }).click()
    await expect(page.getByRole("heading", { name: "Smithers Cloud waitlist" })).toBeVisible()
    await page.route("**/api/cloud", route => route.fulfill({ status: 401 }))
    await page.goto("/cloud?source=sb-1")
    await expect(page.getByRole("link", { name: "Join the waitlist" })).toHaveAttribute("href", "https://ci.smithers.sh/invite")
    await expect(page.getByRole("link", { name: "Refunds" })).toHaveAttribute("href", "/refunds/")
    await expect(page.locator("body")).not.toContainText(/\$\d|checkout|add credit|start a cloud fork/i)
  })

  test.describe("private waitlist without JavaScript", () => {
    test.use({ javaScriptEnabled: false })
    test("publishes no paid offers in the document or its metadata", async ({ page }) => {
      const html = await (await page.goto("/pricing"))!.text()
      expect(html).not.toMatch(/\$\d|checkout|\{\{|billed by|credit packs|per minute/i)
      await expect(page).toHaveTitle("Smithers Cloud waitlist")
      const invite = page.getByRole("link", { name: "Join the waitlist" })
      await expect(invite).toHaveAttribute("href", "https://ci.smithers.sh/invite")
      await expect(page.getByRole("link", { name: "Try the local benchmark" })).toHaveAttribute("href", "https://ci.smithers.sh/docs/getting-started/quickstart")
      for (const width of [1440, 390, 320]) {
        await page.setViewportSize({ width, height: 760 })
        await page.emulateMedia({ colorScheme: width === 390 ? "dark" : "light" })
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
        await expect(invite).toBeVisible()
      }
      await invite.focus()
      await expect(invite).toHaveCSS("outline-style", "solid")
    })
  })
}
