/**
 * The page in real Chromium, on a real build served with the site's Content-Security-Policy: layout, contrast, target
 * sizes, keyboard and what a screen reader is told, at narrow and wide widths in both color schemes.
 *
 *     node --test apps/agent-site/test/ui/page.browser.ts
 *
 * `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` names an installed Chromium. `SCREENS` names a directory for screenshots.
 */
import { type Browser, type BrowserContextOptions, chromium, type Page } from "@playwright/test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync } from "node:fs"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { extname, join } from "node:path"
import { after, before, describe, it } from "node:test"
import { build } from "vite"
import { copy } from "../../src/copy.ts"
import { LOCAL_LIMITS } from "../../src/limits.ts"
import type { Fixture } from "./fixture.tsx"

declare global {
  interface Window {
    fixture: Fixture
    violations: Array<string>
  }
}

const root = join(import.meta.dirname, "../..")

/** The headers public/_headers gives `path`, as Cloudflare reads it: a pattern, then its indented headers. */
const headersOf = (path: string) => {
  let applies = false
  return Object.fromEntries(readFileSync(join(root, "public/_headers"), "utf8").split("\n").flatMap((line) => {
    if (line.startsWith("/")) applies = line.endsWith("*") ? path.startsWith(line.slice(0, -1)) : path === line
    const [, name, value] = /^\s+([\w-]+): (.+)$/.exec(line) ?? []
    return applies && name !== undefined && value !== undefined ? [[name, value]] : []
  }))
}

const TYPES: Record<string, string> = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2"
}

const VIEWS = [
  { name: "320 light", viewport: { width: 320, height: 640 }, colorScheme: "light" },
  { name: "320 dark", viewport: { width: 320, height: 640 }, colorScheme: "dark" },
  // 1280 pixels at 200% zoom lay out as 640.
  { name: "1280 at 200% light", viewport: { width: 640, height: 400 }, colorScheme: "light" },
  { name: "1280 light", viewport: { width: 1280, height: 800 }, colorScheme: "light" },
  { name: "1280 dark", viewport: { width: 1280, height: 800 }, colorScheme: "dark" }
] as const satisfies ReadonlyArray<BrowserContextOptions & { readonly name: string }>

let browser: Browser
let server: Server
let origin: string

/** Builds the page as `vite build` does. With `entry`, that module takes main.tsx's place. */
const buildPage = async (entry?: string) => {
  const outDir = mkdtempSync(join(tmpdir(), "agent-site-"))
  await build({
    root,
    logLevel: "error",
    build: { outDir },
    plugins: entry === undefined ? [] : [{
      name: "fixture-entry",
      transformIndexHtml: { order: "pre", handler: (html) => html.replace("/src/main.tsx", entry) }
    }]
  })
  return outDir
}

before(async () => {
  const site = await buildPage()
  const fixture = await buildPage("/test/ui/fixture.tsx")
  // `/` is the shipped page, `/fixture/` the same page on runners a check drives.
  server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://localhost").pathname
    const [directory, file] = path === "/fixture/" ? [fixture, "index.html"] : [undefined, path === "/" ? "index.html" : path]
    for (const candidate of directory === undefined ? [site, fixture] : [directory]) {
      try {
        const body = readFileSync(join(candidate, file))
        response.writeHead(200, { ...headersOf(path), "content-type": TYPES[extname(file)] ?? "application/octet-stream" })
        return response.end(body)
      } catch {
        // Not in this build: try the other.
      }
    }
    response.writeHead(404).end()
  })
  const port = Number(process.env.PORT ?? 0)
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  browser = await chromium.launch(executablePath === undefined ? {} : { executablePath })
})

after(async () => {
  await browser?.close()
  server?.close()
})

/** Opens a page, hands it to `check`, and fails on any console error, exception or refused resource it met. */
const visit = async (path: string, options: BrowserContextOptions, check: (page: Page) => Promise<void>) => {
  const context = await browser.newContext({ deviceScaleFactor: 2, ...options })
  const page = await context.newPage()
  const problems: Array<string> = []
  page.on("console", (message) => {
    if (message.type() === "error") problems.push(message.text())
  })
  page.on("pageerror", (error) => problems.push(String(error)))
  await page.addInitScript(() => {
    window.violations = []
    document.addEventListener("securitypolicyviolation", (event) => window.violations.push(`${event.violatedDirective} ${event.blockedURI}`))
  })
  try {
    await page.goto(origin + path)
    await page.getByRole("heading", { level: 1 }).waitFor()
    await check(page)
    problems.push(...await page.evaluate(() => window.violations))
    assert.deepEqual(problems, [])
  } finally {
    await context.close()
  }
}

/** The contrast of two opaque `rgb()` colors. */
const ratioOf = (one: string, other: string) => {
  const [light, dark] = [one, other].map((color) =>
    color.match(/\d+/g)!.slice(0, 3).map((channel) => Number(channel) / 255)
      .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
      .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0)
  ).sort((a, b) => b - a)
  return (light! + 0.05) / (dark! + 0.05)
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true })
const focused = (page: Page) =>
  page.evaluate(() => {
    const element = document.activeElement
    return element?.getAttribute("aria-label") ?? (element instanceof HTMLTextAreaElement || element instanceof HTMLInputElement
      ? element.labels?.[0]?.textContent
      : element?.textContent)
  })
const state = async (page: Page, expected: string) => {
  await page.locator(`section[data-state="${expected}"]`).waitFor()
}
const connect = async (page: Page, name?: string) => {
  const before = await page.evaluate(() => window.fixture.bridge.targets.length)
  await button(page, copy.actions.connectOpen).click()
  await page.getByLabel(copy.pairing).fill("abcdefghjkmn")
  await button(page, copy.actions.connect).click()
  await page.waitForFunction((count) => window.fixture.bridge.targets.length > count, before)
  await page.evaluate((agent) => window.fixture.bridge.accept(agent), name)
  await page.getByLabel(copy.local.message).waitFor()
}

/** What a view shows wrongly right now: sideways scroll, faint text or edges, small targets. */
const measure = (page: Page) =>
  page.evaluate(() => {
    const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!
    const rgba = (color: string) => {
      context.clearRect(0, 0, 1, 1)
      context.fillStyle = color
      context.fillRect(0, 0, 1, 1)
      return [...context.getImageData(0, 0, 1, 1).data].map((channel, index) => index === 3 ? channel / 255 : channel)
    }
    const over = (top: ReadonlyArray<number>, bottom: ReadonlyArray<number>) =>
      bottom.map((channel, index) => index === 3 ? 1 : top[index]! * top[3]! + channel * (1 - top[3]!))
    const background = (element: Element | null): ReadonlyArray<number> => {
      if (element === null) return [255, 255, 255, 1]
      const own = rgba(getComputedStyle(element).backgroundColor)
      return own[3] === 1 ? own : over(own, background(element.parentElement))
    }
    const luminance = (color: ReadonlyArray<number>) =>
      color.slice(0, 3).map((channel) => channel / 255)
        .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
        .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index]!, 0)
    const contrast = (one: ReadonlyArray<number>, other: ReadonlyArray<number>) => {
      const [light, dark] = [luminance(one), luminance(other)].sort((a, b) => b - a)
      return (light! + 0.05) / (dark! + 0.05)
    }
    const problems: Array<string> = []
    const lowest = { text: Infinity, edge: Infinity, target: Infinity }
    const page = document.scrollingElement!
    if (page.scrollWidth > innerWidth) problems.push(`page scrolls sideways: ${page.scrollWidth} in ${innerWidth}`)
    const scope = document.querySelector("dialog") ?? document.body
    for (const element of scope.querySelectorAll("*")) {
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
      const label = `${element.tagName.toLowerCase()}.${element.className} "${element.textContent?.slice(0, 24)}"`
      const style = getComputedStyle(element)
      const box = element.getBoundingClientRect()
      if (box.width > 0 && (box.left < -0.5 || box.right > innerWidth + 0.5) && element.closest("pre, .log") === null) {
        problems.push(`${label} leaves the page`)
      }
      if (element.closest(":disabled") !== null) continue
      if ([...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent!.trim() !== "")) {
        const size = parseFloat(style.fontSize)
        const least = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700) ? 3 : 4.5
        const ratio = contrast(over(rgba(style.color), background(element)), background(element))
        lowest.text = Math.min(lowest.text, ratio)
        if (ratio < least) problems.push(`${label} text contrast ${ratio.toFixed(2)}`)
      }
      if (element.matches("input, textarea, .sui-button-outline, [aria-checked=true]")) {
        const edge = element.matches("[aria-checked]") ? /^(rgba?\([^)]+\)|color\([^)]+\))/.exec(style.boxShadow)![1]! : style.borderTopColor
        const ratio = contrast(rgba(edge), background(element.parentElement))
        lowest.edge = Math.min(lowest.edge, ratio)
        if (ratio < 3) problems.push(`${label} edge contrast ${ratio.toFixed(2)}`)
      }
      if (element.matches("a, button, input, textarea, summary")) {
        const least = matchMedia("(pointer: coarse), (max-width: 480px)").matches ? 44 : 24
        lowest.target = Math.min(lowest.target, box.width, box.height)
        if (box.width < least || box.height < least) problems.push(`${label} target ${box.width.toFixed(1)} by ${box.height.toFixed(1)}`)
      }
    }
    return { problems, lowest }
  })

const lowest = { text: Infinity, edge: Infinity, target: Infinity }
const look = async (page: Page, view: string, name: string) => {
  if (process.env.SCREENS !== undefined) {
    await page.screenshot({ path: join(process.env.SCREENS, `${name}-${view.replace(/\W+/g, "-")}.png`), fullPage: await page.getByRole("dialog").count() === 0 })
  }
  const seen = await measure(page)
  for (const key of ["text", "edge", "target"] as const) lowest[key] = Math.min(lowest[key], seen.lowest[key])
  assert.deepEqual(seen.problems, [], name)
}

describe("every state fits, reads and can be pressed", () => {
  for (const { name: view, ...options } of VIEWS) {
    it(view, async () => {
      await visit("/fixture/", { ...options, reducedMotion: "reduce" }, async (page) => {
        await look(page, view, "idle")
        await button(page, copy.actions.run).click()
        await page.evaluate(() =>
          window.fixture.demo.say(
            { type: "text", text: "I'll read the notes.\n\n```cell\nconst notes = await ctx.call(\"read\", { path: \"notes/launch.md\" })\nconsole.log(notes.content)\n```" },
            { type: "call", call: "a", name: "read", input: "{\"path\":\"notes/launch.md\"}" }
          )
        )
        await page.getByRole("log").getByText(copy.states.running).waitFor()
        await look(page, view, "running")
        await page.evaluate(() =>
          window.fixture.demo.say(
            { type: "result", call: "a", ok: true, output: "{\"content\":\"# Launch\\nDay: Friday\"}" },
            { type: "call", call: "b", name: "read", input: "{\"path\":\"" + "deep/".repeat(40) + "missing.md\"}" },
            { type: "result", call: "b", ok: false, output: "File not found: " + "deep/".repeat(40) + "missing.md" },
            { type: "text", text: "The notes name the day. " + "Unbroken".repeat(60) },
            { type: "done", output: "{\"answer\":\"Friday\",\"file\":\"notes/launch.md\"}" }
          )
        )
        await state(page, "done")
        for (const summary of await page.locator("summary").all()) await summary.click()
        await look(page, view, "done")

        await button(page, copy.actions.connectOpen).click()
        await look(page, view, "connect")
        await page.getByLabel(copy.pairing).fill("27001.abcdefghjkmn")
        await button(page, copy.actions.connect).click()
        await look(page, view, "connecting")
        await page.evaluate(() => window.fixture.bridge.refuse("bridge_refused"))
        await page.getByRole("alert").waitFor()
        await look(page, view, "refused")
        await button(page, copy.actions.close).click()

        await connect(page, "An agent with a name far too long for one line on a phone ".repeat(3))
        await look(page, view, "local")
        await page.getByLabel(copy.local.message).fill("Which tests fail, and why?")
        await button(page, copy.actions.run).click()
        await page.evaluate(() => {
          window.fixture.bridge.local.say({ type: "text", text: "I'm looking at the tests now." })
          window.fixture.bridge.lose()
        })
        await state(page, "failed")
        await look(page, view, "lost")
      })
    })
  }

  it("prints what it measured", (test) => {
    test.diagnostic(`lowest text contrast ${lowest.text.toFixed(2)}, edge contrast ${lowest.edge.toFixed(2)}, target ${lowest.target.toFixed(1)}px`)
  })
})

describe("the keyboard alone", () => {
  const press = async (page: Page, ...keys: ReadonlyArray<string>) => {
    for (const key of keys) await page.keyboard.press(key)
  }

  it("reaches everything in reading order, with a ring that shows", async () => {
    for (const colorScheme of ["light", "dark"] as const) {
      await visit("/fixture/", { colorScheme }, async (page) => {
        const order: Array<string | null | undefined> = []
        for (let step = 0; step < 5; step++) {
          await press(page, "Tab")
          order.push(await focused(page))
          const ring = await page.evaluate(() => {
            const style = getComputedStyle(document.activeElement!)
            return { style: style.outlineStyle, width: parseFloat(style.outlineWidth), color: style.outlineColor, ground: getComputedStyle(document.documentElement).backgroundColor }
          })
          assert.equal(ring.style, "solid")
          assert.ok(ring.width >= 2)
          const ratio = ratioOf(ring.color, ring.ground)
          assert.ok(ratio >= 3, `ring contrast ${ratio}`)
        }
        assert.deepEqual(order, [copy.actions.docs, "Typed answer", copy.actions.run, copy.actions.connectOpen, copy.run.log])
      })
    }
  })

  it("chooses, runs, stops and runs again without losing its place", async () => {
    await visit("/fixture/", {}, async (page) => {
      await press(page, "Tab", "Tab", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowLeft")
      assert.equal(await focused(page), "Failed call")
      await page.getByRole("radio", { name: "Failed call", checked: true }).waitFor()
      await press(page, "Tab", "Enter")
      await state(page, "running")
      assert.equal(await focused(page), copy.actions.stop)
      await press(page, "Space")
      await state(page, "cancelled")
      assert.equal(await focused(page), copy.actions.again)
      // A held key presses the button once.
      await page.keyboard.down("Enter")
      await page.keyboard.down("Enter")
      await page.keyboard.down("Enter")
      await page.keyboard.up("Enter")
      await state(page, "running")
      assert.equal(await focused(page), copy.actions.stop)
    })
  })

  it("stays in the dialog, leaves it with Escape, and comes back to where it was", async () => {
    await visit("/fixture/", {}, async (page) => {
      await press(page, "Tab", "Tab", "Tab", "Tab", "Enter")
      assert.equal(await focused(page), copy.pairing)
      for (let step = 0; step < 12; step++) {
        await press(page, step < 6 ? "Tab" : "Shift+Tab")
        assert.ok(await page.evaluate(() => document.activeElement === document.body || document.activeElement!.closest("dialog") !== null))
      }
      await press(page, "Escape")
      await page.getByRole("dialog").waitFor({ state: "detached" })
      assert.equal(await focused(page), copy.actions.connectOpen)
    })
  })

  it("connects with Enter, lands in the message, and is not lost with the connection", async () => {
    await visit("/fixture/", {}, async (page) => {
      await press(page, "Tab", "Tab", "Tab", "Tab", "Enter")
      await page.keyboard.type("abcdefghjkmn")
      await press(page, "Enter")
      await page.waitForFunction(() => window.fixture.bridge.targets.length === 1)
      await page.evaluate(() => window.fixture.bridge.accept())
      await page.getByLabel(copy.local.message).waitFor()
      assert.equal(await focused(page), copy.local.message)
      await page.evaluate(() => window.fixture.bridge.lose())
      await page.getByRole("alert").waitFor()
      assert.equal(await focused(page), copy.actions.connectOpen)
    })
  })
})

describe("a stream of text", () => {
  it("never speaks: only the status and an alert do, once each", async () => {
    await visit("/fixture/", {}, async (page) => {
      await page.evaluate(() => {
        const spoken: Array<string> = []
        const speaks = (node: Node | null): boolean => {
          const element = node instanceof Element ? node : node?.parentElement ?? null
          const live = element?.closest("[aria-live], [role=status], [role=alert], [role=log]")
          return live != null && live.getAttribute("aria-live") !== "off"
        }
        new MutationObserver((changes) => {
          for (const change of changes) {
            if (speaks(change.target) || [...change.addedNodes].some(speaks)) spoken.push(change.target.textContent!)
          }
        }).observe(document.body, { characterData: true, childList: true, subtree: true })
        Object.assign(window, { spoken })
      })
      const spoken = () => page.evaluate(() => (window as unknown as { spoken: Array<string> }).spoken.splice(0))
      await button(page, copy.actions.run).click()
      await state(page, "running")
      assert.deepEqual(await spoken(), [copy.states.running])
      await page.evaluate(async () => {
        for (let index = 0; index < 300; index++) {
          window.fixture.demo.say({ type: "text", text: `word ${index} ` })
          await new Promise((resolve) => setTimeout(resolve, 2))
        }
      })
      await page.getByText("word 299").waitFor()
      assert.deepEqual(await spoken(), [])
      await page.evaluate(() => window.fixture.demo.say({ type: "failed", code: "limit_time", retryable: true }))
      await state(page, "failed")
      assert.equal((await spoken()).filter((text) => text === copy.states.failed).length, 1)
      assert.equal(await page.getByRole("alert").textContent(), copy.failures.limit_time)
    })
  })

  it("stays at the end while it is read there, and stays put once scrolled back", async () => {
    await visit("/fixture/", {}, async (page) => {
      const say = async (word: string) => {
        await page.evaluate((text) => window.fixture.demo.say({ type: "text", text }), `${`${word}\n`.repeat(80)}`)
        await page.waitForFunction((text) => document.querySelector("[role=log]")!.textContent!.trimEnd().endsWith(text), word)
      }
      const gap = () => page.getByRole("log").evaluate((log) => log.scrollHeight - log.scrollTop - log.clientHeight)
      await button(page, copy.actions.run).click()
      await say("one")
      assert.ok(await gap() < 2)
      await page.getByRole("log").focus()
      await page.keyboard.press("Home")
      await page.waitForFunction(() => document.querySelector("[role=log]")!.scrollTop === 0)
      await say("two")
      assert.ok(await gap() > 1_000)
      await page.keyboard.press("End")
      await page.waitForFunction(() => {
        const log = document.querySelector("[role=log]")!
        return log.scrollHeight - log.scrollTop - log.clientHeight < 2
      })
      await say("three")
      assert.ok(await gap() < 2)
    })
  })

  it("at a connected agent's output limit keeps the page answering", async (test) => {
    await visit("/fixture/", {}, async (page) => {
      await connect(page)
      await page.getByLabel(copy.local.message).fill("Go.")
      await button(page, copy.actions.run).click()
      await state(page, "running")
      const longest = await page.evaluate(async (bytes) => {
        const line = "0123456789 abcdefghij klmnopqrst uvwxyz 0123456789 abcdefghijklm\n".slice(-64)
        let longest = 0
        let last = performance.now()
        for (let sent = 0; sent < bytes; sent += 4_096) {
          window.fixture.bridge.local.say({ type: "text", text: line.repeat(64) })
          await new Promise((resolve) => setTimeout(resolve, 0))
          longest = Math.max(longest, performance.now() - last)
          last = performance.now()
        }
        return longest
      }, LOCAL_LIMITS.outputBytes)
      test.diagnostic(`longest pause while ${LOCAL_LIMITS.outputBytes} bytes stream in: ${longest.toFixed(0)}ms`)
      const pressed = Date.now()
      await button(page, copy.actions.stop).click()
      await state(page, "cancelled")
      test.diagnostic(`Stop took ${Date.now() - pressed}ms`)
      assert.equal(await page.getByRole("log").locator("> p").evaluate((text) => text.textContent!.length), LOCAL_LIMITS.outputBytes - 1)
    })
  })
})

describe("the shipped page", () => {
  it("runs every demo example under the site's own headers, offline once the page has its files", async () => {
    await visit("/", {}, async (page) => {
      await page.waitForLoadState("networkidle")
      await page.context().setOffline(true)
      const examples = await page.getByRole("radio").allTextContents()
      assert.ok(examples.length > 1)
      for (const example of examples) {
        await page.getByRole("radio", { name: example }).click()
        await state(page, "idle")
        await button(page, copy.actions.run).click()
        await state(page, "done")
        assert.notEqual(await page.locator(".output").textContent(), "")
      }
    })
  })

  it("fills the dialog in from a link, takes the link out of the address, and opens no socket by itself", async () => {
    await visit("/?from=terminal#connect=21099.abcdefghjkmn", {}, async (page) => {
      const sockets: Array<string> = []
      page.on("websocket", (socket) => sockets.push(socket.url()))
      assert.equal(await page.getByRole("dialog").getByLabel(copy.pairing).inputValue(), "21099.abcdefghjkmn")
      assert.equal(page.url(), `${origin}/?from=terminal`)
      await page.waitForTimeout(300)
      assert.deepEqual(sockets, [])
      await page.keyboard.press("Escape")
      assert.equal(await focused(page), copy.actions.connectOpen)
      // The same link pasted over the open page.
      await page.evaluate(() => {
        location.hash = "#connect=21098.abcdefghjkmn"
      })
      await page.getByRole("dialog").waitFor()
      assert.equal(await page.getByLabel(copy.pairing).inputValue(), "21098.abcdefghjkmn")
      assert.equal(new URL(page.url()).hash, "")
    })
  })

  it("ignores a link it can't read, and still takes it out of the address", async () => {
    await visit("/#connect=21099.%3Cimg%20src=x%3E", {}, async (page) => {
      assert.equal(page.url(), `${origin}/`)
      assert.equal(await page.getByRole("dialog").count(), 0)
    })
  })

  it("holds still for a visitor who asked for less motion", async () => {
    for (const [reducedMotion, moves] of [["reduce", false], ["no-preference", true]] as const) {
      await visit("/fixture/", { reducedMotion }, async (page) => {
        await button(page, copy.actions.run).click()
        await state(page, "running")
        assert.equal(await page.evaluate(() => document.getAnimations().length > 0), moves)
      })
    }
  })
})
