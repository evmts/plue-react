// Edit code shows the instruction it selects, so typing never replaces hidden text.
// Run with: node --test apps/patterns-site/code-selection-browser.test.mjs
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { startStudioWithMcp } from "./tour/studio-host.mjs"

let host, browser
before(async () => {
  await (await import("./build.mjs")).bundle()
  host = await startStudioWithMcp()
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await host?.close()
})

async function open(t, width, height) {
  const page = await browser.newPage({ viewport: { width, height } })
  const errors = []
  page.setDefaultTimeout(12000)
  page.on("pageerror", error => errors.push(error.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.addInitScript(() => localStorage.setItem("smithers.flows.welcome.v1", "seen"))
  await page.goto(host.url)
  await page.waitForSelector("#world .node")
  await page.evaluate(() => document.fonts.ready)
  return page
}

const raw = page => page.locator("#source textarea")
const source = (page, name) => page.click(`#source [data-source=${name}]`)
async function codeMode(page) {
  await page.click("#more")
  await page.click("#advanced [data-action=code]")
}

// Ask the browser which character is painted at each point of the textarea.
const selection = page => raw(page).evaluate(el => {
  const { left, top } = el.getBoundingClientRect()
  const { selectionStart: start, selectionEnd: end } = el
  const seen = new Set(), rows = new Set()
  for (let y = 1; y < el.clientHeight; y++) {
    for (let x = 1; x < el.clientWidth; x += 3) {
      const caret = document.caretPositionFromPoint(left + x, top + y)
      if (caret?.offsetNode !== el || caret.offset < start || caret.offset > end) continue
      seen.add(caret.offset)
      if (caret.offset === start) rows.add(y)
    }
  }
  let shown = 0
  while (seen.has(start + shown)) shown++
  return { text: el.value.slice(start, end), shown, rows: rows.size, focused: document.activeElement === el }
})

async function assertShown(page, text) {
  const actual = await selection(page)
  assert.equal(actual.text, JSON.stringify(text).slice(1, -1), "the whole instruction is selected")
  assert.ok(actual.focused, "the editor has focus")
  assert.ok(actual.rows >= 16, `the first character shows ${actual.rows}px of its line`)
  assert.ok(actual.shown >= Math.min(20, actual.text.length), `${actual.shown} characters show from the start`)
}

// Read a block's instruction from its settings, then leave it selected.
async function choose(page, index) {
  await page.click(`[data-node="${index}"]`)
  return (await page.locator("#inspector [data-field=text]").inputValue()).trim()
}

for (const [width, height] of [[1366, 768], [844, 390], [568, 320], [390, 844], [320, 568]]) {
  test(`Edit code shows the starter instruction at ${width}x${height}`, async t => {
    const page = await open(t, width, height)
    const text = await choose(page, 1)
    await page.keyboard.press("Escape")
    await codeMode(page)
    await source(page, "edit")
    await assertShown(page, text)

    // Reopening ignores where the last edit was scrolled.
    await raw(page).evaluate(el => el.scrollTo(el.scrollWidth, el.scrollHeight))
    await source(page, "cancel")
    await source(page, "edit")
    await assertShown(page, text)

    const before = await raw(page).inputValue()
    await page.keyboard.type("Check the tests.")
    assert.equal(await raw(page).inputValue(), before.replace(JSON.stringify(text), '"Check the tests."'))
    await source(page, "apply")
    await source(page, "edit")
    await assertShown(page, "Check the tests.")
    await page.click("#source [data-action=canvas]")
    await page.click("[data-action=undo]")
    assert.equal(await choose(page, 1), text)
  })
}

test("Edit code follows the selected block on a narrow screen", async t => {
  const page = await open(t, 1366, 768)
  const last = await page.locator("#world [data-node]").count() - 1
  const texts = []
  for (const index of [last, 1, last]) {
    const text = await choose(page, index)
    texts.push(text)
    await codeMode(page)
    // A phone closes block settings before More, so narrow the window here.
    await page.setViewportSize({ width: 320, height: 568 })
    await source(page, "edit")
    await assertShown(page, text)
    await page.setViewportSize({ width: 1366, height: 768 })
    await page.click("#source [data-action=canvas]")
  }
  assert.notEqual(texts[0], texts[1])
})
