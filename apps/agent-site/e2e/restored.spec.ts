import type { Page } from "@playwright/test"
import { startAndBreak } from "./faults.ts"
import { expect, test } from "./fixtures.ts"
import { Playground } from "./playground.ts"

// Chrome keeps a page a visitor leaves in memory and shows it again, as it was, when they come back. Playwright turns
// that off, so these tests turn it on again: elsewhere in this suite, "back" loads the page anew.
test.use({ launchOptions: async ({ launchOptions }, use) => use({ ...launchOptions, ignoreDefaultArgs: ["--disable-back-forward-cache"] }) })

const RESTORED = "agentSiteRestored"

/** Leaves for a page of another origin and comes back to the one Chrome kept. */
const leaveAndReturn = async (page: Page): Promise<void> => {
  await page.evaluate((name) => {
    addEventListener("pageshow", (event) => {
      Reflect.set(window, name, event.persisted)
    })
  }, RESTORED)
  const { origin } = new URL(page.url())
  await page.goto("data:text/html,<title>elsewhere</title>")
  await expect(page).toHaveTitle("elsewhere")
  // `goBack` waits for a load, which a kept page never has.
  await page.evaluate(() => history.back())
  await expect(page).toHaveURL(`${origin}/`)
  await expect.poll(() => page.evaluate((name) => Reflect.get(window, name), RESTORED).catch(() => undefined), { message: "Chrome kept the page" }).toBe(true)
}

test.describe("a page Chrome kept while the visitor was away", () => {
  test("still has its demo run, which stops and runs again", async ({ page, playground }) => {
    await startAndBreak(playground, "hang")
    await leaveAndReturn(page)
    await playground.expectState("running")
    await playground.button("Stop").click()
    await playground.expectState("cancelled")
    await playground.complete()
  })

  test("says that its agent's connection closed, and pairs again", async ({ page, playground, startBridge, watch }) => {
    watch.allowProblem(/Page entered Back-Forward Cache/)
    const bridge = await startBridge()
    await playground.pair((await bridge.offer()).typed)
    await playground.expectConnected()
    await leaveAndReturn(page)
    await playground.expectFailure("bridge_lost")
    await playground.pair((await bridge.offer(1)).typed)
    await playground.expectConnected()
    await playground.message.fill("hello again")
    await playground.complete()
    await expect(new Playground(page).log).toContainText("hello again.")
  })
})
