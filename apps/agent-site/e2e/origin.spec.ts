import type { BrowserContext } from "@playwright/test"
import { SITE } from "./bridge.ts"
import { expect, test } from "./fixtures.ts"
import { Playground } from "./playground.ts"

// Everything here runs on the origin visitors use, which no other test can: a page from 127.0.0.1 may always reach
// 127.0.0.1, while Chrome asks before a page from the internet may. DNS and TLS are the only parts replaced: the browser
// asks for https://agent.smithers.sh, and this test's own server answers with the built site and its headers.

/** Chromium's report of a page it kept from reaching this machine. */
const BLOCKED = /ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS/

const answerFor = (context: BrowserContext, server: string): Promise<unknown> =>
  context.route(`${SITE}/**`, async (route) => {
    const { pathname } = new URL(route.request().url())
    await route.fulfill({ response: await route.fetch({ url: `${server}${pathname}` }) })
  })

const allow = (context: BrowserContext): Promise<void> => context.grantPermissions(["local-network-access"], { origin: SITE })

test.describe("on https://agent.smithers.sh", () => {
  test.beforeEach(async ({ context, server }) => {
    await answerFor(context, server.origin)
  })

  test("the link the bridge prints works as it is, once the visitor allows it", async ({ context, page, startBridge }) => {
    await allow(context)
    const { links, typed } = await (await startBridge({ pageOrigin: false })).offer()
    expect(links).toHaveLength(1)
    await page.goto(links[0] ?? "")
    await expect(page).toHaveURL(`${SITE}/`)
    const playground = new Playground(page)
    await expect(playground.code).toHaveValue(typed)
    await playground.connect.click()
    await playground.expectConnected()
    await playground.message.fill("hello")
    await playground.complete()
    await expect(playground.log).toContainText("hello.")
  })

  test("says it can't reach the bridge when the browser refuses, and connects once it is allowed", async ({ context, page, startBridge, watch }) => {
    watch.allowProblem(BLOCKED)
    const { typed } = await (await startBridge({ pageOrigin: false })).offer()
    await page.goto(SITE)
    const playground = new Playground(page)
    await playground.pair(typed)
    await playground.expectFailure("bridge_unreachable")
    expect(watch.problems).toContainEqual(expect.stringMatching(BLOCKED))
    await allow(context)
    await playground.connect.click()
    await playground.expectConnected()
  })

  test("the demo runs", async ({ page, watch }) => {
    await page.goto(SITE)
    await new Playground(page).complete()
    expect(watch.requests.filter((request) => !request.startsWith(`GET ${SITE}/`)), "requests to anyone else").toEqual([])
  })
})
