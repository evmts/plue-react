// Run with node --test apps/patterns-site/component-summary.test.mjs.
import assert from "node:assert/strict"
import { mkdirSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { standardComponents } from "./site/component-library.mjs"
import { summarize } from "./site/component-summary.mjs"
import { instantiate } from "./site/components.mjs"
import { block } from "./site/flow.mjs"
import { referenceBlock } from "./site/subflows.mjs"

const types = { html: "text/html", css: "text/css", mjs: "text/javascript", svg: "image/svg+xml", woff2: "font/woff2" }
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://localhost")
  const path = pathname === "/" ? "/index.html" : pathname
  if (!/^\/[a-zA-Z0-9/-]+\.\w+$/.test(path)) return res.writeHead(404).end()
  res.writeHead(200, { "Content-Type": types[path.split(".").at(-1)] }).end(readFileSync(new URL("./site" + path, import.meta.url)))
})
let browser, url
before(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  url = "http://127.0.0.1:" + server.address().port
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  server.close()
})

const REVIEW = standardComponents[0]
const flat = html => html.replace(/<svg.*?<\/svg>/gs, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()

test("the summary projects the resolved body of any component", () => {
  const review = flat(summarize(instantiate(REVIEW.child)).html)
  assert.match(review, /^Reviewers 3 parallel paths Correctness .*Maintainability .*Tests .*Fan in 3 inputs Verify findings .*Review checks Pass ≥ 80\/100 Checks failed\? .*Yes Human approval No Continue Review summary/)
  const always = flat(summarize(instantiate(REVIEW.child, { settings: { approval: "always", threshold: "92" } })).html)
  assert.match(always, /Review checks Pass ≥ 92\/100 Human approval/)
  assert.doesNotMatch(always, /Checks failed/)
  assert.match(flat(summarize(instantiate(standardComponents[1].child)).html), /^Sources .*Evidence .*Counterpoints .*Synthesize 2 inputs Citation check/)
})

test("lanes name their contents, and drafted names stay text", () => {
  const steps = [
    block("branch", "<img src=x>", { labels: ["Yes", "No"], lists: [[block("agent", "Fix"), block("agent", "Verify")], []] }),
    block("suite", "Suite"),
    referenceBlock({ id: REVIEW.id, name: "Nested review" })
  ]
  const { html, height } = summarize({ steps })
  assert.doesNotMatch(html, /<img|<button|tabindex/)
  assert.match(flat(html), /Yes Fix \+ 1 No No steps Suite LLM rubric .*Nested review Component/)
  assert.ok(summarize({ steps }, true).height >= height)
})

async function expanded(t, viewport, options = {}) {
  const page = await browser.newPage({ viewport, ...options })
  const errors = []
  page.setDefaultTimeout(6000)
  page.on("pageerror", error => errors.push(error.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.addInitScript(() => localStorage.setItem("smithers.flows.welcome.v1", "seen"))
  await page.goto(url)
  await page.waitForSelector("#world .node")
  if (viewport.width < 600) await page.locator('[data-action="library"]:visible').first().click()
  await page.locator(`#palette [data-component="${REVIEW.id}"]`).click()
  if (viewport.width < 600) await page.locator('[data-action="deselect"]:visible').first().click()
  await page.locator(".component-toggle").click()
  await page.locator(".component-body").waitFor()
  await page.locator('[data-action="fit"]:visible').first().click()
  await page.waitForTimeout(350)
  if (process.env.SHOTS) {
    mkdirSync(process.env.SHOTS, { recursive: true })
    await page.screenshot({ path: `${process.env.SHOTS}/summary-${viewport.width}.png` })
  }
  return page
}

// Rows are laid out by CSS but measured by the module. They must agree, and no
// text may be cut off or spill out of its row.
const layout = page => page.evaluate(() => {
  const box = el => el.getBoundingClientRect()
  const frame = box(document.querySelector(".component-frame")), pins = box(document.querySelector(".component-pins"))
  const rows = [...document.querySelectorAll(".component-body > li")].map(box)
  const scale = new DOMMatrix(getComputedStyle(document.querySelector("#world")).transform).a
  return {
    scale,
    clipped: [...document.querySelectorAll(".component-body :is(b, small)")].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.textContent),
    ordered: rows.every((row, i) => !i || row.top >= rows[i - 1].bottom),
    inside: rows.every(row => row.left >= frame.left && row.right <= frame.right && row.bottom <= pins.top),
    text: Math.min(...[...document.querySelectorAll(".component-body b")].map(el => parseFloat(getComputedStyle(el).fontSize))) * scale
  }
})

test("an expanded review is readable at fit and stays read-only", async t => {
  const page = await expanded(t, { width: 1420, height: 1000 })
  const { scale, clipped, ordered, inside, text } = await layout(page)
  assert.ok(scale >= .6, `fit zoom ${scale}`)
  assert.ok(text >= 9.5,`smallest name ${text}px`)
  assert.deepEqual(clipped, [])
  assert.ok(ordered && inside)
  assert.equal(await page.locator(".component-body :is(button, a, input, [tabindex])").count(), 0)
  assert.equal(await page.getByRole("list", { name: "Steps in Code Review" }).count(), 1)

  // A click on the summary selects the component behind it.
  await page.locator('[data-action="deselect"]:visible').first().click()
  await page.locator(".summary-lane").first().click({ force: true })
  const panel = page.locator("#inspector")
  assert.equal(await panel.locator("h2").textContent(), "Component settings")
  assert.match(await panel.locator(".component-label").innerText(), /Code Review.*Smithers · v1/s)
  assert.equal(await panel.locator(".type-label").isVisible(), false)
  assert.equal(await panel.getByRole("button", { name: "Setup", exact: true }).count(), 0)
  await page.locator('[data-component-action="inspect"]:visible').click()
  assert.match(await page.locator("#component-bar").textContent(), /read-only/)
})

test("an ordinary tool keeps its own heading and setup", async t => {
  const page = await expanded(t, { width: 1420, height: 1000 })
  await page.locator('#palette [data-kind="tool"]').click()
  const panel = page.locator("#inspector")
  assert.equal(await panel.locator("h2").textContent(), "Block settings")
  assert.match(await panel.locator(".type-label").textContent(), /Use tool/)
  assert.ok(await panel.getByRole("button", { name: "Setup", exact: true }).isVisible())
})

test("a phone shows the same summary without clipping or overflow", async t => {
  const page = await expanded(t, { width: 390, height: 844 }, { colorScheme: "dark" })
  const { clipped, ordered, inside } = await layout(page)
  assert.deepEqual(clipped, [])
  assert.ok(ordered && inside)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
})
