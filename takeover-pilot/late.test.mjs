// What yielding means on a slow link. Holds one command frame in the tab and releases it at each point.
// PILOT_LABEL=prototype expects the fenced behavior. The baseline expectation records today's behavior.
import assert from "node:assert/strict"
import { test } from "node:test"
import { openStudio } from "./fixture.mjs"

const prototype = process.env.PILOT_LABEL === "prototype"

async function heldWrite(steps) {
  const studio = await openStudio()
  try {
    await studio.page.evaluate(() => { window.__probe.holdCommands = true })
    const answer = studio.call("update_block", { nodeIndex: 1, name: "a0-w1" })
    await studio.page.waitForFunction(() => window.__probe.held.length === 1)
    await steps(studio)
    await studio.page.evaluate(() => { window.__probe.holdCommands = false; window.__probe.held.pop()() })
    const { isError, payload } = await answer
    return { applied: (await studio.names())[0] === "a0-w1", isError, message: payload.message ?? "" }
  } finally { await studio.close() }
}

test("a write that arrives while the person has control is refused", { timeout: 30_000 }, async () => {
  const seen = await heldWrite(studio => studio.takeOver())
  assert.equal(seen.applied, false)
  assert.match(seen.message, /taken over/)
})

test("a write sent before a takeover that arrives after the resume", { timeout: 30_000 }, async () => {
  const seen = await heldWrite(async studio => { await studio.takeOver(); await studio.resume() })
  assert.equal(seen.applied, !prototype)
})

test("the same write is refused once the person has edited", { timeout: 30_000 }, async () => {
  const seen = await heldWrite(async studio => {
    await studio.takeOver()
    await studio.page.locator("#name").fill("Person edit")
    await studio.page.locator("#name").blur()
    await studio.page.locator("[data-takeover]").focus()
    await studio.resume()
  })
  assert.equal(seen.applied, false)
  assert.match(seen.message, /changed/)
})

test("a takeover that lands while the tab is checking a write's revision still stops it", { timeout: 30_000 }, async () => {
  const studio = await openStudio()
  try {
    await studio.page.evaluate(() => {
      const digest = crypto.subtle.digest.bind(crypto.subtle)
      crypto.subtle.digest = async (...args) => {
        window.checking = true
        await new Promise(done => { window.finishCheck = done })
        return digest(...args)
      }
    })
    const answer = studio.call("update_block", { nodeIndex: 1, name: "a0-w1" })
    await studio.page.waitForFunction(() => window.checking)
    await studio.takeOver()
    await studio.page.evaluate(() => window.finishCheck())
    assert.match((await answer).payload.message, /taken over/)
    assert.equal((await studio.names())[0], "a0-w0")
  } finally { await studio.close() }
})
