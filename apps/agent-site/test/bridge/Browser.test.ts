/**
 * Real Chromium, on a page whose origin is exactly the site's, to the bridge's real process.
 *
 * Nothing leaves this machine: the site is answered from memory under its own Content-Security-Policy, and every other
 * request is refused. `CHROMIUM_EXECUTABLE_PATH` picks a browser other than the one Playwright installed.
 */
import { type Browser, type BrowserContext, chromium, type Page } from "@playwright/test"
import * as Effect from "effect/Effect"
import { fileURLToPath } from "node:url"
import { build } from "vite"
import { afterAll, beforeAll, describe, expect, test } from "vitest"
import type {} from "./fixtures/page.ts"
import { alive, gone, ORIGIN, pidOf, program, run } from "./harness.ts"

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "connect-src 'self' ws://127.0.0.1:*",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join("; ")
const EVIL = "https://agent.smithers.sh.evil.example"

let script: string
let browser: Browser

beforeAll(async () => {
  const built = await build({
    configFile: false,
    logLevel: "error",
    build: {
      write: false,
      target: "es2022",
      rollupOptions: { input: fileURLToPath(new URL("./fixtures/page.ts", import.meta.url)) }
    }
  })
  const chunks = [built].flat().flatMap((each) => "output" in each ? each.output : [])
  script = chunks.flatMap((chunk) => chunk.type === "chunk" ? [chunk.code] : []).join("\n")
  expect(chunks).toHaveLength(1)
  const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH ?? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  browser = await chromium.launch({
    ...(executablePath === undefined ? {} : { executablePath }),
    // No name resolves and nothing is asked of a proxy, so a request the routes below miss has nowhere to go.
    args: ["--no-proxy-server", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"]
  })
}, 60_000)
afterAll(() => browser.close())

interface Opened {
  readonly context: BrowserContext
  readonly page: Page
  readonly console: Array<string>
}

/** A page at `origin`, allowed to reach this machine or not. */
const open = (origin: string, allowed = true) =>
  Effect.acquireRelease(
    Effect.promise(async (): Promise<Opened> => {
      const context = await browser.newContext()
      if (allowed) await context.grantPermissions(["local-network-access"], { origin })
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url())
        if (url.origin !== origin) return route.abort()
        return url.pathname === "/page.js"
          ? route.fulfill({ contentType: "text/javascript", body: script })
          : route.fulfill({
            contentType: "text/html",
            headers: { "content-security-policy": CSP },
            body: "<!doctype html><title>Test</title><script type=module src=/page.js></script>"
          })
      })
      const page = await context.newPage()
      const said: Array<string> = []
      page.on("console", (message) => said.push(message.text()))
      await page.goto(`${origin}/`)
      await page.waitForFunction(() => window.page !== undefined)
      return { context, page, console: said }
    }),
    ({ context }) => Effect.promise(() => context.close())
  )

const from = <A>(body: () => Promise<A>) => Effect.promise(body)
const connectAs = (page: Page, port: number, code: string) =>
  from(() => page.evaluate(([port, code]) => window.page.connect(port, code), [port, code] as const))
const events = (page: Page) => from(() => page.evaluate(() => window.page.events))

describe("the site in Chromium", () => {
  test("pairs, runs, stops and leaves", () =>
    run(Effect.gen(function*() {
      const bridge = yield* program()
      const { page } = yield* open(ORIGIN)
      expect(yield* connectAs(page, bridge.port, yield* bridge.code)).toBe("fixture")
      yield* from(() => page.evaluate(() => window.page.run("run-1", "hello from the page")))
      const said = yield* events(page)
      expect(said[0]).toEqual({ type: "started", id: "run-1", source: "local" })
      expect(said.flatMap((event) => event.type === "text" ? [event.text] : []).join("")).toBe("You said: hello from the page.")
      expect(said.map((event) => event.type)).toEqual(expect.arrayContaining(["call", "result"]))
      expect(said.at(-1)).toEqual({ type: "done", id: "run-1", output: "hello from the page." })

      const agent = yield* pidOf(bridge.folder, "agent")
      yield* from(() => page.evaluate(() => void window.page.run("run-2", "slow")))
      yield* from(() => page.waitForFunction(() => window.page.events.filter((event) => event.id === "run-2").length > 3))
      yield* from(() => page.evaluate(() => window.page.stop()))
      expect(alive(agent)).toBe(false)

      yield* from(() => page.evaluate(() => window.page.run("run-3", "again")))
      const next = yield* pidOf(bridge.folder, "agent")
      expect(alive(next)).toBe(true)
      yield* from(() => page.evaluate(() => window.page.disconnect()))
      expect(yield* gone(next)).toBe(true)
      expect(yield* from(() => page.evaluate(() => window.page.lost))).toBe(true)
    })))

  test("closing the tab in the middle of a run stops the agent and what it started", () =>
    run(Effect.gen(function*() {
      const bridge = yield* program()
      const { page } = yield* open(ORIGIN)
      yield* connectAs(page, bridge.port, yield* bridge.code)
      yield* from(() => page.evaluate(() => void window.page.run("run-1", "child")))
      const agent = yield* pidOf(bridge.folder, "agent")
      const child = yield* pidOf(bridge.folder, "child")
      yield* from(() => page.close())
      expect([yield* gone(agent), yield* gone(child)]).toEqual([true, true])
    })))

  test("a bridge killed in the middle of a run ends it as lost", () =>
    run(Effect.gen(function*() {
      const bridge = yield* program()
      const { page } = yield* open(ORIGIN)
      yield* connectAs(page, bridge.port, yield* bridge.code)
      yield* from(() => page.evaluate(() => void window.page.run("run-1", "slow")))
      const agent = yield* pidOf(bridge.folder, "agent")
      yield* from(() => page.waitForFunction(() => window.page.events.length > 2))
      bridge.signal("SIGKILL")
      yield* from(() => page.waitForFunction(() => window.page.lost))
      const said = yield* events(page)
      expect(said.filter((event) => event.type === "failed")).toEqual([
        { type: "failed", id: "run-1", code: "bridge_lost", retryable: false }
      ])
      expect(said.at(-1)?.type).toBe("failed")
      expect(yield* gone(agent)).toBe(true)
    })))

  test("a wrong code is refused, and says so", () =>
    run(Effect.gen(function*() {
      const bridge = yield* program()
      yield* bridge.code
      const { page } = yield* open(ORIGIN)
      expect(yield* connectAs(page, bridge.port, "a".repeat(12))).toBe("bridge_refused")
    })))

  test("nothing listening, another site, and a visitor who didn't allow it look the same to the page", () =>
    run(Effect.gen(function*() {
      const bridge = yield* program()
      const code = yield* bridge.code
      const evil = yield* open(EVIL)
      expect(yield* connectAs(evil.page, bridge.port, code)).toBe("bridge_unreachable")
      expect(evil.console.join("\n")).toContain("403")
      const blocked = yield* open(ORIGIN, false)
      expect(yield* connectAs(blocked.page, bridge.port, code)).toBe("bridge_unreachable")
      expect(blocked.console.join("\n")).toContain("ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS")
      const site = yield* open(ORIGIN)
      // Neither used the code up.
      expect(yield* connectAs(site.page, bridge.port, code)).toBe("fixture")
      bridge.signal("SIGINT")
      yield* bridge.exit
      const late = yield* open(ORIGIN)
      expect(yield* connectAs(late.page, bridge.port, code)).toBe("bridge_unreachable")
    })))
})
