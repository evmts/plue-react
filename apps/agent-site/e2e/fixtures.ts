import { test as base } from "@playwright/test"
import type { RunningBridge, StartBridge } from "./bridge.ts"
import { bridgeStarter } from "./bridge.ts"
import { Playground } from "./playground.ts"
import type { SiteServer } from "./server.ts"
import { serveSite } from "./server.ts"
import type { Watch } from "./watch.ts"
import { watchContext } from "./watch.ts"

const remote = process.env.BASE_URL

/** This suite's ports on 127.0.0.1: a site and a bridge for each Playwright worker. */
export const SITE_PORT = 27_000
export const BRIDGE_PORT = 27_050

interface Fixtures {
  /** The site under test: this test's own server, or the deployment `BASE_URL` names. */
  readonly origin: string
  /** This test's own server, for the checks that break it. A deployment has none, and those checks are skipped. */
  readonly server: SiteServer
  readonly watch: Watch
  /** The page, opened and ready. */
  readonly playground: Playground
  /** Starts the real bridge; every one started is stopped when the test ends. */
  readonly startBridge: StartBridge
}

export const test = base.extend<Fixtures & { readonly ownServer: SiteServer | undefined }>({
  ownServer: async ({}, use, info) => {
    if (remote !== undefined) return use(undefined)
    const server = await serveSite(SITE_PORT + info.parallelIndex)
    await use(server)
    await server.stop()
  },
  origin: async ({ ownServer }, use) => use(ownServer?.origin ?? new URL(remote ?? "").origin),
  server: async ({ ownServer }, use) => {
    test.skip(ownServer === undefined, "a deployment can't be broken on purpose")
    if (ownServer !== undefined) await use(ownServer)
  },
  watch: [async ({ context }, use) => {
    const watch = await watchContext(context)
    await use(watch)
    await watch.check()
  }, { auto: true }],
  playground: async ({ page, origin, watch: _ }, use) => {
    await page.goto(origin)
    await use(new Playground(page))
  },
  startBridge: async ({ context, origin }, use, info) => {
    // Chrome asks the visitor before a page on the internet may reach this machine. A page from this machine is not asked about.
    if (remote !== undefined) await context.grantPermissions(["local-network-access"])
    const running: Array<RunningBridge> = []
    await use(bridgeStarter({ port: BRIDGE_PORT + info.parallelIndex, origin, folder: info.outputPath("folder"), running }))
    for (const bridge of running) await bridge.kill()
  },
})

export { expect } from "@playwright/test"
