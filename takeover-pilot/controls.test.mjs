// Proves the browser fixture can see the failures it reports as absent. Needs PATTERNS_SITE.
import assert from "node:assert/strict"
import { test } from "node:test"
import { openStudio, sleep, startAgents } from "./fixture.mjs"
import { classify } from "./gate.mjs"

async function trial(options) {
  const studio = await openStudio(options)
  const fleet = startAgents(studio, 4, { think: [25, 75], seed: 9 })
  try {
    while (await studio.commits() < 6) await sleep(50)
    await studio.takeOver()
    const before = await studio.names()
    await sleep(700)
    const after = await studio.names(), { log, input } = await studio.data()
    const press = log.find(e => e.type === "press").t, handled = log.find(e => e.type === "takeover").t
    const { presented } = input.find(e => e.start - 1 <= handled && handled <= e.end + 1)
    return { latency: presented - press, changed: JSON.stringify(before) !== JSON.stringify(after), ...classify(log, fleet.issued) }
  } finally {
    await fleet.stop()
    await studio.close()
  }
}

test("a studio that shows the person in control but keeps applying writes is caught twice", {
  timeout: 60_000,
  // The prototype also refuses in the session and the bridge, so breaking this one check lets nothing through.
  skip: process.env.PILOT_LABEL === "prototype" && "Baseline only"
}, async () => {
  const seen = await trial({ sabotage: { file: "companion.mjs", from: "    check() {\n      if (paused) throw", to: "    check() {\n      if (false) throw" } })
  assert.ok(seen.held.length > 0)
  assert.equal(seen.changed, true)
})

test("a slow handover shows up in the paint latency", { timeout: 60_000 }, async () => {
  const seen = await trial({ sabotage: { file: "companion.mjs", from: "  function setPaused(value) {", to: "  function setPaused(value) {\n    for (const end = performance.now() + 400; performance.now() < end;);" } })
  assert.ok(seen.latency >= 400)
  assert.equal(seen.held.length, 0)
  assert.equal(seen.changed, false)
})
