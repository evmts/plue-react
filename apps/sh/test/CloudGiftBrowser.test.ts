import { Effect } from "effect"
import { chromium, expect as see } from "@playwright/test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "vite"
import { expect, it } from "vitest"
import { fixture } from "./CloudGiftFixture.ts"

it("takes a person from sign-in to team redemption, a sponsored start and expiry", async () => {
  const t = await fixture()
  const cacheDir = await mkdtemp(join(tmpdir(), "sh-gift-"))
  const vite = await createServer({ configFile: false, root: join(import.meta.dirname, ".."), cacheDir,
    logLevel: "error", server: { host: "127.0.0.1", port: 0, hmr: false } })
  const browser = await chromium.launch()
  try {
    await vite.listen()
    const base = vite.resolvedUrls!.local[0]!
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, timezoneId: "America/Los_Angeles" })
    const errors: string[] = []
    page.on("pageerror", e => errors.push(e.message))
    const capture = async (name: string) => {
      if (process.env.SH_GIFT_SCREENSHOTS) await page.screenshot({ path: join(process.env.SH_GIFT_SCREENSHOTS, name + ".png"), fullPage: true })
    }
    let signedIn = false
    await page.route("**/*", async route => {
      const r = route.request()
      if (!r.url().startsWith(base)) return route.abort()
      const url = new URL(r.url())
      expect(r.url()).not.toContain(t.code)
      if (url.pathname.startsWith("/example/sdk/cloud-")) return route.fulfill({ body: "Synthetic workspace" })
      if (!url.pathname.startsWith("/api/")) return route.continue()
      if (url.pathname === "/api/sandboxes") return route.fulfill({ json: { sandboxes: [t.source] } })
      const headers = new Headers(r.headers())
      if (signedIn) headers.set("cookie", "person=alice")
      const res = await t.route(new Request(r.url(), { method: r.method(), headers, body: r.postData() }))
      return route.fulfill({ status: res.status, headers: Object.fromEntries(res.headers), body: await res.text() })
    })
    const url = base + "cloud?gift=1"
    await page.goto(url)
    await see(page.getByRole("link", { name: "Sign in with GitHub" })).toHaveAttribute("href", "/api/auth/sign-in?return=%2Fcloud%3Fgift%3D1")
    await capture("01-sign-in")
    signedIn = true
    await page.reload()
    const input = page.getByLabel("One-use gift code")
    await see(input).toHaveAttribute("type", "password")
    await capture("02-redeem")
    await input.fill("wrong")
    await input.press("Enter")
    await see(page.getByRole("status")).toContainText("Could not redeem")
    await see(input).toHaveValue("")
    await input.fill(t.code)
    await input.press("Enter")
    await see(page.getByText("Gift redeemed · Clock pending")).toBeVisible()
    await see(page.getByText(/No card · No automatic renewal/)).toBeVisible()
    await see(page.getByText("Pending", { exact: true })).toHaveCount(2)
    await see(page.getByRole("button", { name: "Start 15 min · Sponsored" })).toBeVisible()
    await see(page.getByRole("button", { name: "Confirm local agent checks work" })).toBeVisible()
    await see(page.getByRole("button", { name: "Confirm hosted GitHub checks work" })).toBeVisible()
    await capture("03-pending")
    await page.getByRole("button", { name: "Start 15 min · Sponsored" }).click()
    await page.waitForURL("**/example/sdk/cloud-*")
    const box = new URL(page.url()).pathname.split("/").pop()!
    await t.run(box, crypto.randomUUID())
    await Promise.all(t.work)
    // Advancing days while hosted GitHub checks are still pending must NOT start or expire the 30-day clock.
    t.advance(5 * 86400000)
    await Effect.runPromise(t.cloud.sweep())
    await page.goto(url)
    await see(page.getByText("Gift redeemed · Clock pending")).toBeVisible()
    await see(page.getByText("1 / 1 used")).toHaveCount(2)
    await see(page.getByText("Working", { exact: true })).toHaveCount(1)
    await see(page.getByText("Pending", { exact: true })).toHaveCount(1)
    await see(page.getByRole("button", { name: "Confirm local agent checks work" })).toHaveCount(0)
    await capture("04-usage")
    await page.getByRole("button", { name: "Confirm hosted GitHub checks work" }).click()
    await see(page.getByText("Gift active")).toBeVisible()
    await see(page.getByText(/^Ends /)).toBeVisible()
    await capture("05-active")
    t.advance(30 * 86400000)
    await Effect.runPromise(t.cloud.sweep())
    await page.setViewportSize({ width: 390, height: 844 })
    await page.reload()
    await see(page.getByText("Gift expired")).toBeVisible()
    await see(page.getByRole("button", { name: /Start|Add|Confirm/ })).toHaveCount(0)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390)
    await see(page.getByText("Cloud session")).toHaveCount(0)
    await capture("06-expired")
    expect(errors).toEqual([])
    expect(t.wallet).toEqual([])
  } finally {
    await browser.close()
    await vite.close()
    await rm(cacheDir, { recursive: true, force: true })
    t.db.close()
  }
}, 60000)
