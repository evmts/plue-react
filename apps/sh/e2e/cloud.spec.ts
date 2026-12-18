import { expect, test } from "@playwright/test"

if (process.env.SH_CLOUD_SALES === "enabled") test("shows the cap before spending, retains the start key on retry and rejects off-site checkout", async ({ page }) => {
  const attempts: string[] = []
  await page.route("**/api/**", async route => {
    const req = route.request()
    switch (new URL(req.url()).pathname) {
      case "/api/billing/account":
        return route.fulfill({ json: { balanceMicroUsd: 10_000_000, minAdmitMicroUsd: 90_000,
          packs: [{ id: "pack_10", label: "$10" }], stripeConfigured: true, ledger: [] } })
      case "/api/billing/checkout":
        return route.fulfill({ json: { url: "https://checkout.stripe.com.example.org" } })
      case "/api/cloud":
        if (req.method() === "GET") return route.fulfill({ json: { sessions: [] } })
        expect(req.headers()["x-smithers-source"]).toBe("sb-1")
        expect(req.headers()["x-smithers-seconds"]).toBe("900")
        expect(req.headers()["x-smithers-hourly-micro-usd"]).toBe("360000")
        attempts.push(req.headers()["idempotency-key"]!)
        return route.fulfill({ status: 402, json: {} })
      case "/api/sandboxes":
        return route.fulfill({ json: { sandboxes: [{ id: "sb-1", branch: "main", status: "ready" }] } })
      default: return route.abort()
    }
  })
  await page.goto("/cloud?source=sb-1")
  await expect(page.getByText("$0.006 / min", { exact: true })).toBeVisible()
  await expect(page.getByText("$10.00")).toBeVisible()
  const start = page.getByRole("button", { name: "Start 15 min · $0.09 max" })
  await expect(page.getByText(/2.25 vCPUs · 8 GiB memory · 16 GB disk/)).toBeVisible()
  await expect(page.getByRole("button", { name: "Start 60 min · $0.36 max" })).toBeEnabled()
  await expect(start).toBeEnabled()
  expect(attempts).toHaveLength(0)
  await start.click()
  await expect(page.getByRole("status")).toHaveText("Add credit to start.")
  await start.click()
  await expect(page.getByRole("status")).toHaveText("Add credit to start.")
  expect(attempts).toHaveLength(2)
  expect(attempts[0]).toBeTruthy()
  expect(attempts[1]).toBe(attempts[0])
  await page.getByRole("button", { name: "Add $10" }).click()
  await expect(page.getByRole("status")).toContainText("Request interrupted")
  await expect(page).toHaveURL(/\/cloud\?source=sb-1$/)
})

test("stop is explicit and a returning user can see a running fork", async ({ page }) => {
  let stopped = false
  await page.route("**/api/**", async route => {
    const req = route.request()
    if (req.url().endsWith("/stop")) {
      stopped = req.method() === "POST"
      return route.fulfill({ json: {} })
    }
    if (req.url().endsWith("/account")) return route.fulfill({ json: { balanceMicroUsd: 0, packs: [], ledger: [] } })
    const box = { id: "cloud-id", branch: "review", status: "ready", repo: { org: "demo", repo: "app" } }
    if (req.url().endsWith("/sandboxes")) return route.fulfill({ json: { sandboxes: [box] } })
    return route.fulfill({ json: { sessions: stopped ? [] : [{ id: box.id, phase: "running", until: Date.now() + 30000 }] } })
  })
  await page.goto("/cloud")
  await expect(page).toHaveURL(/\/cloud$/)
  await expect(page.getByText("Open terminal")).toHaveAttribute("href", "/demo/app/cloud-id")
  expect(stopped).toBe(false)
  await page.getByRole("button", { name: "Stop session" }).click()
  await expect.poll(() => stopped).toBe(true)
  await expect(page.getByText("Open terminal")).toHaveCount(0)
})
