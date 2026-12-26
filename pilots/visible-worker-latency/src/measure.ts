/** Drives one page visit: real browser input in, captured compositor frames out. */
import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { loadavg } from "node:os"
import type { Browser } from "playwright"
import { decodePng, readId } from "./frame.ts"
import { type Case, viewport } from "./protocol.ts"
import type { Interaction, Run } from "./record.ts"

interface PageData {
  readonly actions: ReadonlyArray<{ readonly id: number; readonly start: number; readonly handledAt: number }>
  readonly probes: ReadonlyArray<Interaction["probe"] & { readonly id: number; readonly ackAt: number }>
  readonly events: ReadonlyArray<
    { readonly name: string; readonly start: number; readonly duration: number; readonly interactionId: number }
  >
  readonly interactionCount: number | null
  readonly clockSkew: number
}

/** Mulberry32, so the pauses between clicks replay from a seed. */
export const random = (seed: number): () => number => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))
const origin = "http://fixture.invalid"
const files: Readonly<Record<string, string>> = {
  "/": "text/html",
  "/main.js": "text/javascript",
  "/worker.js": "text/javascript"
}

/** Longest duration per interaction, keyed by the browser's interaction id. */
export const byInteraction = (events: PageData["events"]): ReadonlyMap<number, number> => {
  const longest = new Map<number, number>()
  for (const { duration, interactionId } of events) {
    longest.set(interactionId, Math.max(duration, longest.get(interactionId) ?? 0))
  }
  return longest
}

/** Joins the page's records to the captured frames by the drawn id. */
export const join = (
  page: PageData,
  captured: ReadonlyMap<number, { readonly at: number; readonly receivedAt: number }>
): ReadonlyArray<Interaction> => {
  const longest = byInteraction(page.events)
  const probes = new Map(page.probes.map((probe) => [probe.id, probe]))
  return page.actions.map((action) => {
    const probe = probes.get(action.id)
    if (probe === undefined) throw new Error(`interaction ${action.id} has no probe record`)
    const { ackAt, id: _, ...times } = probe
    const click = page.events.find(({ name, start }) => name === "click" && Math.abs(start - action.start) < 0.2)
    const frame = captured.get(action.id)
    return {
      ...action,
      capturedAt: frame?.at ?? null,
      receivedAt: frame?.receivedAt ?? null,
      probe: times,
      ackAt,
      eventDuration: click === undefined ? null : longest.get(click.interactionId) ?? null
    }
  })
}

export const launch = (): Promise<Browser> => {
  const { chromium } = createRequire(import.meta.url)("playwright") as typeof import("playwright")
  return chromium.launch()
}

export const measure = async (
  browser: Browser,
  options: { readonly case: Case; readonly repeat: number; readonly interactions: number; readonly seed: number }
): Promise<Run> => {
  if (options.interactions > 1023) throw new Error("the fixture encodes ten-bit ids")
  const startedAt = Date.now()
  const before = loadavg()[0]!
  const next = random(options.seed)
  const context = await browser.newContext({ viewport, deviceScaleFactor: 1 })
  try {
    // Every request is answered from the fixture directory; nothing reaches the network.
    await context.route("**/*", async (route) => {
      const { origin: from, pathname } = new URL(route.request().url())
      const contentType = files[pathname]
      if (from !== origin || contentType === undefined) return route.abort()
      const name = pathname === "/" ? "/index.html" : pathname
      await route.fulfill({ contentType, body: await readFile(new URL(`../fixture${name}`, import.meta.url), "utf8") })
    })
    const page = await context.newPage()
    const failures: Array<string> = []
    page.on("pageerror", (error) => failures.push(String(error)))
    const { blockAfterPost, blockBeforeInput, mainPaint, workerDelay } = options.case
    await page.goto(`${origin}/?workerDelay=${workerDelay}&blockAfterPost=${blockAfterPost}&mainPaint=${mainPaint}`)
    await page.evaluate("fixture.ready()")

    const cdp = await context.newCDPSession(page)
    const captured = new Map<number, { at: number; receivedAt: number }>()
    let undecodedFrames = 0
    let notify = (): void => {}
    cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
      const receivedAt = performance.timeOrigin + performance.now()
      void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {})
      const id = readId(decodePng(Buffer.from(data, "base64")))
      if (id === undefined || metadata.timestamp === undefined) undecodedFrames += 1
      else if (!captured.has(id)) captured.set(id, { at: metadata.timestamp * 1000, receivedAt })
      notify()
    })
    await cdp.send("Page.startScreencast", { format: "png", everyNthFrame: 1 })
    const sees = async (id: number): Promise<void> => {
      const deadline = Date.now() + 3000
      while (!captured.has(id) && Date.now() < deadline) {
        await Promise.race([new Promise<void>((resolve) => { notify = resolve }), sleep(100)])
      }
    }
    await sees(0)
    if (!captured.has(0)) throw new Error("the first frame was never captured")

    const mouse = { x: 80, y: 64, button: "left", clickCount: 1 } as const
    await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 80, y: 64 })
    for (let id = 1; id <= options.interactions; id += 1) {
      await sleep(100 + next() * 50)
      if (blockBeforeInput > 0) {
        await page.evaluate(`fixture.blockSoon(${blockBeforeInput})`)
        await sleep(20 + next() * 30)
      }
      await Promise.all([
        cdp.send("Input.dispatchMouseEvent", { ...mouse, type: "mousePressed" }),
        cdp.send("Input.dispatchMouseEvent", { ...mouse, type: "mouseReleased" })
      ])
      await sees(id)
      await page.evaluate("0")
    }
    const data = await page.evaluate<PageData>("fixture.finish()")
    if (failures.length > 0) throw new Error(failures.join("\n"))
    if (data.actions.length !== options.interactions) {
      throw new Error(`the page saw ${data.actions.length} of ${options.interactions} clicks`)
    }
    return {
      case: options.case.name,
      repeat: options.repeat,
      browser: browser.version(),
      startedAt,
      endedAt: Date.now(),
      interactionCount: data.interactionCount ?? data.actions.length,
      durations: [...byInteraction(data.events).values()].sort((a, b) => b - a),
      undecodedFrames,
      clockSkew: data.clockSkew,
      load: { before, after: loadavg()[0]! },
      interactions: join(data, captured)
    }
  } finally {
    await context.close()
  }
}
