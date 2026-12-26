/**
 * Replays every trace and prints the comparison. `--realtime` runs each five-minute trace in
 * five real minutes, all at once; the default steps the page's clock and takes under a minute or two.
 */
import { writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { basicPolicy, groupedPolicy, noProgressPolicy, simulate } from "../src/announcer.mjs"
import { FORMS, makeTrace, TRACE_MS, TRACE_NAMES } from "../src/traces.mjs"
import { buildPages } from "./build.mjs"
import { openBrowser, replay } from "./replay-lib.mjs"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const realtime = process.argv.includes("--realtime")
const dist = await buildPages()
const browser = await openBrowser()
const version = browser.version()
const jobs = realtime
  ? TRACE_NAMES.flatMap((trace) => ["basic", "smithers", "grouped"].map((mode) => ({ mode, trace, realtime })))
  : TRACE_NAMES.flatMap((trace) => FORMS.flatMap((form) => ["typing", "in-stack", "on-answer"].flatMap((person) =>
      ["basic", "smithers", "grouped"].map((mode) => ({ mode, trace, form, person })))))
const runs = []
if (realtime) runs.push(...await Promise.all(jobs.map((job) => replay(browser, dist, job))))
else {
  const lanes = Array.from({ length: 3 }, async (_, lane) => {
    for (let at = lane; at < jobs.length; at += 3) runs[at] = await replay(browser, dist, jobs[at])
  })
  await Promise.all(lanes)
}
await browser.close()

const row = (run) => ({
  trace: `${run.trace}/${run.form}`, person: run.person, mode: run.mode, told: run.announcements, speech: `${run.estimatedSpeechSeconds}s`,
  "critical ≤1s": `${run.criticalWithin1s}/${run.critical}`, worst: run.worstLatencyMs, "agent focus moves": run.agentFocusMoves.length, letters: run.lettersTyped,
})
console.table(runs.map(row))
const count = (events, policy) => simulate(events, policy, TRACE_MS).length
const sensitivity = TRACE_NAMES.map((trace) => {
  const events = makeTrace(trace)
  return {
    trace, basic: count(events, basicPolicy()), noProgressUngrouped: count(events, noProgressPolicy()),
    ...Object.fromEntries([10, 30, 60].map((seconds) => [`grouped${seconds}s`, count(events, groupedPolicy({ digestMs: seconds * 1000 }))])),
  }
})
console.table(sensitivity)
const file = join(root, "results", realtime ? "realtime.json" : "stepped.json")
writeFileSync(file, `${JSON.stringify({ chromium: version, clock: realtime ? "real" : "stepped", runs, sensitivity }, null, 1)}\n`)
console.log(file)
