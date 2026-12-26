import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { pathToFileURL } from "node:url"
import { buildPages } from "../scripts/build.mjs"
import { openBrowser, replay } from "../scripts/replay-lib.mjs"
import { problemsWith } from "../src/study.mjs"

const skip = process.env.SMITHERS_SRC === undefined ? "SMITHERS_SRC is not set" : false
let browser, dist
before(async () => { if (!skip) { dist = await buildPages(); browser = await openBrowser() } })
after(() => browser?.close())

test("the probe sees a policy that takes focus", { skip }, async () => {
  const run = await replay(browser, dist, { mode: "steal", trace: "mixed" })
  assert.ok(run.agentFocusMoves.length > 0)
  assert.equal(run.agentFocusMoves[0].from, "composer")
  assert.ok(run.lettersTyped < 151, "typing should have been lost")
})

for (const person of ["typing", "in-stack", "on-answer"]) {
  test(`grouped, busy trace, person ${person}: focus stays, and every failure and request is told in a second`, { skip }, async () => {
    const run = await replay(browser, dist, { mode: "grouped", trace: "busy", person })
    assert.deepEqual(run.agentFocusMoves, [])
    assert.equal(run.criticalWithin1s, run.critical)
    assert.equal(run.regionsBornWithText, 0)
    if (person === "typing") assert.equal(run.lettersTyped, 151)
  })
}

test("today's stack drops focus when a focused toast's question is answered elsewhere", { skip }, async () => {
  const run = await replay(browser, dist, { mode: "smithers", trace: "busy", person: "on-answer" })
  assert.deepEqual(run.agentFocusMoves.map(({ from, to }) => [from, to]), [["Billing page/button", "body"]])
})

test("Chromium's accessibility tree has both live regions, empty, before anything is said", { skip }, async () => {
  const page = await browser.newPage()
  await page.clock.install({ time: 0 })
  await page.goto(`${pathToFileURL(join(dist, "replay.html"))}?mode=grouped&trace=quiet`)
  const cdp = await page.context().newCDPSession(page)
  const levels = []
  for (const level of ["assertive", "polite"]) {
    const { result } = await cdp.send("Runtime.evaluate", { expression: `document.querySelector('[aria-live="${level}"]')` })
    const { nodes } = await cdp.send("Accessibility.getPartialAXTree", { objectId: result.objectId, fetchRelatives: false })
    levels.push(nodes[0].properties?.find(({ name }) => name === "live")?.value.value)
    assert.equal(nodes[0].ignored, false)
    assert.equal(await page.locator(`[aria-live="${level}"]`).textContent(), "")
  }
  assert.deepEqual(levels, ["assertive", "polite"])
  await page.close()
})

test("a session runs end to end by keyboard, ends without moving focus, and an automated one is refused", { skip }, async () => {
  const page = await browser.newPage({ acceptDownloads: true })
  await page.clock.install({ time: 0 })
  await page.goto(pathToFileURL(join(dist, "session.html")).href)
  await page.getByLabel("Participant").selectOption("P2")
  await page.getByLabel("Screen reader and version").fill("none, automated check")
  await page.keyboard.press("Enter")
  for (let part = 1; part <= 6; part++) {
    await page.getByRole("button", { name: "Start" }).focus()
    await page.keyboard.press("Enter")
    await page.clock.runFor(301_000)
    const box = page.getByLabel("Type anything here while you listen")
    assert.equal(await box.evaluate((element) => element === document.activeElement), true, "the part ended and took focus")
    const next = page.getByRole("button", { name: "Go to questions" })
    await next.focus()
    await page.keyboard.press("Enter")
    for (const group of await page.getByRole("group").all()) await group.getByRole("radio").first().check()
    await page.getByRole("button", { name: "Submit answers" }).click()
  }
  const download = page.waitForEvent("download")
  await page.getByRole("button", { name: "Save answers" }).click()
  const session = JSON.parse(readFileSync(await (await download).path(), "utf8"))
  assert.deepEqual(problemsWith(session), ["driven by automation"])
  assert.equal(session.parts.length, 6)
  assert.ok(session.parts.every(({ announcements }) => announcements.length > 0))
  assert.deepEqual(session.parts.flatMap(({ focus }) => focus.filter(({ cause }) => cause === "agent")), [])
  await page.close()
})
