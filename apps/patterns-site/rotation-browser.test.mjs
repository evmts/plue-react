// Keyboard focus must survive the switch between the phone sheet and the desktop sidebar.
// Run with: node --test apps/patterns-site/rotation-browser.test.mjs
import { toolbarAction } from "./tour/toolbar-actions.mjs"
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { startStudioWithMcp } from "./tour/studio-host.mjs"

const phone = { width: 390, height: 780 }, desktop = { width: 1360, height: 640 }

let browser, host
before(async () => {
  await (await import("./build.mjs")).bundle()
  host = await startStudioWithMcp()
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await host?.close()
})

async function open(t, viewport) {
  const page = await browser.newPage({ viewport, reducedMotion: "reduce" })
  const errors = []
  page.setDefaultTimeout(6000)
  page.on("pageerror", e => errors.push(e.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.goto(host.url)
  await page.locator('#popup.welcome [data-action="close"]').first().click()
  return page
}

// The resize can land after setViewportSize returns, and the browser drops focus
// from hidden elements after layout, so wait for the width and then two frames.
async function resize(page, viewport) {
  await page.setViewportSize(viewport)
  await page.waitForFunction(width => innerWidth === width, viewport.width)
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
}

const focused = (page, selector) => page.evaluate(selector => document.activeElement.matches(selector), selector)
const library = page => page.locator("#library")
const inspector = page => page.locator("#inspector")

test("an open block library keeps focus from phone to desktop and back", async t => {
  const page = await open(t, { width: 375, height: 800 })
  await page.locator('[data-action="library"]').press("Enter")
  assert.ok(await focused(page, '[data-action="close-library"]'))

  await resize(page, desktop)
  assert.ok(await focused(page, "#find"), "search replaces the hidden close button")
  assert.equal(await library(page).getAttribute("role"), null)
  await page.keyboard.type("app")

  await resize(page, phone)
  assert.ok(await library(page).isVisible())
  assert.equal(await library(page).getAttribute("role"), "dialog")
  assert.ok(await focused(page, "#find"))
  await page.keyboard.type("roval")
  assert.equal(await page.inputValue("#find"), "approval")

  await page.keyboard.press("Escape")
  assert.ok(await library(page).isHidden())
  assert.ok(await focused(page, '[data-action="library"]'))
  assert.ok(await inspector(page).isHidden(), "nothing was selected")
})

test("typing in desktop search continues in the phone sheet", async t => {
  const page = await open(t, desktop)
  await page.locator('#inspector [data-action="deselect"]').click()
  await page.locator("#find").fill("approval")
  await page.keyboard.press("ArrowLeft")
  await resize(page, phone)
  assert.ok(await library(page).isVisible())
  assert.ok(await focused(page, "#find"))
  assert.equal(await page.inputValue("#find"), "approval")
  assert.equal(await page.locator("#find").evaluate(el => el.selectionStart), 7, "the caret stays put")

  await page.locator('[data-action="close-library"]').press("Enter")
  assert.ok(await library(page).isHidden())
  assert.ok(await focused(page, '[data-action="library"]'), "focus returns to Blocks")
  await page.keyboard.press("Enter")
  assert.equal(await page.inputValue("#find"), "approval")
})

test("an open inspector takes priority over search and keeps the selection", async t => {
  const page = await open(t, desktop)
  const selected = () => page.locator('#world [data-node][aria-pressed="true"]').getAttribute("data-node")
  const before = await selected()
  await page.locator("#find").fill("approval")
  await resize(page, phone)
  assert.ok(await library(page).isHidden())
  assert.ok(await focused(page, '#inspector [data-action="deselect"]'))
  assert.equal(await selected(), before)
  assert.equal(await page.inputValue("#find"), "approval")
})

test("resizing leaves focus outside the library alone", async t => {
  const page = await open(t, desktop)
  const stays = async selector => {
    for (const viewport of [phone, desktop]) {
      await resize(page, viewport)
      assert.ok(await focused(page, selector), `${selector} at ${viewport.width}`)
      assert.ok(!await page.locator("#library.open").count(), "the library stays closed")
    }
  }
  // The inspector is open here, and the flow name stays usable above it.
  await page.locator("#name").focus()
  await stays("#name")

  await page.locator('#inspector [data-action="deselect"]').click()
  await page.locator("#find").fill("approval")
  await toolbarAction(page, "guide")
  await page.locator('[data-action="my-flows"]').click()
  await page.locator("#variant-name").focus()
  await page.evaluate(() => { document.activeElement.dataset.probe = "dialog" })
  await stays('#guide [data-probe="dialog"]')
  await page.keyboard.press("Escape")

  await toolbarAction(page, "create-flow")
  await page.locator(".cfw-request").fill("Review open issues")
  await stays(".cfw-request")
})

test("a focused search result remains usable when the library becomes a sheet", async t => {
  const page = await open(t, desktop)
  await page.locator('#inspector [data-action="deselect"]').click()
  await page.locator("#find").fill("approval")
  const result = page.locator("#palette button").first()
  await result.focus()
  // Include both edges of the breakpoint. A blur before the media event
  // leaves the page body focused and the result unavailable to Enter.
  for (const width of [850, 851, 849, desktop.width, phone.width]) {
    await resize(page, { width, height: phone.height })
    assert.equal(await library(page).getAttribute("role"), width <= 850 ? "dialog" : null)
    assert.ok(await result.evaluate(el => el === document.activeElement), "focused result at " + width)
  }
  const count = await page.locator("#world .node").count()
  await page.keyboard.press("Enter")
  assert.equal(await page.locator("#world .node").count(), count + 1)
  assert.ok(await library(page).isHidden())
  assert.ok(await inspector(page).isVisible())
})

test("resizing while editing code keeps focus and the unsaved selection", async t => {
  const page = await open(t, desktop)
  await page.locator("#more").click()
  await page.locator('[data-action="code"]').click()
  await page.locator('[data-source="edit"]').click()
  const source = page.locator("#source textarea")
  await page.keyboard.type("An unfinished edit")
  await page.keyboard.press("Shift+ArrowLeft")
  const selection = () => source.evaluate(el => [el.value, el.selectionStart, el.selectionEnd])
  const before = await selection()
  assert.ok(before[0].includes("An unfinished edit"))
  for (const viewport of [phone, desktop]) {
    await resize(page, viewport)
    assert.ok(await focused(page, "#source textarea"))
    assert.deepEqual(await selection(), before)
    assert.equal(await library(page).getAttribute("role"), null)
  }
})
