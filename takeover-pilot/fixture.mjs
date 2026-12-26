// Drives the unmodified Patterns Studio in Chromium with synthetic MCP agents. Offline: loopback only.
import { createRequire } from "node:module"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"

const { chromium } = createRequire(import.meta.url)("playwright")
const site = process.env.PATTERNS_SITE
if (!site) throw new Error("Set PATTERNS_SITE to apps/patterns-site in a Smithers source tree.")
const { startStudioWithMcp, callTool } = await import(pathToFileURL(resolve(site, "tour/studio-host.mjs")))

export const sleep = ms => new Promise(done => setTimeout(done, ms))

export function random(seed) { // mulberry32
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// Runs in the page before the studio. It observes; it changes no studio behavior unless `holdCommands` is set.
function probe() {
  const p = window.__probe = { log: [], paints: [], confirms: [], flips: 0, holdCommands: false, held: [] }
  const ids = new Map(), now = () => performance.timeOrigin + performance.now()
  const abs = event => performance.timeOrigin + event.timeStamp
  const { send, addEventListener: listen } = WebSocket.prototype
  WebSocket.prototype.addEventListener = function (type, fn, options) {
    if (type !== "message") return listen.call(this, type, fn, options)
    return listen.call(this, type, event => {
      const m = typeof event.data === "string" && /^\{"type":"command","id":"(\w+)","command":"update_block".*?"name":"(a\d+-w\d+)"/.exec(event.data)
      if (m) ids.set(m[1], m[2])
      if (m && p.holdCommands) p.held.push(() => fn.call(this, event))
      else fn.call(this, event)
    }, options)
  }
  // The tab applies a write synchronously, then answers in the same task. Log order is therefore commit order.
  WebSocket.prototype.send = function (data) {
    const m = typeof data === "string" && /^\{"type":"result","id":"(\w+)","ok":(true|false)/.exec(data)
    if (m && ids.has(m[1])) {
      p.log.push({ type: m[2] === "true" ? "commit" : "refused", id: ids.get(m[1]), t: now() })
      ids.delete(m[1])
    }
    return send.call(this, data)
  }
  const isToggle = event => event.isTrusted && event.target.closest?.("[data-takeover]")
  const takes = event => event.isTrusted && event.altKey && event.code === "KeyT"
  addEventListener("keydown", event => { if (takes(event) || (event.key === "Enter" && isToggle(event))) p.log.push({ type: "press", t: abs(event) }) }, true)
  document.addEventListener("DOMContentLoaded", () => {
    let shown = null
    new MutationObserver(() => {
      const bar = document.querySelector("#agent-activity")
      if (!bar) return
      const read = () => ({ label: bar.querySelector('[role="status"]').textContent, toggle: bar.querySelector("[data-takeover]").textContent, hidden: bar.hidden })
      const owner = read().label === "You have control" ? "person" : "agents"
      if (owner === shown) return
      const first = shown === null
      shown = owner
      if (first) return
      // The label changes synchronously in the click handler, so this microtask marks the handover.
      p.log.push({ type: owner === "person" ? "takeover" : "resume", t: now() })
      // This callback sees exactly what the next frame draws. The message only wakes the harness: other queued
      // tasks can run before it, so its time is an upper bound and never the paint time.
      requestAnimationFrame(() => {
        const at = read(), channel = new MessageChannel()
        channel.port1.onmessage = () => {
          const paint = { owner, t: now(), ...at }
          p.paints.push(paint)
          window.__painted(JSON.stringify(paint))
        }
        channel.port2.postMessage(0)
      })
    }).observe(document, { subtree: true, childList: true, characterData: true })
    // Only the prototype has this confirmation.
    const stopped = document.querySelector("[data-yielded]")
    if (stopped) new MutationObserver(() => { if (!stopped.hidden) p.confirms.push(now()) }).observe(stopped, { attributeFilter: ["hidden"] })
  })
  p.input = []
  new PerformanceObserver(list => {
    for (const e of list.getEntries()) if (e.name === "click" || e.name === "keydown") {
      const at = performance.timeOrigin
      p.input.push({ name: e.name, start: at + e.processingStart, end: at + e.processingEnd, presented: at + e.startTime + e.duration })
    }
  }).observe({ type: "event", durationThreshold: 16 })
}

/** `sabotage` rewrites one served file. Only the control tests use it. */
export async function openStudio({ sabotage, cpu = 1 } = {}) {
  const host = await startStudioWithMcp()
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1400, height: 880 } })
  page.setDefaultTimeout(10_000)
  const errors = []
  page.on("pageerror", e => errors.push(e.message))
  if (sabotage) await page.route("**/" + sabotage.file, async route => {
    const response = await route.fetch(), body = await response.text()
    if (body.split(sabotage.from).length !== 2) throw new Error("Sabotage target moved.")
    await route.fulfill({ response, body: body.replace(sabotage.from, sabotage.to) })
  })
  let painted = () => {}
  // The page pushes each paint out. Polling a busy main thread took seconds per takeover.
  await page.exposeFunction("__painted", paint => painted(JSON.parse(paint)))
  await page.addInitScript(probe)
  const flow = {
    name: "Takeover pilot", trigger: { kind: "manual", name: "Manual", text: "Synthetic input.", lists: [] },
    steps: Array.from({ length: 16 }, (_, i) => ({ kind: "agent", name: `a${i}-w0`, text: "Synthetic step.", lists: [] }))
  }
  const created = (await callTool(host.url, "create_studio_session", { flow })).payload
  if (!created.mcpToken) throw new Error("No session: " + JSON.stringify(created))
  const call = (name, args = {}) => callTool(host.url, name, args, { token: created.mcpToken })
  await page.goto(created.studioUrl)
  await page.locator("[data-takeover]").waitFor()
  const cdp = await page.context().newCDPSession(page)
  if (cpu > 1) await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu })
  // Baseline: Enter on the focused button, the studio's only keyboard route. PILOT_KEY=alt-t: the prototype's key. A pointer would add aiming
  // time, because the button shifts whenever the activity text beside it changes width.
  await page.locator("[data-takeover]").focus()
  const sends = []
  const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
  async function press(owner, stroke = key) {
    const paint = new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error("No paint shows control with the " + owner + ".")), 30_000)
      painted = seen => { if (seen.owner === owner) { clearTimeout(timer); done(seen) } }
    })
    sends.push({ owner, t: Date.now() })
    // Not awaited: the reply waits for the main thread, and the person does not.
    const keys = [cdp.send("Input.dispatchKeyEvent", { type: "keyDown", ...stroke, ...(stroke.key === "Enter" ? { text: "\r" } : {}) }),
      cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...stroke })]
    keys.forEach(k => k.catch(() => {}))
    return paint
  }
  return {
    page, call, errors, sends, version: browser.version(),
    takeOver: () => press("person", process.env.PILOT_KEY === "alt-t" ? { key: "t", code: "KeyT", windowsVirtualKeyCode: 84, modifiers: 1 } : key),
    resume: () => press("agents"),
    data: () => page.evaluate(() => ({ log: window.__probe.log, paints: window.__probe.paints, confirms: window.__probe.confirms, input: window.__probe.input })),
    commits: () => page.evaluate(() => window.__probe.log.reduce((n, e) => n + (e.type === "commit"), 0)),
    names: async () => (await call("get_studio_state")).payload.nodes.slice(1).map(n => n.name),
    close: async () => { await browser.close(); await host.close() }
  }
}

/** One synthetic agent: write its own block, read again after a stale refusal, think, repeat. Never stops for a takeover. */
export function startAgents(studio, count, { think, seed }) {
  const issued = new Map(), calls = []
  let running = true, failure = null
  const loops = Array.from({ length: count }, async (_, i) => {
    const next = random(seed * 1000 + i)
    try {
      for (let n = 1; running; n++) {
        const id = `a${i}-w${n}`, sent = Date.now()
        issued.set(id, sent)
        const { isError, payload } = await studio.call("update_block", { nodeIndex: i + 1, name: id })
        const outcome = !isError ? "ok" : /taken over/.test(payload.message) ? "yielded" : payload.code === "stale_flow" ? "stale" : "other"
        calls.push({ agent: i, id, sent, done: Date.now(), outcome, ...(outcome === "other" ? { message: payload.message } : {}) })
        if (outcome === "stale") await studio.call("get_studio_state")
        await sleep(think[0] + next() * (think[1] - think[0]))
      }
    } catch (error) { failure ??= error }
  })
  return { issued, calls, get failure() { return failure }, stop: async () => { running = false; await Promise.all(loops) } }
}
