// Run with node --test apps/patterns-site/browser.test.mjs. Set PATTERNS_URL
// to exercise the same tests against a deployed copy in fresh browser contexts.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { exportSkill, readDraft, walk } from "./site/flow.mjs"

const types = { html: "text/html", css: "text/css", mjs: "text/javascript", svg: "image/svg+xml", woff2: "font/woff2" }
const server = createServer((req, res) => {
  const path = req.url === "/" ? "/index.html" : req.url
  if (!/^\/[a-zA-Z0-9/-]+\.\w+$/.test(path)) return res.writeHead(404).end()
  const data = readFileSync(new URL("./site" + path, import.meta.url))
  res.writeHead(200, { "Content-Type": types[path.split(".").at(-1)] }).end(data)
})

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

async function open(t, width = 1400) {
  const page = await browser.newPage({
    viewport: { width, height: 880 },
    hasTouch: width < 600,
    colorScheme: width < 600 ? "dark" : "light"
  })
  const errors = []
  page.setDefaultTimeout(6000)
  page.on("pageerror", e => errors.push(e.message))
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()) })
  page.on("response", r => { if (r.status() >= 400) errors.push(r.url()) })
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.goto(url)
  await page.waitForSelector("#world .node")
  return page
}

const action = (page, key) => page.locator(`[data-action="${key}"]:visible`).first().click()
const download = async (page, key) => {
  const [file] = await Promise.all([page.waitForEvent("download"), action(page, key)])
  return { filename: file.suggestedFilename(), contents: readFileSync(await file.path(), "utf8") }
}

test("edit and persist a branch, preview and download the actual skill and trigger", async t => {
  const page = await open(t)
  await page.locator('[data-node="1"]').click()
  await page.getByLabel("Instructions").fill('Report costs < $50 and "tax".')
  await page.locator("#name").fill("PR: price review")
  await page.locator('[data-node="0"]').click()
  await page.getByLabel("Base branch").fill("release/*")
  await page.getByLabel("Activity").selectOption("synchronize")
  await page.reload()
  await action(page, "preview")
  const content = await page.locator("#popup pre").textContent()
  assert.ok(content.includes('Report costs < $50 and "tax".'))
  await action(page, "trigger")
  const config = await download(page, "download")
  assert.deepEqual(JSON.parse(config.contents), {
    flow: "pr-price-review", title: "PR: price review", on: "github.pull_request", actions: ["synchronize"], branches: ["release/*"]
  })
  await page.keyboard.press("Escape")
  assert.deepEqual(await download(page, "export"), { filename: "SKILL.md", contents: content })
})

test("drag from library, reorder, undo and redo, prevent dropping a control inside itself", async t => {
  const page = await open(t)
  const names = () => page.locator(".node b").allTextContents()
  const original = await names()
  await action(page, "deselect")
  await page.locator("#palette [data-kind=tool]").dragTo(page.locator('[data-node="0"]'))
  assert.deepEqual(await names(), [original[0], "Use tool", ...original.slice(1)])
  await page.locator('[data-node="1"]').dragTo(page.locator('[data-node="2"]'))
  assert.deepEqual(await names(), [...original.slice(0, 2), "Use tool", ...original.slice(2)])
  await action(page, "undo")
  assert.equal((await names())[1], "Use tool")
  await action(page, "redo")
  assert.equal((await names())[2], "Use tool")
  await page.locator('[data-node="3"]').dragTo(page.locator(".route").first())
  assert.deepEqual(await names(), [...original.slice(0, 2), "Use tool", ...original.slice(2)])
  await page.locator('[data-node="2"]').click()
  await action(page, "delete")
  assert.deepEqual(await names(), original)
})

test("build from scratch, fill both paths, change trigger and reopen a downloaded draft", async t => {
  const page = await open(t)
  await action(page, "new")
  await page.locator("#palette [data-kind=schedule]").click()
  await page.getByLabel("Time (UTC)").fill("13:42")
  await page.locator(".empty-step").click()
  await page.locator("#popup [data-kind=branch]").click()
  await action(page, "preview")
  assert.match(await page.locator("#notice").textContent(), /Yes/)
  for (const [index, kind] of ["agent", "output"].entries()) {
    await page.locator(".route").nth(index).click()
    await page.locator("#popup [data-kind=" + kind + "]").click()
  }
  await action(page, "templates")
  const draft = await download(page, "save")
  await action(page, "template-research")
  await action(page, "templates")
  await page.locator("#import").setInputFiles({ name: draft.filename, mimeType: "application/json", buffer: Buffer.from(draft.contents) })
  await page.waitForSelector("#popup", { state: "hidden" })
  await action(page, "preview")
  await action(page, "trigger")
  assert.equal(JSON.parse(await page.locator("#popup pre").textContent()).cron, "42 13 * * 1-5")
})

test("small touch screen supports block insertion, the pattern guide and zoom", async t => {
  const page = await open(t, 390)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
  await page.locator(".node").nth(1).tap()
  await page.getByLabel("Instructions").fill("")
  await action(page, "export")
  assert.match(await page.locator("#notice").textContent(), /Instructions/)
  const notice = page.locator("#notice")
  assert.equal(await notice.evaluate(el => {
    el.style.pointerEvents = "auto"
    const rect = el.getBoundingClientRect()
    return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === el
  }), true)
  await page.getByLabel("Instructions").fill("Review the diff.")
  await action(page, "after")
  await page.locator("#popup [data-kind=approve]").tap()
  await action(page, "deselect")
  assert.equal(await page.locator(".node").count(), 6)
  await page.locator('button[data-action="guide"]:visible').first().tap()
  await page.locator("#search").fill("Friday update bot")
  await page.locator('.card:visible button[data-pattern="open"]').tap()
  assert.equal(await page.locator("#name").inputValue(), "Friday update bot")
  assert.equal(await page.locator(".route").count(), 3)
  await page.locator('[data-node="0"]').tap()
  assert.equal(await page.getByLabel("Time (UTC)").count(), 1)
  await action(page, "deselect")
  const zoom = await page.locator("#percent").textContent()
  await action(page, "in")
  assert.notEqual(await page.locator("#percent").textContent(), zoom)
  await action(page, "fit")
  assert.equal(await page.locator("#percent").textContent(), zoom)
})

const draft = async page => {
  await action(page, "templates")
  const file = await download(page, "save")
  await page.keyboard.press("Escape")
  return readDraft(file.contents)
}

const choosePattern = async (page, name, use) => {
  await page.locator("#search").fill(name)
  const card = page.locator(".card:visible").filter({ has: page.getByRole("heading", { name, exact: true }) })
  await card.locator(`button[data-pattern="${use}"]`).click()
  await page.waitForSelector("#guide", { state: "hidden" })
}

test("open a real scheduled pattern, edit it, export it and undo the replacement", async t => {
  const page = await open(t)
  const original = await draft(page)
  await page.locator('button[data-action="guide"]:visible').first().click()
  await choosePattern(page, "Friday update bot", "open")
  const friday = await draft(page)
  assert.equal(friday.name, "Friday update bot")
  assert.equal(friday.trigger.kind, "schedule")
  assert.equal(friday.trigger.days, "5")
  const parallel = [...walk(friday.steps)].find(step => step.kind === "parallel")
  assert.equal(parallel.lists.length, 3)
  for (const source of ["GitHub", "Linear", "Slack"]) assert.ok(JSON.stringify(parallel).includes(source))
  assert.equal((await page.locator(".node").count()), 1 + [...walk(friday.steps)].length)
  assert.deepEqual(await download(page, "export"), { filename: "SKILL.md", contents: exportSkill(friday).markdown })
  await page.keyboard.press("Escape")
  await action(page, "undo")
  assert.deepEqual(await draft(page), original)
  await action(page, "redo")
  assert.deepEqual(await draft(page), friday)
  await page.locator('[data-node="1"]').click()
  const field = page.locator('#inspector textarea').first()
  await field.fill('Use "quoted" input <safely> and preserve it.')
  const edited = await draft(page)
  assert.equal(edited.steps[0].text, 'Use "quoted" input <safely> and preserve it.')
  await page.reload()
  await page.waitForSelector("#world .node")
  assert.deepEqual(await draft(page), edited)
})

test("insert all pattern steps at the chosen slot and undo them together", async t => {
  const page = await open(t)
  const original = await draft(page)
  // Slot zero is immediately after the trigger, before the existing review.
  await page.locator('[data-slot="0"]').click()
  await page.locator('#popup [data-action="patterns"]').click()
  await choosePattern(page, "Check suite", "insert")
  const inserted = await draft(page)
  assert.equal(inserted.name, original.name)
  assert.deepEqual(inserted.trigger, original.trigger)
  const added = inserted.steps.length - original.steps.length
  assert.ok(added > 0)
  assert.deepEqual(inserted.steps.slice(added), original.steps)
  const parallel = [...walk(inserted.steps.slice(0, added))].find(step => step.kind === "parallel")
  assert.equal(parallel.lists.length, 3)
  assert.equal(await page.locator(".node").count(), 1 + [...walk(inserted.steps)].length)
  assert.deepEqual(await download(page, "export"), { filename: "SKILL.md", contents: exportSkill(inserted).markdown })
  await page.keyboard.press("Escape")
  await action(page, "undo")
  assert.deepEqual(await draft(page), original)
  await action(page, "redo")
  assert.deepEqual(await draft(page), inserted)
})

test("adding a path after deleting a middle path keeps names distinct", async t => {
  const page = await open(t)
  await page.locator('[data-node="2"]').click()
  await action(page, "extend")
  await action(page, "extend")
  await action(page, "drop-2")
  await action(page, "extend")
  assert.deepEqual(await page.locator("[data-lane]").evaluateAll(rows => rows.map(el => el.value)),
    ["Yes", "No", "Path 4", "Path 3"])
})

test("wire an output by dragging, undo it and insert a reference at the text cursor", async t => {
  const page = await open(t)
  const original = await draft(page)
  await page.locator('[data-output="1"]').dragTo(page.locator('[data-node="2"]'))
  assert.equal(await page.locator(".connection").count(), 1)
  const wired = await draft(page)
  assert.ok(wired.steps[1].text.includes("{{review-changes}}"))
  assert.equal(wired.steps[0].key, "review-changes")
  assert.ok(exportSkill(wired).markdown.includes("{{review-changes}}"))
  await action(page, "undo")
  assert.deepEqual(await draft(page), original)
  await action(page, "redo")
  assert.deepEqual(await draft(page), wired)
  await page.reload()
  await page.waitForSelector("#world .node")
  assert.deepEqual(await draft(page), wired)
  await page.locator('[data-node="2"]').click()
  const field = page.locator("#inspector textarea").first()
  await field.fill("Before  after")
  await field.focus()
  await field.press("Home")
  for (let i = 0; i < 7; i++) await field.press("ArrowRight")
  await page.locator('[data-bind="1"]').click()
  assert.equal(await field.inputValue(), "Before {{review-changes}} after")
  const inserted = await draft(page)
  assert.equal(inserted.steps[1].text, "Before {{review-changes}} after")
  await action(page, "undo")
  const undone = await draft(page)
  assert.equal(undone.steps[1].text, "Before  after")
  await action(page, "redo")
  assert.deepEqual(await draft(page), inserted)
  assert.deepEqual(await download(page, "export"), { filename: "SKILL.md", contents: exportSkill(inserted).markdown })
})
