/** Drives `replay.html` in Chromium and scores what the probe saw. */
import { createRequire } from "node:module"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { speechMs } from "../src/announcer.mjs"
import { isCritical, makeTrace, TRACE_MS } from "../src/traces.mjs"

export const openBrowser = () => createRequire(import.meta.url)("playwright").chromium.launch()

/**
 * What the scripted person does. All of it is real keyboard input.
 * - `typing`: one letter in the message box every two seconds.
 * - `in-stack`: types, then Alt+T into the toasts at 45 s and stays there.
 * - `on-answer`: types, then moves to the first Answer button and stays on it.
 */
const PEOPLE = {
  typing: async (page, second) => { if (second % 2 === 0) await page.keyboard.press("x") },
  "in-stack": async (page, second, memo) => {
    if (second < 44 && second % 2 === 0) return page.keyboard.press("x")
    if (second === 45) {
      await page.keyboard.press("Tab") // Alt+T doesn't answer inside a text field, so step out first.
      if (!(await inStack(page))) await page.keyboard.press("Alt+KeyT")
      memo.entered = await inStack(page)
    }
  },
  "on-answer": async (page, second, memo) => {
    if (memo.entered) return
    if (await page.locator('[data-slot="toast"] >> text="Answer"').count() === 0) return second % 2 === 0 ? page.keyboard.press("x") : undefined
    for (let press = 0; press < 12 && !memo.entered; press++) {
      await page.keyboard.press("Tab")
      memo.entered = await page.evaluate(() => document.activeElement.textContent === "Answer")
    }
  },
}
const inStack = (page) => page.evaluate(() => document.activeElement.closest('[data-slot="toast-stack"]') !== null)

export async function replay(browser, dist, { mode, trace, form = "A", person = "typing", realtime = false }) {
  const page = await browser.newPage()
  const errors = []
  page.on("pageerror", (error) => errors.push(String(error)))
  if (!realtime) await page.clock.install({ time: 0 })
  await page.goto(`${pathToFileURL(join(dist, "replay.html"))}?mode=${mode}&trace=${trace}&form=${form}`)
  if (!realtime) await page.clock.pauseAt(1000)
  const memo = { entered: person === "typing" }
  const started = Date.now()
  for (let second = 0; second < TRACE_MS / 1000 + 2; second++) {
    await PEOPLE[person](page, second, memo)
    if (realtime) await new Promise((next) => setTimeout(next, Math.max(0, started + (second + 1) * 1000 - Date.now())))
    else await page.clock.runFor(1000)
  }
  const seen = await page.evaluate(() => ({ ...window.replay, message: document.querySelector("textarea").value }))
  await page.close()
  if (!memo.entered) throw new Error(`${mode}/${trace}/${person}: the scripted person never reached the toasts`)
  if (!seen.finished || errors.length > 0) throw new Error(`${mode}/${trace}/${person} did not finish: ${errors.join("; ")}`)
  return score({ mode, trace, form, person, realtime }, seen)
}

export function score(run, { log, applied, message }) {
  const events = makeTrace(run.trace, run.form)
  const landed = new Map(applied.map(({ id, at }) => [id, at]))
  const used = new Set()
  const critical = events.filter(isCritical).map((event) => {
    const at = landed.get(event.id)
    const index = log.announcements.findIndex((heard, each) =>
      heard.at >= at && !used.has(`${each}/${event.agent}`) && heard.text.includes(event.agent) && heard.text.includes(event.text))
    if (index >= 0) used.add(`${index}/${event.agent}`)
    return { id: event.id, told: `${event.agent}: ${event.text}`, latencyMs: index < 0 ? null : Math.round(log.announcements[index].at - at) }
  })
  return {
    ...run,
    events: events.length,
    announcements: log.announcements.length,
    assertive: log.announcements.filter(({ level }) => level === "assertive").length,
    estimatedSpeechSeconds: Math.round(log.announcements.reduce((sum, { text }) => sum + speechMs(text), 0) / 1000),
    critical: critical.length,
    criticalWithin1s: critical.filter(({ latencyMs }) => latencyMs !== null && latencyMs <= 1000).length,
    worstLatencyMs: critical.some(({ latencyMs }) => latencyMs === null) ? null : Math.max(...critical.map(({ latencyMs }) => latencyMs)),
    missedOrLate: critical.filter(({ latencyMs }) => latencyMs === null || latencyMs > 1000),
    agentFocusMoves: log.focus.filter(({ cause }) => cause === "agent"),
    personFocusMoves: log.focus.filter(({ cause }) => cause === "person").length,
    regionsBornWithText: log.bornWithText.length,
    lettersTyped: message.length,
  }
}
