// A canvas notice must leave when its problem or Undo offer does, and only then.
// Run with: node --test apps/patterns-site/notice-browser.test.mjs
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { startStudioWithMcp } from "./tour/studio-host.mjs"

let browser, host
before(async () => {
  host = await startStudioWithMcp()
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await host?.close()
})

const start = new Date("2026-12-22T12:00:00Z").getTime()
async function open(t, [width, height], path = "/") {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 700 })
  const errors = []
  page.setDefaultTimeout(6000)
  page.on("pageerror", e => errors.push(e.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.addInitScript(() => localStorage.setItem("smithers.flows.welcome.v1", "seen"))
  // Timers stay frozen, so a notice that disappears was dismissed, not timed out.
  await page.clock.install({ time: start })
  await page.clock.pauseAt(start + 1000)
  await page.goto(host.url + path)
  await page.waitForSelector("#world .node")
  return page
}

const action = (page, key) => page.locator(`[data-action="${key}"]:visible`).first().click()
const notice = page => page.evaluate(() => {
  const el = document.querySelector("#notice")
  return el.hidden ? null : el.textContent
})
const names = page => page.locator(".node b").allTextContents()
const instructions = page => page.getByLabel("Instructions")
async function select(page, index) {
  await page.keyboard.press("Escape")
  await page.locator(`[data-node="${index}"]`).click()
}
async function emptyInstructions(page) {
  await select(page, 1)
  await instructions(page).fill("")
  await page.keyboard.press("Escape")
  await action(page, "preview")
  assert.match(await notice(page), /Fill in “Instructions” for Review changes/)
}

for (const size of [[390, 844], [1366, 768]]) {
  const at = " at " + size.join("x")

  test("a name warning stays while the name is invalid and leaves once it is valid" + at, async t => {
    const page = await open(t, size)
    await page.fill("#name", "")
    assert.equal(await notice(page), null, "editing alone does not warn")
    // Restore the draft without blurring the name, which assigns "Untitled flow".
    await page.reload()
    await page.waitForSelector("#world .node")
    assert.equal(await page.inputValue("#name"), "")
    await action(page, "preview")
    assert.match(await notice(page), /Give the flow a name/)
    await page.fill("#name", "   ")
    assert.match(await notice(page), /Give the flow a name/)
    await page.fill("#name", "Daily update")
    assert.equal(await notice(page), null)
  })

  test("an instructions warning survives other edits and leaves once filled" + at, async t => {
    const page = await open(t, size)
    await emptyInstructions(page)
    await page.keyboard.press("Escape")
    await page.fill("#name", "Renamed")
    assert.match(await notice(page), /Fill in/)
    await page.fill("#name", "")
    assert.match(await notice(page), /Fill in/, "an earlier problem does not resolve this one")
    await select(page, 1)
    await instructions(page).fill("Review the changes")
    assert.equal(await notice(page), null, "a different problem does not keep this one")
    await page.keyboard.press("Escape")
    assert.equal(await notice(page), null)
  })

  test("a warning never names a different block after a rename" + at, async t => {
    const page = await open(t, size)
    await emptyInstructions(page)
    await page.getByLabel("Block name").fill("Review updates")
    assert.equal(await notice(page), null)
    await page.keyboard.press("Escape")
    await action(page, "play")
    assert.match(await notice(page), /Fill in “Instructions” for Review updates/)
  })

  test("undo clears an empty flow warning" + at, async t => {
    const page = await open(t, size)
    const original = await names(page)
    await action(page, "new")
    await action(page, "preview")
    assert.equal(await notice(page), "Add a step after the trigger.")
    await page.fill("#name", "Still empty")
    assert.equal(await notice(page), "Add a step after the trigger.")
    await action(page, "undo")
    await action(page, "undo")
    assert.deepEqual(await names(page), original)
    assert.equal(await notice(page), null)
  })

  test("an Undo offer leaves after undo or a newer edit" + at, async t => {
    const page = await open(t, size)
    const original = await names(page)
    await action(page, "new")
    assert.equal(await notice(page), "Flow opened. Undo restores your previous draft.")
    await action(page, "undo")
    assert.deepEqual(await names(page), original)
    assert.equal(await notice(page), null)

    await select(page, 1)
    await action(page, "delete")
    assert.equal(await notice(page), "Block removed. Undo to restore.")
    await action(page, "undo")
    assert.deepEqual(await names(page), original)
    assert.equal(await notice(page), null)

    await select(page, 1)
    await action(page, "delete")
    await page.fill("#name", "Newer edit")
    assert.equal(await notice(page), null)
  })

  test("move, plan and storage notices survive unrelated edits" + at, async t => {
    const page = await open(t, size, "/?pattern=sequence")
    await page.waitForFunction(() => document.querySelector("#notice").textContent === "Opened pattern.")
    await select(page, 1)
    await page.getByLabel("Tool name").fill("fs.read")
    assert.match(await notice(page), /generated plan/)
    await page.keyboard.press("Escape")
    await page.fill("#name", "My version")
    assert.match(await notice(page), /generated plan/)
    await page.clock.runFor(3800)
    assert.equal(await notice(page), null, "ordinary notices still time out")

    await select(page, 1)
    await action(page, "move")
    await page.fill("#name", "Moving")
    await page.clock.runFor(10000)
    assert.match(await notice(page), /^Choose a \+ to move/)
    await page.keyboard.press("Escape")
    assert.equal(await notice(page), null)

    // Fill this disposable browser context's real storage, leaving no space for a draft.
    await page.evaluate(() => {
      localStorage.clear()
      for (let size = 1024 * 1024; size >= 64; size /= 2) {
        const value = "x".repeat(size)
        try {
          while (localStorage.length < 100) localStorage.setItem(String(localStorage.length), value)
        } catch (error) {
          if (error.name !== "QuotaExceededError") throw error
        }
      }
    })
    await page.fill("#name", "Unsaved")
    assert.match(await notice(page), /^Local storage unavailable/)
    await action(page, "undo")
    assert.match(await notice(page), /^Local storage unavailable/)
  })
}
