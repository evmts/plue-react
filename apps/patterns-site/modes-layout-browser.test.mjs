// The workspace switch lives in the header, readable and reachable at every size.
// Run with: node --test apps/patterns-site/modes-layout-browser.test.mjs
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

// Lists header and toolbar controls that are clipped, covered or cut short.
const problems = page => page.evaluate(() => {
  const found = []
  const header = document.querySelector("#top").getBoundingClientRect()
  for (const el of document.querySelectorAll("#top :is(button, input, a), .tools > :is(button, div)")) {
    const box = el.getBoundingClientRect()
    if (!box.width || !box.height) continue
    const name = el.title || el.textContent.trim() || el.id || el.getAttribute("aria-label")
    if (box.left < 0 || box.right > innerWidth) found.push(name + " leaves the screen")
    if (el.closest("#top") && box.bottom > header.bottom) found.push(name + " leaves the header")
    const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
    if (!el.contains(hit)) found.push(name + " is covered")
  }
  for (const label of document.querySelectorAll("#modes span")) {
    if (!label.getBoundingClientRect().width || label.parentElement.scrollWidth > label.parentElement.clientWidth) found.push(label.textContent + " is cut short")
  }
  if (document.querySelector("#name").clientWidth < 90) found.push("The flow name is unreadable")
  if (document.documentElement.scrollWidth > innerWidth) found.push("The page scrolls sideways")
  const rows = new Set([...document.querySelectorAll(".tools > *")].map(el => el.getBoundingClientRect()).filter(box => box.height).map(box => Math.round(box.top)))
  if (rows.size > 1) found.push("The tools take " + rows.size + " rows")
  return found
})

for (const [width, height] of [[1600, 1000], [1420, 1000], [1366, 768], [1260, 800], [1024, 768], [860, 600], [850, 600], [667, 375], [568, 320], [390, 844], [320, 568]]) {
  test(`the workspace switch fits the header at ${width}x${height}`, async t => {
    const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 700 })
    const errors = []
    page.setDefaultTimeout(6000)
    page.on("pageerror", error => errors.push(error.message))
    t.after(() => page.close())
    await page.goto(host.url)
    await page.locator('#popup.welcome [data-action="close"]').first().click()
    await page.evaluate(async () => { await document.fonts.ready })
    assert.deepEqual(await problems(page), [])
    const modes = page.getByRole("navigation", { name: "Workspace" })
    for (const name of ["Debug", "Compare", "Cache", "Build"]) {
      await modes.getByRole("button", { name, exact: true }).click()
      assert.equal(await page.locator("body").getAttribute("data-workspace"), name.toLowerCase())
      assert.deepEqual(await problems(page), [], name)
    }
    if (width <= 540) for (const button of await modes.getByRole("button").all()) assert.ok((await button.boundingBox()).height >= 38)
    assert.deepEqual(errors, [])
  })
}
