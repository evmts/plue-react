import { type Browser, chromium, type Page } from "@playwright/test"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { extname } from "node:path"
import { fileURLToPath } from "node:url"
import vibelang from "vibelang-vite"
import { build } from "vite"
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest"
import type { RunEvent } from "../../src/contract.ts"
import { examples } from "../../src/demo/examples.ts"
import type { Play, Played } from "./fixtures/page.ts"

/** The deployed site's policy: the loop has to run under it. */
const policy = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self' ws://127.0.0.1:*",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'"
].join("; ")

const types: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm" }

const answers = {
  "typed-answer": { customer: "Ana", items: [{ name: "flat white", quantity: 2 }, { name: "croissant", quantity: 1 }] },
  "tool-call": { answer: "Thursday", file: "notes/launch.md" },
  "failed-call": { answer: "8443", file: "config/server.jsonc" }
}

let browser: Browser
let server: Server
let origin: string
/** Every file the site was asked for, in order. */
const served: Array<string> = []

beforeAll(async () => {
  const built = await build({
    configFile: false,
    root: fileURLToPath(new URL("./fixtures", import.meta.url)),
    plugins: [vibelang()],
    worker: { format: "es", plugins: () => [vibelang()] },
    build: { write: false },
    logLevel: "error"
  })
  if (!("output" in built)) throw new Error("expected one build")
  const files = new Map(
    built.output.map((file) => [`/${file.fileName}`, file.type === "chunk" ? file.code : file.source])
  )
  server = createServer(({ url }, response) => {
    const path = url === "/" ? "/index.html" : url!
    const body = files.get(path)
    if (body === undefined) return void response.writeHead(404).end()
    served.push(path)
    response.writeHead(200, {
      "content-type": types[extname(path)],
      "content-security-policy": policy,
      // As the site serves its hashed files. A run after the first depends on it to ask for nothing.
      "cache-control": path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache"
    }).end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  browser = await chromium.launch(executablePath === undefined ? {} : { executablePath })
}, 180_000)

afterAll(async () => {
  await browser?.close()
  server?.close()
})

const open = async (before: (page: Page) => Promise<unknown> = async () => {}): Promise<Page> => {
  const page = await browser.newPage()
  onTestFinished(() => page.close())
  await before(page)
  await page.goto(origin)
  await page.waitForFunction(() => "play" in window)
  return page
}

const playAll = (page: Page, options: Play): Promise<Played> =>
  page.evaluate((options) => (window as unknown as { play: (options: Play) => Promise<Played> }).play(options), options)

const play = async (page: Page, options: Play): Promise<ReadonlyArray<RunEvent>> =>
  (await playAll(page, options))[0]!.map(({ event }) => event)

/** The page's own runner leaves none after a run. Beside a runner made for a test, the page's first one still waits. */
const workersLeft = (page: Page, count: 0 | 1) =>
  expect.poll(() => page.workers().length, { timeout: 5_000 }).toBe(count)

const ended = (events: ReadonlyArray<RunEvent>) =>
  events.filter(({ type }) => type === "done" || type === "failed" || type === "cancelled")

const failed = (code: string, retryable: boolean) => ({ type: "failed", id: "run", code, retryable })

describe("the demo in Chromium", { timeout: 60_000 }, () => {
  it.each(examples)("$id: runs in a worker and repeats exactly", async ({ id }) => {
    const page = await open()
    const first = await play(page, { example: id })
    expect(first[0]).toEqual({ type: "started", id: "run", source: "demo" })
    const last = first.at(-1)!
    expect(last.type === "done" ? JSON.parse(last.output) : last).toEqual(answers[id])
    expect(ended(first)).toHaveLength(1)
    for (let again = 0; again < 3; again++) expect(await play(page, { example: id })).toEqual(first)
    await workersLeft(page, 0)
  })

  it("asks for nothing once the page has loaded, and runs without a network", async () => {
    // A profile of its own, with nothing cached.
    const context = await browser.newContext()
    onTestFinished(() => context.close())
    const page = await context.newPage()
    const elsewhere: Array<string> = []
    const problems: Array<string> = []
    page.on("request", (request) => {
      if (request.method() !== "GET" || !request.url().startsWith(`${origin}/`)) elsewhere.push(request.url())
    })
    page.on("console", (message) => problems.push(message.text()))
    page.on("pageerror", (error) => problems.push(error.message))
    page.on("websocket", (socket) => elsewhere.push(socket.url()))

    served.length = 0
    await page.goto(origin)
    await expect.poll(() => served.map((path) => path.replace(/-[^-/]*(?=\.\w+$)/, "")), { timeout: 15_000 }).toEqual([
      "/index.html",
      "/assets/index.js",
      "/assets/demo.worker.js",
      "/assets/zembed-cell.wasm"
    ])

    served.length = 0
    for (const { id } of examples) expect((await play(page, { example: id })).at(-1)).toMatchObject({ type: "done" })
    expect(served).toEqual([])
    await context.setOffline(true)
    for (const { id } of examples) expect((await play(page, { example: id })).at(-1)).toMatchObject({ type: "done" })
    expect(served).toEqual([])
    expect(elsewhere).toEqual([])
    expect(problems).toEqual([])
  })

  it("runs without a way to open a connection", async () => {
    const page = await open()
    const [worker] = await Promise.all([
      page.waitForEvent("worker"),
      play(page, { example: "tool-call", worker: "kept" })
    ])
    expect(
      await worker.evaluate(() =>
        ["fetch", "XMLHttpRequest", "WebSocket", "WebTransport", "EventSource", "Worker", "importScripts"]
          .filter((name) => Reflect.get(self, name) !== undefined)
      )
    ).toEqual([])
  })

  it("stops for good when interrupted, while it loads or while it runs", async () => {
    const page = await open()
    expect(await play(page, { example: "failed-call", interruptAt: "started" })).toEqual([
      { type: "started", id: "run", source: "demo" }
    ])
    await workersLeft(page, 0)
    await play(page, { example: "failed-call", interruptAt: "text" })
    await workersLeft(page, 0)
    expect((await play(page, { example: "failed-call" })).at(-1)).toMatchObject({ type: "done" })
  })

  it("ends a worker stuck in a loop at the wall limit", async () => {
    const page = await open()
    const run = (await playAll(page, { example: "tool-call", worker: "stuck", limits: { wallMs: 500 } }))[0]!
    expect(run.map(({ event }) => event).slice(1)).toEqual([failed("limit_time", true)])
    expect(run[1]!.at - run[0]!.at).toBeLessThan(2_000)
    await workersLeft(page, 1)
  })

  it.each([
    ["steps", { steps: 2 }, "limit_steps", 2],
    ["output", { outputBytes: 300 }, "limit_output", 1]
  ])("holds the %s limit", async (_, limits, code, calls) => {
    const page = await open()
    const events = await play(page, { example: "failed-call", limits })
    expect(events.at(-1)).toEqual(failed(code, false))
    expect(ended(events)).toHaveLength(1)
    expect(events.filter(({ type }) => type === "call")).toHaveLength(calls)
    await workersLeft(page, 1)
  })

  it("holds the input limit", async () => {
    const page = await open()
    expect((await play(page, { example: "failed-call", limits: { inputBytes: 10 } })).slice(1)).toEqual([
      failed("limit_input", false)
    ])
  })

  it("refuses a second run while the first goes on", async () => {
    const page = await open()
    const [first, second] = await playAll(page, { example: "tool-call", times: 2 })
    expect(first!.at(-1)!.event).toMatchObject({ type: "done" })
    expect(second!.map(({ event }) => event).slice(1)).toEqual([failed("unavailable", true)])
  })

  it.each([["crash", "agent_failed"], ["missing", "unavailable"]] as const)(
    "says so when its worker is broken: %s",
    async (worker, code) => {
      const page = await open()
      expect((await play(page, { example: "tool-call", worker })).at(-1)).toEqual(failed(code, true))
      await workersLeft(page, 1)
    }
  )

  it("says so when the sandbox can't load", async () => {
    const page = await open((page) => page.route("**/*.wasm", (route) => route.abort()))
    expect((await play(page, { example: "tool-call" })).slice(1)).toEqual([failed("unavailable", true)])
    await workersLeft(page, 0)
  })

  it("runs in two tabs at once", async () => {
    const pages = await Promise.all([open(), open()])
    const [one, other] = await Promise.all(pages.map((page) => play(page, { example: "failed-call" })))
    expect(one!.at(-1)).toMatchObject({ type: "done" })
    expect(other).toEqual(one)
  })
})
