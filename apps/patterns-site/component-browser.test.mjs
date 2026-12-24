// Run with node --test apps/patterns-site/component-browser.test.mjs.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { templates } from "./site/flow.mjs"
import { loadStandard, standardComponents } from "./site/component-library.mjs"

const types = { html: "text/html", css: "text/css", mjs: "text/javascript", svg: "image/svg+xml", woff2: "font/woff2" }
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://localhost")
  const path = pathname === "/" ? "/index.html" : pathname
  if (!/^\/[a-zA-Z0-9/-]+\.\w+$/.test(path)) return res.writeHead(404).end()
  res.writeHead(200, { "Content-Type": types[path.split(".").at(-1)] }).end(readFileSync(new URL("./site" + path, import.meta.url)))
})
const REVIEW = standardComponents[0].id
let browser, url = process.env.PATTERNS_URL
before(async () => {
  if (!url) {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
    url = "http://127.0.0.1:" + server.address().port
  }
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  server.close()
})

async function open(t, width = 1400, options = {}) {
  const page = await browser.newPage({ viewport: { width, height: 880 }, hasTouch: width < 600, colorScheme: width < 600 ? "dark" : "light", ...options })
  const errors = []
  page.setDefaultTimeout(6000)
  page.on("pageerror", error => errors.push(error.message))
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()) })
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.addInitScript(() => localStorage.setItem("smithers.flows.welcome.v1", "seen"))
  await page.goto(url)
  await page.waitForSelector("#world .node")
  return page
}
const draft = page => page.evaluate(() => JSON.parse(localStorage.getItem("smithers.patterns.draft.v1")))
const act = (page, name) => page.locator(`[data-component-action="${name}"]:visible`).first().click()
const action = (page, name) => page.locator(`[data-action="${name}"]:visible`).first().click()
const typescript = async page => {
  await page.click("#more")
  const [file] = await Promise.all([page.waitForEvent("download"), page.click("#advanced [data-source=download]")])
  return readFileSync(await file.path(), "utf8")
}
const insertReview = async page => {
  await action(page, "deselect")
  await page.locator(`#palette [data-component="${REVIEW}"]`).dragTo(page.locator('[data-node="0"]'))
  await page.waitForSelector(".node.component")
}

test("drag Code Review in, change this instance, expand it and export what the settings describe", async t => {
  const page = await open(t)
  await insertReview(page)
  const panel = page.locator("#inspector")
  await panel.getByLabel("Passing score").fill("92")
  await panel.locator('[data-set="approval"]').selectOption("always")
  await act(page, "add-path")
  await panel.locator("[data-setting=reviewers] details[open] input").first().fill("Accessibility")
  await panel.locator('[data-slot-add="checks"]').selectOption("schema")
  assert.match(await page.locator(".component-facts").textContent(), /4 reviewers.*Passing score 92.*Always.*2 additional checks/)

  await page.locator(".component-toggle").click()
  const body = page.locator(".component-body")
  assert.match(await body.textContent(), /Correctness.*Accessibility.*Schema check.*Review checks.*Human approval.*Review summary/s)
  assert.doesNotMatch(await body.textContent(), /Checks failed\?/)
  assert.equal(await page.locator(".component-toggle").getAttribute("aria-expanded"), "true")

  const source = await typescript(page)
  assert.match(source, /Accessibility/)
  assert.match(source, /Schema check/)
  assert.match(source, /92/)
  assert.doesNotMatch(source, /Subflow|Component slot/)

  await page.reload()
  await page.locator(".node.component").click()
  assert.equal(await panel.getByLabel("Passing score", { exact: true }).inputValue(), "92")
  await panel.locator('[data-component-action="reset-setting"][data-key="threshold"]').click()
  assert.equal(await panel.getByLabel("Passing score", { exact: true }).inputValue(), "80")
})

test("an invalid setting explains itself and keeps the last working value", async t => {
  const page = await open(t)
  await insertReview(page)
  const before = JSON.stringify(await draft(page))
  await page.locator('[data-set="threshold"]').fill("400")
  assert.match(await page.locator(".component-panel > [role=alert]").textContent(), /from 0 to 100/)
  assert.equal(await page.locator('[data-set="threshold"]').getAttribute("aria-invalid"), "true")
  assert.equal(JSON.stringify(await draft(page)), before)
})

test("a typed pin offers only compatible targets and connects by keyboard", async t => {
  const page = await open(t)
  await insertReview(page)
  await page.locator('[data-component-out="findings"]').first().press("Enter")
  const picker = page.locator("#popup.component-picker")
  const target = picker.getByRole("button", { name: /Draft requested changes/ })
  await target.focus()
  await page.keyboard.press("Enter")
  const flow = await draft(page)
  const [, key] = />findings=([a-z0-9-]+)/.exec(flow.steps[0].text)
  assert.ok(JSON.stringify(flow.steps.at(-1).lists).includes(`{{${key}}}`))
  await page.locator(".node.component").click()
  assert.match(await page.locator('.component-output[data-key="findings"]').textContent(), /Draft requested changes/)

  // A second review needs a pull request, not a list of findings.
  await page.locator(`#palette [data-component="${REVIEW}"]`).click()
  await page.locator('[data-component-out="findings"]').first().click()
  assert.ok(await picker.getByRole("button", { name: /Code Review · Change/ }).isDisabled())
})

test("select a range, make a component, expose a setting and undo the replacement", async t => {
  const page = await open(t)
  const original = JSON.parse(JSON.stringify(templates.review()))
  await page.locator('[data-node="1"]').click()
  await page.locator('[data-node="2"]').click({ modifiers: ["Shift"] })
  assert.match(await page.locator("#component-selection").textContent(), /4 selected/)
  await page.keyboard.press("ControlOrMeta+g")
  assert.match(await page.locator("#component-bar").textContent(), /Pull request review.*New component/s)
  await page.locator("#name").fill("Triage")
  await page.locator('[data-node="1"]').click()
  await page.locator(".component-expose").getByLabel("Role").check()
  await act(page, "save")
  assert.equal(await page.locator(".node.component b").textContent(), "Triage")
  await page.getByLabel("Role", { exact: true }).fill("Staff reviewer")
  assert.match(await typescript(page), /Staff reviewer/)
  assert.match(await page.locator("#palette").textContent(), /Mine.*Triage/s)
  for (let i = 0; i < 2; i++) await action(page, "undo")
  assert.deepEqual((await draft(page)).steps, original.steps)
  assert.equal(await page.locator(".node.component").count(), 0)
})

test("build a component from scratch with a slot, recover it after a reload and insert it", async t => {
  const page = await open(t)
  await action(page, "new-component")
  await page.locator("#name").fill("Brief")
  await page.locator(".empty-step").click()
  await page.locator("#popup [data-kind=agent]").click()
  await page.locator('#inspector textarea[data-field=text]').fill("Draft {{request}}")
  await page.locator('[data-node="0"]').click()
  await page.locator('[data-component-action="interface-add"][data-list="slots"]').click()
  assert.equal(await page.locator(".component-slot").count(), 1)
  await page.locator('[data-interface="description"]').fill("Drafts a short brief.")

  await page.reload()
  await page.waitForSelector("#component-bar:not([hidden])")
  assert.equal(await page.locator("#name").inputValue(), "Brief")
  // A slot can't be the only thing left to publish a result.
  await page.locator('[data-node="1"]').click()
  await page.getByLabel("Result as an output").check()
  await act(page, "save-insert")
  assert.equal(await page.locator(".node.component b").textContent(), "Brief")
  assert.equal((await draft(page)).name, "Pull request review")
  await page.locator('[data-slot-add="slot-1"]').selectOption("tests")
  assert.match(await typescript(page), /TestCheck = Action.make/)
})

test("inspect is read-only, fork copies, and a new version updates only the uses you choose", async t => {
  const page = await open(t)
  await insertReview(page)
  await act(page, "inspect")
  assert.match(await page.locator("#component-bar").textContent(), /read-only/)
  const count = await page.locator("#world .node").count()
  await page.locator('[data-node="1"]').click()
  await page.keyboard.press("Delete")
  assert.equal(await page.locator("#world .node").count(), count)
  await act(page, "fork-open")
  await page.locator("#name").fill("Our review")
  await act(page, "save")
  assert.match(await page.locator(".component-source").textContent(), /Mine · v2/)
  const id = async () => (await draft(page)).steps[0].text.split("\n")[0]
  const second = await id()
  await action(page, "duplicate")
  await act(page, "edit")
  await page.locator("#name").fill("Our review, revised")
  await act(page, "save")
  const flow = await draft(page)
  const ids = flow.steps.slice(0, 2).map(step => step.text.split("\n")[0])
  assert.equal(ids.filter(item => item === second).length, 1)
  await page.locator(".node.component").first().click()
  await page.getByRole("button", { name: "Use v3" }).click()
  assert.notEqual(await id(), second)
  assert.equal(loadStandard(REVIEW).name, "Code Review")
})

test("a failed save keeps the editor open and the flow unchanged", async t => {
  const page = await open(t)
  await page.locator('[data-node="1"]').click()
  await action(page, "make-component")
  await page.evaluate(() => {
    const write = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key.includes("child.v1")) throw new Error("Storage is full.")
      return write.call(this, key, value)
    }
  })
  await act(page, "save")
  assert.match(await page.locator("#component-bar [role=alert]").textContent(), /Storage is full/)
  await act(page, "cancel")
  assert.equal(await page.locator(".node.component").count(), 0)
  assert.equal(await page.locator("#world .node").count(), 5)
})

test("a phone inserts, configures and edits a component without page overflow", async t => {
  const page = await open(t, 390)
  await action(page, "library")
  await page.locator(`#palette [data-component="${REVIEW}"]`).tap()
  await page.locator('[data-set="approval"]').selectOption("never")
  await action(page, "deselect")
  await page.locator(".component-toggle").tap()
  assert.ok(await page.locator(".component-body").isVisible())
  await page.locator(".node.component").tap({ position: { x: 60, y: 40 } })
  await act(page, "fork")
  await act(page, "edit")
  await act(page, "interface")
  assert.ok(await page.getByRole("heading", { name: "Interface" }).isVisible())
  await act(page, "interface-close")
  await act(page, "save")
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
})

test("motion stops when a person asks for less of it", async t => {
  const page = await open(t, 1400, { reducedMotion: "reduce" })
  await insertReview(page)
  await page.locator(".component-toggle").click()
  assert.equal(await page.locator(".component-body").evaluate(el => getComputedStyle(el).animationName), "none")
})
