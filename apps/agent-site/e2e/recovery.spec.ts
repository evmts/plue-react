import type { Browser } from "@playwright/test"
import { DEMO_LIMITS } from "../src/limits.ts"
import { runWorker, startAndBreak } from "./faults.ts"
import { expect, test } from "./fixtures.ts"
import { Playground } from "./playground.ts"

/** The worker script's path, learned from a run in a separate visit. */
const workerPath = async (browser: Browser, origin: string): Promise<string> => {
  const context = await browser.newContext()
  const playground = new Playground(await context.newPage())
  await playground.page.goto(origin)
  await playground.start.click()
  const path = new URL((await runWorker(playground)).url()).pathname
  await context.close()
  return path
}

test.describe("a demo run that ends early", () => {
  test("stops in the middle and runs again", async ({ page, playground }) => {
    await startAndBreak(playground, "hang")
    await playground.button("Stop").click()
    await playground.expectState("cancelled")
    await expect(playground.alert).toHaveCount(0)
    await expect(playground.button("Stop")).toHaveCount(0)
    await expect.poll(() => page.workers().length, { message: "the stopped run's worker is gone" }).toBe(0)
    await playground.complete()
  })

  test("says so when its worker crashes, and runs again", async ({ playground, watch }) => {
    watch.allowProblem(/injected crash/)
    await startAndBreak(playground, "crash")
    await playground.expectState("failed")
    await playground.expectFailure("agent_failed")
    await expect(playground.button("Stop")).toHaveCount(0)
    await playground.complete()
  })

  test("runs even if the worker that loaded with the page has died", async ({ playground, watch }) => {
    watch.allowProblem(/injected crash/)
    const waiting = await runWorker(playground)
    await waiting.evaluate(() => {
      setTimeout(() => {
        throw new Error("injected crash")
      })
    })
    await expect.poll(() => playground.page.workers().length, { message: "the dead worker is gone" }).toBe(0)
    await playground.expectState("idle")
    await expect(playground.alert).toHaveCount(0)
    await playground.complete()
  })

  test("reaches its time limit when its worker hangs, and runs again", async ({ page, playground }) => {
    test.setTimeout(DEMO_LIMITS.wallMs + 30_000)
    const started = Date.now()
    await startAndBreak(playground, "hang")
    await playground.expectState("failed", DEMO_LIMITS.wallMs + 5_000)
    expect(Date.now() - started).toBeGreaterThanOrEqual(DEMO_LIMITS.wallMs - 1_000)
    await playground.expectFailure("limit_time")
    await expect.poll(() => page.workers().length, { message: "the timed-out run's worker is gone" }).toBe(0)
    await playground.complete()
  })

  test("starts clean after a reload in the middle of it", async ({ page, playground }) => {
    await startAndBreak(playground, "hang")
    await page.reload()
    await playground.expectState("idle")
    await expect(playground.alert).toHaveCount(0)
    await playground.complete()
  })
})

test.describe("a worker script that doesn't arrive", () => {
  for (const [name, fault, report] of [
    ["the connection fails", "abort", /ERR_FAILED/],
    ["a newer deployment removed the file", "missing", /404/],
  ] as const) {
    test(`says so when ${name}, and runs once it is back`, async ({ page, browser, origin, watch }) => {
      const path = await workerPath(browser, origin)
      watch.allowProblem(report)
      // Routed before the page opens, so a copy fetched ahead of the run is refused as well.
      const url = `**${path}`
      await page.route(url, (route) => fault === "abort" ? route.abort() : route.fulfill({ status: 404 }))
      await page.goto(origin)
      const playground = new Playground(page)
      await playground.start.click()
      await playground.expectState("failed")
      await playground.expectFailure("unavailable")
      await page.unroute(url)
      await playground.complete()
    })
  }
})

test.describe("one visitor, several places", () => {
  test("runs in two tabs at once, and a stop in one leaves the other alone", async ({ context, origin, playground }) => {
    const second = new Playground(await context.newPage())
    await second.page.goto(origin)
    await startAndBreak(playground, "hang")
    await second.complete()
    await playground.expectState("running")
    await startAndBreak(second, "hang")
    await second.button("Stop").click()
    await second.expectState("cancelled")
    await playground.expectState("running")
    await playground.button("Stop").click()
    await playground.expectState("cancelled")
    await playground.complete()
  })

  test("is ready again after the back and forward buttons", async ({ page, playground }) => {
    await startAndBreak(playground, "hang")
    await page.goto("about:blank")
    await page.goBack()
    await playground.expectState("idle")
    await playground.complete()
    await page.goForward()
    await page.goBack()
    await playground.expectState("idle")
    await expect(playground.alert).toHaveCount(0)
    await playground.complete()
  })
})

test.describe("a poor connection", () => {
  test("loads and runs over a slow one", async ({ page, server }) => {
    test.setTimeout(120_000)
    server.slow({ latencyMs: 600, bytesPerSecond: 200_000 })
    await page.goto(server.origin)
    const playground = new Playground(page)
    await playground.start.click()
    await expect(playground.region).toHaveAttribute("data-state", /^(running|done)$/)
    await playground.expectState("done", 60_000)
    await expect(playground.alert).toHaveCount(0)
  })

  test("runs with the network gone once the page has loaded", async ({ context, page, playground, server }) => {
    await page.waitForLoadState("networkidle")
    await context.setOffline(true)
    await server.stop()
    await playground.complete()
    await playground.complete()
  })
})
