// node run.mjs <profile> <agents> [takeovers]   Writes results/<PILOT_LABEL>-<profile>-<agents>.json.
// Run one at a time: a second Chromium on the same machine distorts the latency.
import { readFileSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { openStudio, random, sleep, startAgents } from "./fixture.mjs"
import { classify, LEVELS, percentile, TAKEOVERS } from "./gate.mjs"

const profiles = {
  paced: { think: [25, 75], cpu: 1 }, // The gate reads this one.
  saturated: { think: [0, 0], cpu: 1 }, // Sensitivity: agents never pause.
  "slow-cpu": { think: [25, 75], cpu: 4 } // Sensitivity: Chromium main thread throttled 4x.
}
// The read that ends each hold queues behind every earlier command, so a short hold still drains the backlog.
const HOLD_MS = 100
const [name, level, count = String(TAKEOVERS)] = process.argv.slice(2)
const profile = profiles[name], agents = Number(level), takeovers = Number(count), key = process.env.PILOT_KEY ?? "enter", label = process.env.PILOT_LABEL ?? "baseline"
if (!profile || !LEVELS.includes(agents)) throw new Error(`Usage: run.mjs <${Object.keys(profiles).join("|")}> <${LEVELS.join("|")}> [takeovers]`)

const started = Date.now()
async function measure() {
  const studio = await openStudio({ cpu: profile.cpu })
  try {
    const fleet = startAgents(studio, agents, { think: profile.think, seed: agents })
    const next = random(agents), committed = studio.commits
    const untilCommit = async from => {
      for (const end = Date.now() + 60_000; await committed() <= from;) {
        if (fleet.failure) throw fleet.failure
        if (Date.now() > end) throw new Error("Agents stopped writing after a resume.")
        await sleep(25)
      }
    }
    await untilCommit(agents)
    let changedWhileHeld = 0, wrongState = 0
    for (let k = 0; k < takeovers; k++) {
      await sleep(50 + next() * 100)
      await studio.takeOver()
      const before = await studio.names()
      await sleep(HOLD_MS)
      const after = await studio.names()
      if (JSON.stringify(before) !== JSON.stringify(after)) changedWhileHeld++
      // Second witness: the canvas must equal the commits logged before the takeover.
      const expected = Array.from({ length: 16 }, (_, i) => `a${i}-w0`)
      for (const e of (await studio.data()).log) if (e.type === "commit") expected[Number(/\d+/.exec(e.id)[0])] = e.id
      if (JSON.stringify(expected) !== JSON.stringify(after)) wrongState++
      const n = await committed()
      await studio.resume()
      await untilCommit(n)
      if ((k + 1) % 10 === 0) console.log(`${label} ${name} ${agents}: ${k + 1}/${takeovers}, ${Math.round((Date.now() - started) / 1000)}s`)
    }
    await fleet.stop()
    if (fleet.failure) throw fleet.failure
    const { log, paints, confirms, input } = await studio.data(), late = classify(log, fleet.issued)
    // The event's own timestamp must match the harness clock, or queued input would hide.
    const pressed = log.filter(e => e.type === "press")
    const inputLag = Math.max(...pressed.map((e, i) => Math.abs(e.t - studio.sends[i].t)))
    const presses = [], order = log.filter(e => e.type !== "commit" && e.type !== "refused")
    order.forEach((e, i) => { if (e.type === "takeover") presses.push({ press: order[i - 1].t, handled: e.t, paired: order[i - 1].type === "press" }) })
    const shown = paints.filter(p => p.owner === "person")
    // Paint is when the browser presented the frame after the event that handed control over (Event Timing,
    // rounded to 8 ms). It reports nothing under 16 ms, so a missing entry counts as 16 ms.
    let unreported = 0
    const latency = presses.map(({ press, handled }) => {
      const event = input.find(e => e.start - 1 <= handled && handled <= e.end + 1)
      if (!event) unreported++
      return event ? event.presented - press : Math.max(16, handled - press)
    })
    const nextTask = presses.map((p, i) => shown[i].t - p.press)
    const wrongPaint = shown.filter(p => p.label !== "You have control" || p.toggle !== "Resume agent" || p.hidden).length
    // Yield: every call sent before the press has been answered.
    const settle = presses.map(({ press }) => Math.max(0, ...fleet.calls.filter(c => c.sent < press && c.done >= press).map(c => c.done - press)))
    const confirmed = confirms.map((t, i) => t - presses[i].press)
    const outcomes = Object.groupBy(fleet.calls, c => c.outcome), ms = v => Math.round(v * 10) / 10
    return {
      agents, chromium: studio.version, takeovers: presses.length,
      p50: ms(percentile(latency, 0.5)), p95: ms(percentile(latency, 0.95)), max: ms(Math.max(...latency)),
      lateWrites: late.held.length + late.stale.length, heldWrites: late.held.length, staleWrites: late.stale.length,
      maxInputLag: ms(inputLag), wrongPaint, changedWhileHeld, wrongState, commitsBetweenPressAndHandler: late.gap.length,
      inFlightSettledP95: ms(percentile(settle, 0.95)), confirmations: confirmed.length, confirmedP95: confirmed.length ? ms(percentile(confirmed, 0.95)) : null, unreportedFrames: unreported, nextTaskP95: ms(percentile(nextTask, 0.95)),
      commits: late.commits, yielded: outcomes.yielded?.length ?? 0, stale: outcomes.stale?.length ?? 0, other: outcomes.other?.length ?? 0,
      otherMessages: [...new Set((outcomes.other ?? []).map(c => c.message))],
      valid: presses.length === takeovers && unreported <= takeovers / 20 && pressed.length === studio.sends.length && inputLag < 50 && shown.length === takeovers && presses.every(p => p.paired) && late.commits > takeovers
        && (outcomes.yielded?.length ?? 0) > 0 && !studio.errors.length && !changedWhileHeld && !wrongState,
      pageErrors: studio.errors, latencyMs: latency.map(ms)
    }
  } catch (error) {
    // Live agents would keep the server open.
    console.error(error)
    process.exit(1)
  } finally { await studio.close() }
}

const row = await measure()
const sha = file => createHash("sha256").update(readFileSync(resolve(process.env.PATTERNS_SITE, file))).digest("hex")
const files = ["site/agent-overlay.mjs", "site/companion.mjs", "site/mcp-bridge.mjs", "site/studio.mjs", "session-core.mjs", "tour/studio-host.mjs"]
const { latencyMs, ...summary } = row
console.log(label, name, JSON.stringify(summary), Math.round((Date.now() - started) / 1000) + "s")
if (takeovers >= TAKEOVERS) writeFileSync(new URL(`results/${label}-${name}-${agents}.json`, import.meta.url), JSON.stringify({
  label, profile: name, ...profile, holdMs: HOLD_MS, key, node: process.version, chromium: row.chromium,
  sources: Object.fromEntries(files.map(f => [f, sha(f)])), row
}, (key, value) => key === "latencyMs" ? value.join(" ") : value, 2) + "\n")
process.exit(0)
