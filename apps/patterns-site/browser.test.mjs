// Run with node --test apps/patterns-site/browser.test.mjs. Set PATTERNS_URL
// to exercise the same tests against a deployed copy in fresh browser contexts.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { exportTypeScript, installCommand, installTargets, skillBundleZip } from "./site/codegen.mjs"
import { block as runBlock, exportSkill, readDraft, walk } from "./site/flow.mjs"

const types = { html: "text/html", css: "text/css", mjs: "text/javascript", svg: "image/svg+xml", woff2: "font/woff2" }
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://localhost")
  const path = pathname === "/" ? "/index.html" : pathname
  if (!/^\/[a-zA-Z0-9/-]+\.\w+$/.test(path)) return res.writeHead(404).end()
  const data = readFileSync(new URL("./site" + path, import.meta.url))
  res.writeHead(200, { "Content-Type": types[path.split(".").at(-1)] }).end(data)
})

let browser, url = process.env.PATTERNS_URL
before(async () => {
  if (!url) {
    await (await import("./build.mjs")).bundle()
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
  page.on("requestfailed", r => errors.push(r.failure().errorText + " " + r.url()))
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

async function prepareRun(page, steps, input, manual = true) {
  const flow = { name: "Human driven engine test", trigger: runBlock("manual"), steps }
  await action(page, "templates")
  await page.locator("#import").setInputFiles({
    name: "engine-test.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(flow))
  })
  await page.waitForSelector("#popup", { state: "hidden" })
  await action(page, "play")
  await page.locator("#playback").waitFor({ state: "visible" })
  await page.locator("#run-input").fill(input)
  if (manual && await page.locator("#manual-paths").count()) await page.locator("#manual-paths").check()
  await page.locator("#start-run").click()
}

async function toolResult(page, text, value) {
  const question = page.locator("#trace .question").filter({ hasText: text })
  await question.locator("textarea").fill(value)
  await question.getByRole("button", { name: "Continue", exact: true }).click()
}

async function runStatus(page, text) {
  await page.waitForFunction(expected => document.querySelector("#run-status")?.textContent.includes(expected), text)
}

test("live engine substitutes actual outputs and executes only the selected branch", async t => {
  const page = await open(t)
  await prepareRun(page, [
    runBlock("tool", "Read request", { key: "request", text: "Read {{input}}" }),
    runBlock("branch", "Route request", { text: "Route {{request}}", lists: [
      [runBlock("tool", "Chosen action", { text: "Handle {{request}} for {{input}}" })],
      [runBlock("tool", "Untaken action", { text: "Never execute this path." })]
    ] })
  ], "actual-input-947")
  await toolResult(page, "Read actual-input-947", "actual-output-285")
  const route = page.locator("#trace .question").filter({ hasText: "Route actual-output-285" })
  await route.getByRole("button", { name: "Yes", exact: true }).click()
  await toolResult(page, "Handle actual-output-285 for actual-input-947", "handled-result")
  await runStatus(page, "Completed")
  assert.equal(await page.locator("#trace .question").count(), 0)
  assert.doesNotMatch(await page.locator("#trace").textContent(), /Never execute this path/)
  assert.ok(await page.locator('#trace details[data-status="done"]').count() >= 3)
  assert.ok((await page.locator("#trace").textContent()).includes("handled-result"))
})

test("live engine repeats real tool work and exits before the configured limit", async t => {
  const page = await open(t)
  await prepareRun(page, [
    runBlock("repeat", "Revise until ready", { limit: "4", text: "Is the result ready?", lists: [
      [runBlock("tool", "Revise", { text: "Produce the next revision." })]
    ] }),
    runBlock("tool", "After repeat", { text: "Read the final revision." })
  ], "initial-revision")
  await toolResult(page, "Produce the next revision.", "revision-one")
  await page.locator("#trace .question").getByRole("button", { name: "No", exact: true }).click()
  await toolResult(page, "Produce the next revision.", "revision-two")
  await page.locator("#trace .question").getByRole("button", { name: "Yes", exact: true }).click()
  const finalQuestion = page.locator("#trace .question").filter({ hasText: "Read the final revision." })
  await finalQuestion.waitFor({ state: "visible" })
  assert.ok((await finalQuestion.textContent()).includes("revision-two"))
  await toolResult(page, "Read the final revision.", "finished-with-two-passes")
  await runStatus(page, "Completed")
  assert.equal(await page.locator("#trace .question").count(), 0)
  assert.doesNotMatch(await page.locator("#trace").textContent(), /Pass 3|Pass 4/)
})

test("live engine stops a paused tool and declining approval protects subsequent actions and private data", async t => {
  const page = await open(t)
  await prepareRun(page, [runBlock("tool", "Paused tool", { text: "Wait for a real result." })], "stop-input-secret-927")
  await page.locator("#trace .question textarea").waitFor({ state: "visible" })
  await page.locator("#stop-run").click()
  await runStatus(page, "Stopped")
  assert.equal(await page.locator("#trace .question").count(), 0)
  await page.keyboard.press("Escape")
  await prepareRun(page, [
    runBlock("tool", "Read confidential data", { text: "Read only the supplied data." }),
    runBlock("approve", "Authorize action", { text: "Approve the next action?" }),
    runBlock("tool", "Protected action", { text: "Protected action must not start after decline." })
  ], "private-run-input-753")
  await toolResult(page, "Read only the supplied data.", "private-run-output-864")
  await page.locator("#trace .question").getByRole("button", { name: "Decline", exact: true }).click()
  await runStatus(page, "declined")
  assert.doesNotMatch(await page.locator("#trace").textContent(), /Protected action must not start/)
  assert.equal(await page.locator("#trace .question").count(), 0)
  const stored = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }))
  assert.doesNotMatch(stored, /private-run-input-753|private-run-output-864|stop-input-secret-927/)
  await page.keyboard.press("Escape")
  const saved = JSON.stringify(await draft(page))
  assert.doesNotMatch(saved, /private-run-input-753|private-run-output-864|stop-input-secret-927/)
  await page.reload()
  await page.waitForSelector("#world .node")
  assert.doesNotMatch(await page.locator("body").textContent(), /private-run-input-753|private-run-output-864/)
})

if (process.env.SMITHERS_LIVE_MODEL_TESTS === "1") {
  test("real on-device agent streams text and a second agent receives its named output", async t => {
    const page = await open(t)
    page.setDefaultTimeout(240000)
    await page.evaluate(() => {
      const trace = document.querySelector("#playback")
      new MutationObserver(changes => {
        if (changes.some(change => change.oldValue === "writing")) trace.dataset.streamed = "yes"
      }).observe(trace, { subtree: true, attributes: true, attributeFilter: ["data-status"], attributeOldValue: true })
    })
    await prepareRun(page, [
      runBlock("agent", "Extract", { key: "fruit", text: "Reply only with the fruit name from the data, in uppercase." }),
      runBlock("agent", "Echo", { text: "Repeat this word exactly: {{fruit}}" })
    ], "The fruit is APRICOT.")
    await page.locator("#playback .foot").waitFor()
    assert.equal(await page.locator("#run-status").textContent(), "Completed")
    assert.equal(await page.locator("#playback").getAttribute("data-streamed"), "yes")
    const rows = page.locator('#trace details[data-status="done"]')
    assert.equal(await rows.count(), 3)
    assert.match(await rows.nth(1).textContent(), /apricot/i)
    assert.match(await rows.nth(2).textContent(), /apricot/i)
    await page.keyboard.press("Escape")
    await action(page, "generate")
    await page.locator("#description").fill("Every Friday, summarize this week's meeting notes and list the next actions.")
    await page.locator("#use-model").check()
    await page.locator("#generate").click()
    await page.locator('#generate').filter({hasText: "Generate draft"}).waitFor()
    assert.equal(await page.locator("#use-draft").isVisible(), true, await page.locator("#generate-status").textContent())
    await page.locator("#use-draft").click()
    const generated = await draft(page)
    assert.equal(generated.trigger.days, "5")
    assert.match(generated.steps.map(s => s.text).join(" "), /meeting|notes|summary|actions/i)
    assert.doesNotThrow(() => exportSkill(generated))
    await prepareRun(page, [runBlock("branch", "Choose a path", {
      text: "Does this message contain the word apricot?",
      lists: [[runBlock("approve", "Fruit detected")], [runBlock("approve", "No fruit detected")]]
    })], "apricot", false)
    await page.locator("#trace .question").waitFor()
    assert.equal(await page.locator("#trace .question").count(), 1)
    assert.match(await page.locator("#trace").textContent(), /Taking (Yes|No)/)
    await page.locator(".question button").first().click()
    await runStatus(page, "Completed")
  })
}

test("run history is downloadable and a second run uses fresh input", async t => {
  const page = await open(t, 390)
  await prepareRun(page, [runBlock("approve", "Review", { text: "Review {{input}}" })], "first example")
  await page.locator(".question button").first().click()
  await runStatus(page, "Completed")
  const [file] = await Promise.all([page.waitForEvent("download"), page.locator("#save-run").click()])
  const run = JSON.parse(readFileSync(await file.path(), "utf8"))
  assert.equal(run.status, "Completed")
  assert.equal(run.events.at(-1).text, "first example")
  await page.locator("#another-run").click()
  await page.locator("#run-input").fill("a different example")
  await page.locator("#start-run").click()
  await page.locator(".question").waitFor()
  assert.match(await page.locator(".question").textContent(), /a different example/)
  assert.doesNotMatch(await page.locator("#trace").textContent(), /first example/)
})

test("a deeply repeated flow is rejected before the first action", async t => {
  const page = await open(t)
  const repeat = inner => runBlock("repeat", "Loop", { limit: "20", lists: [[inner]] })
  await prepareRun(page, [repeat(repeat(runBlock("tool", "Never start")))], "test")
  await runStatus(page, "512 actions")
  assert.equal(await page.locator(".question").count(), 0)
})

test("replacing a flow with a downstream block selected clears stale output controls", async t => {
  const page = await open(t)
  await page.locator('[data-node="2"]').click()
  await page.locator('[data-bind="1"]').waitFor()
  await action(page, "new")
  assert.equal(await page.locator("#name").inputValue(), "Untitled flow")
  assert.equal(await page.locator("#inspector").isVisible(), false)
  await action(page, "undo")
  assert.equal(await page.locator("#world .node").count(), 5)
})

test("generate previews paths, invalidates a stale plan and opens one undoable draft", async t => {
  const page = await open(t)
  const before = await draft(page)
  await action(page, "generate")
  await page.locator('[data-example="0"]').click()
  await page.locator("#generate").click()
  assert.match(await page.locator("#proposal").textContent(), /Path 2/)
  assert.equal(await page.locator("#name").inputValue(), before.name)
  await page.locator("#description").fill("On a push to main, review files, then return the summary")
  assert.equal(await page.locator("#use-draft").isVisible(), false)
  await page.locator("#generate").click()
  await page.locator("#use-draft").click()
  const made = await draft(page)
  assert.equal(made.trigger.kind, "push")
  assert.deepEqual(made.steps.map(s => s.kind), ["agent", "output"])
  await action(page, "undo")
  assert.deepEqual(await draft(page), before)
})

test("on small screens a description is inert text and cancel preserves the current flow", async t => {
  const page = await open(t, 320)
  const name = page.locator("#name")
  const before = await name.inputValue()
  assert.ok((await name.boundingBox()).y < (await page.locator("#top").boundingBox()).height)
  await action(page, "generate")
  await page.locator("#description").fill('Review <img src=x onerror="throw Error(1)"> then write a digest')
  await page.locator("#generate").click()
  assert.equal(await page.locator("#proposal img").count(), 0)
  assert.match(await page.locator("#proposal").textContent(), /<img/)
  await page.keyboard.press("Escape")
  assert.equal(await name.inputValue(), before)
})

test("all 208 editable patterns compile into browser Smithers plans with canvas block order", async t => {
  const page = await open(t)
  const checked = await page.evaluate(async () => {
    const { plan } = await import("./smithers-runtime.mjs")
    const { patternFlow } = await import("./patterns.mjs")
    const { draw } = await import("./canvas.mjs")
    const cards = JSON.parse(document.querySelector("#catalog-data").textContent).sections.flatMap(s => s.items)
    return cards.map(card => {
      const draft = patternFlow(card)
      const compiled = plan(draft.steps, "test input")
      const nodes = draw(draft).nodes.slice(1)
      if (!compiled.body || compiled.steps.length !== nodes.length ||
        !compiled.steps.every((step, i) => step === nodes[i].step)) throw new Error(card.name)
      return draft.name
    })
  })
  assert.equal(new Set(checked).size, 208)
})

test("two human decisions in a parallel group can be answered independently and cancellation stops both", async t => {
  const page = await open(t)
  await prepareRun(page, [runBlock("parallel", "Check two sources", { lists: [
    [runBlock("tool", "Read first", { text: "Collect source one." })],
    [runBlock("tool", "Read second", { text: "Collect source two." })]
  ] })], "same-input")
  await page.locator("#trace .question").nth(1).waitFor()
  assert.equal(await page.locator('#world [data-status="waiting"]').count(), 2)
  await toolResult(page, "Collect source two", "result two")
  assert.equal(await page.locator("#trace .question").count(), 1)
  await page.locator("#stop-run").click()
  await runStatus(page, "Stopped")
  assert.equal(await page.locator("#trace .question").count(), 0)
  assert.equal(await page.locator('#world [data-status="waiting"]').count(), 0)
})

test("export confirms download, keeps Copy icon, selects broken blocks and flags invalid connections on canvas", async t => {
  const page = await open(t)
  // Export skill downloads and shows confirmation status
  const file = await download(page, "export")
  assert.equal(file.filename, "SKILL.md")
  assert.match(await page.locator("#popup .export-status").textContent(), /Downloaded SKILL\.md/)
  assert.equal(await page.locator("#notice").isVisible(), false)
  // Copy keeps SVG icon intact
  await action(page, "copy")
  assert.equal(await page.locator('#popup [data-action="copy"] svg').count(), 1)
  await page.keyboard.press("Escape")

  // Wire output at cursor 0 inserts trailing space instead of gluing text
  await page.locator('[data-node="2"]').click()
  await page.locator('[data-bind="1"]').click()
  assert.match(await page.locator("#inspector textarea").first().inputValue(), /^\{\{review-changes\}\} Did /)

  // Deleting upstream block flags downstream block on canvas and export selects it
  await page.locator('[data-node="1"]').click()
  await action(page, "delete")
  assert.equal(await page.locator(".node.invalid").count(), 1)
  await action(page, "export")
  assert.match(await page.locator("#notice").textContent(), /review-changes/)
  assert.equal(await page.locator("#inspector").isVisible(), true)
  assert.equal(await page.locator('[data-node="1"]').getAttribute("aria-pressed"), "true")
})

test("pattern library pluralizes 1 result, resets search on reopen, and generate keeps its icon", async t => {
  const page = await open(t)
  await page.locator('button[data-action="guide"]:visible').first().click()
  await page.locator("#search").fill("Friday update bot")
  assert.equal(await page.locator("#visible-count").textContent(), "1 pattern")
  await page.locator('#guide [data-action="close"]').click()
  await page.waitForSelector("#guide", { state: "hidden" })
  await page.locator('button[data-action="guide"]:visible').first().click()
  assert.equal(await page.locator("#search").inputValue(), "")
  assert.equal(await page.locator("#visible-count").textContent(), "208 patterns")
  await page.locator('#guide [data-action="close"]').click()
  await page.waitForSelector("#guide", { state: "hidden" })

  await action(page, "generate")
  await page.locator('[data-example="2"]').click()
  await page.locator("#generate").click()
  assert.equal(await page.locator("#generate svg").count(), 1)
  await page.keyboard.press("Escape")
})

const clipboard = page => page.evaluate(() => navigator.clipboard.readText())
const grantClipboard = page => page.context().grantPermissions(["clipboard-read", "clipboard-write"])
const previewText = page => page.locator("#popup pre").textContent()

test("export tabs copy exact artifacts, switch install targets and download the complete ZIP", async t => {
  const page = await open(t)
  await grantClipboard(page)
  const flow = await draft(page)
  const output = exportSkill(flow), ts = exportTypeScript(flow)
  await action(page, "preview")
  assert.deepEqual(await page.getByRole("tab").allInnerTexts(), ["SKILL.md", "Install", "Smithers TS", "Trigger"])
  assert.equal(await page.locator(".tabs .dot").count(), 1)
  assert.equal(await previewText(page), output.markdown)
  const [zip] = await Promise.all([page.waitForEvent("download"), action(page, "download-zip")])
  assert.equal(zip.suggestedFilename(), output.name + ".zip")
  assert.deepEqual(readFileSync(await zip.path()), Buffer.from(skillBundleZip(output, ts)))
  await action(page, "install")
  assert.equal(await page.locator('[data-action="mcp-install"]').count(), 0)
  for (const [key, spec] of Object.entries(installTargets)) {
    await action(page, "install-target-" + key)
    const command = installCommand(output, key)
    assert.equal(await page.locator(".pills [aria-pressed=true]:visible").innerText(), spec.label)
    assert.ok((await page.locator("#export-panel p").innerText()).includes(spec.dir(output.name) + "/SKILL.md"))
    assert.equal(await previewText(page), command)
    await action(page, "copy")
    await page.locator("[data-action=copy]").filter({ hasText: "Copied" }).waitFor()
    assert.equal(await clipboard(page), command)
  }
  await action(page, "typescript")
  assert.equal(await previewText(page), ts)
  assert.deepEqual(await download(page, "download"), { filename: "flow.ts", contents: ts })
  await page.getByRole("tab", { name: "Smithers TS" }).press("ArrowRight")
  assert.equal(await previewText(page), JSON.stringify(output.trigger, null, 2))
  await page.keyboard.press("ArrowRight")
  assert.equal(await previewText(page), output.markdown)
})

test("a copied flow opens at boot and on hash change, leaving the local draft recoverable", async t => {
  const page = await open(t)
  await grantClipboard(page)
  await page.locator("#name").fill("Shared review 🌿")
  const expected = await draft(page)
  await action(page, "share")
  await page.locator("#notice").filter({ hasText: "Share link copied" }).waitFor()
  const shared = await clipboard(page)
  assert.match(new URL(shared).hash, /^#flow=/)
  await action(page, "new")
  await page.goto(shared)
  await page.locator("#notice").filter({ hasText: "Opened shared flow." }).waitFor()
  assert.deepEqual(await draft(page), expected)
  await page.reload()
  await page.waitForFunction(() => document.querySelector("#name").value === "Shared review 🌿")
  assert.deepEqual(await draft(page), expected)
  await action(page, "undo")
  assert.equal(await page.locator("#name").inputValue(), "Untitled flow")
  assert.equal(new URL(page.url()).hash, "")
  await page.goto(shared)
  await page.locator("#notice").filter({ hasText: "Opened shared flow." }).waitFor()
  await page.evaluate(() => { location.hash = "flow=z.AA" })
  await page.locator("#notice").filter({ hasText: "Couldn’t open" }).waitFor()
  assert.deepEqual(await draft(page), expected)
  await page.goto(new URL("?pattern=friday-update-bot", url).href)
  await page.locator("#notice").filter({ hasText: "Opened pattern." }).waitFor()
  assert.equal(await page.locator("#name").inputValue(), "Friday update bot")
  assert.equal(await page.locator(".route").count(), 3)
  await page.fill("#name", "Edited Friday")
  assert.equal(new URL(page.url()).searchParams.has("pattern"), false)
  await page.reload()
  assert.equal(await page.locator("#name").inputValue(), "Edited Friday")
})

test("paste, edit, reopen and drop Markdown skills or JSON on the canvas", async t => {
  const page = await open(t)
  const markdown = '---\nname: "summarize"\nmodel: petite\n---\n# Summarize\n## Analyze\nRead the <notes>.\n## Output\nReturn one paragraph.'
  await action(page, "templates")
  await action(page, "import-skill")
  await action(page, "apply-import-skill")
  assert.match(await page.locator("#popup [role=alert]").innerText(), /non-empty/)
  await page.locator("#skill-import-text").fill(markdown)
  await action(page, "apply-import-skill")
  assert.deepEqual(await page.locator(".node b").allTextContents(), ["Start", "Analyze", "Output"])
  await page.locator('[data-node="1"]').click()
  assert.equal(await page.getByLabel("Instructions").inputValue(), "Read the <notes>.")
  await page.getByLabel("Instructions").fill("Extract three findings.")
  const edited = await draft(page)
  const exported = exportSkill(edited).markdown
  await action(page, "new")
  await action(page, "templates")
  await page.locator("#import").setInputFiles({ name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from(exported) })
  await page.waitForSelector("#popup", { state: "hidden" })
  assert.equal(exportSkill(await draft(page)).markdown, exported)
  for (const [name, text, expected] of [["skill.markdown", markdown, "Read the <notes>."], ["draft.json", JSON.stringify(edited), "Extract three findings."]]) {
    const dataTransfer = await page.evaluateHandle(([name, text]) => {
      const data = new DataTransfer()
      data.items.add(new File([text], name))
      return data
    }, [name, text])
    const canvas = page.locator("#canvas")
    await canvas.dispatchEvent("dragover", { dataTransfer })
    assert.equal(await page.locator("#canvas.drop-file").count(), 1)
    await canvas.dispatchEvent("drop", { dataTransfer })
    await dataTransfer.dispose()
    await page.waitForFunction(text => JSON.parse(localStorage.getItem("smithers.patterns.draft.v1")).steps[0].text === text, expected)
    assert.equal(await page.locator("#canvas.drop-file").count(), 0)
  }
})

test("skill settings, named trigger chips and expected output survive editing, export and undo", async t => {
  const page = await open(t)
  await action(page, "skill-settings")
  await page.getByLabel("Allowed tools").fill("Read Grep Glob")
  await page.getByLabel("Capabilities").fill("fs.read, git.read web.read")
  await page.getByLabel("Preferred model").fill("claude-sonnet-4-6")
  await page.getByLabel("Disable automatic model invocation").check()
  await action(page, "save-skill-settings")
  assert.equal(await page.locator('[data-action=skill-settings].configured').count(), 1)
  await action(page, "undo")
  assert.equal((await draft(page)).skill, undefined)
  await action(page, "redo")
  await page.locator("#palette [data-kind=manual]").click()
  await action(page, "add-input")
  await page.getByLabel("Input 1 key").fill("topic")
  await page.getByLabel("Input 1 label").fill("Review topic")
  await action(page, "add-input")
  await page.getByLabel("Input 2 key").fill("topic")
  assert.match(await page.locator(".named-inputs [role=alert]").innerText(), /unique/)
  await action(page, "remove-input-1")
  await page.locator('[data-node="1"]').click()
  const field = page.getByLabel("Instructions")
  await field.fill("Review")
  const chip = page.locator('[data-bind-key="topic"]')
  await chip.click()
  assert.equal(await field.inputValue(), "Review {{topic}}")
  assert.equal(await page.locator(".bindings .connected").innerText(), "Review topic")
  assert.equal(await page.locator(".connection").count(), 1)
  await field.fill("Review")
  await chip.dragTo(field)
  assert.equal(await field.inputValue(), "Review {{topic}}")
  await page.selectOption('[data-field="format"]', "json")
  await page.fill('[data-field="fields"]', "summary, risk")
  await page.reload()
  await action(page, "preview")
  const md = await previewText(page)
  assert.equal(await page.locator(".tabs .dot").count(), 0)
  for (const expected of ['allowed-tools: "Read Grep Glob"', 'model: "claude-sonnet-4-6"', "disable-model-invocation: true",
    '  - "fs.read"\n  - "git.read"\n  - "web.read"', "Named inputs: `topic` (Review topic)", "Review {{topic}}", "Return valid JSON with keys: summary, risk."]) {
    assert.ok(md.includes(expected), expected)
  }
  await page.keyboard.press("Escape")
  await action(page, "skill-settings")
  for (const field of await page.locator('#skill-settings input[type="text"]').all()) await field.fill("")
  await page.getByLabel("Disable automatic model invocation").uncheck()
  await action(page, "save-skill-settings")
  assert.equal((await draft(page)).skill, undefined)
})

test("instant dry run resolves named inputs, previews prompts and only follows the chosen branch without model requests", async t => {
  const page = await open(t)
  const requests = []
  page.on("request", request => requests.push(request.url()))
  await page.locator("#palette [data-kind=manual]").click()
  await action(page, "add-input")
  await page.getByLabel("Input 1 key").fill("repo")
  await page.getByLabel("Input 1 label").fill("Repository")
  await page.locator('[data-node="1"]').click()
  await page.getByLabel("Instructions").fill("Check changes in {{repo}}.")
  await action(page, "play")
  assert.equal(await page.locator('[data-run-mode=local]').getAttribute("aria-pressed"), "true")
  const notice = page.getByText(/492 MB/)
  assert.equal(await notice.isVisible(), true)
  await page.locator("[data-run-mode=dry]").click()
  assert.equal(await notice.isVisible(), false)
  await page.locator("#start-run").click()
  await runStatus(page, "Repository")
  await page.locator("[data-run-input=repo]").fill("my-project")
  await page.locator("#start-run").click()
  const question = page.locator("#trace .question")
  await question.waitFor()
  assert.match(await page.locator("#trace").innerText(), /--- Prompt ---[\s\S]*Check changes in my-project\./)
  assert.match(await question.innerText(), /Simulated result from Review changes/)
  await question.getByRole("button", { name: "Yes" }).click()
  await runStatus(page, "Completed")
  const result = await page.locator("#trace").innerText()
  assert.match(result, /Taking Yes/)
  assert.match(result, /Dry run · Request changes/)
  assert.doesNotMatch(result, /Summarize review|{{repo}}/)
  await page.locator("#another-run").click()
  await page.locator("[data-run-mode=local]").click()
  await page.getByRole("button", { name: /Or test instantly/ }).click()
  await page.locator("#step-through").check()
  await page.locator("#start-run").click()
  const mock = question.locator("textarea")
  assert.equal(await mock.inputValue(), "Simulated result from Review changes")
  assert.match(await mock.getAttribute("placeholder"), /mock output/)
  await mock.fill("Needs no changes")
  await question.getByText("Continue").click()
  await question.getByText("No", { exact: true }).click()
  assert.equal(await mock.inputValue(), "Simulated result from Summarize review")
  assert.match(await question.innerText(), /Needs no changes/)
  await mock.fill("")
  await question.getByText("Continue").click()
  await runStatus(page, "Completed")
  assert.match(await page.locator("#trace").innerText(), /Simulated result from Summarize review/)
  assert.deepEqual(requests, [new URL("./smithers-runtime.mjs", url).href])
})

test("API settings stay in the tab across reloads and out of saved drafts and runs", async t => {
  const page = await open(t)
  const settings = { url: "http://localhost:11434/v1", model: "example-local-model", key: "example-session-only" }
  const absent = /localhost:11434|example-local-model|example-session-only/
  await page.locator("#name").fill("Tab settings check")
  await action(page, "play")
  await page.locator("[data-run-mode=api]").click()
  assert.equal(await page.locator("#api-key").getAttribute("type"), "password")
  assert.equal(await page.getByText(/492 MB/).isVisible(), false)
  for (const [key, value] of Object.entries(settings)) await page.fill("#api-" + key, value)
  assert.deepEqual(await page.evaluate(() => JSON.parse(sessionStorage.getItem("smithers.patterns.api.v1"))), settings)
  await page.reload()
  await action(page, "play")
  await page.locator("[data-run-mode=api]").click()
  for (const [key, value] of Object.entries(settings)) assert.equal(await page.inputValue("#api-" + key), value)
  await page.locator("[data-run-mode=dry]").click()
  await page.fill("#run-input", "Run without API")
  await page.click("#start-run")
  await page.locator(".question button").last().click()
  await runStatus(page, "Completed")
  const [file] = await Promise.all([page.waitForEvent("download"), page.click("#save-run")])
  assert.doesNotMatch(readFileSync(await file.path(), "utf8"), absent)
  await page.keyboard.press("Escape")
  assert.doesNotMatch(JSON.stringify(await draft(page)), absent)
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), absent)
})

test("topic, trigger, category and search compose, copy a permalink and reset on reopen", async t => {
  const page = await open(t, 1100)
  await grantClipboard(page)
  await action(page, "guide")
  await page.click("[data-filter=recipe]")
  await page.click("[data-topic=research]")
  await page.click("[data-trigger=schedule]")
  const cards = page.locator(".card:visible")
  assert.equal(await cards.count(), 1)
  assert.equal(await cards.locator("h3").innerText(), "Friday update bot")
  assert.deepEqual(await cards.locator(".badges span").allInnerTexts(), ["Research & Docs", "Scheduled"])
  await page.fill("#search", "unrelated")
  assert.equal(await cards.count(), 0)
  await page.fill("#search", "Friday")
  await cards.locator("[data-pattern=link]").click()
  await cards.getByText("Copied link").waitFor()
  assert.equal(await clipboard(page), new URL("?pattern=friday-update-bot", url).href)
  assert.equal(await page.locator("#guide").isVisible(), true)
  await page.click("[data-filter=primitive]")
  assert.equal(await cards.count(), 0)
  await page.keyboard.press("Escape")
  await action(page, "guide")
  assert.equal(await page.inputValue("#search"), "")
  assert.equal(await cards.count(), 208)
  for (const kind of ["filter", "topic", "trigger"]) {
    assert.equal(await page.locator(`[data-${kind}=all]`).getAttribute("aria-pressed"), "true")
  }
  await page.click("[data-trigger=approval]")
  assert.ok(await cards.count() > 0)
  assert.equal(await cards.count(), await cards.filter({ hasText: "Approval-gated" }).count())
})

test("headers, controls and dialogs fit narrow and wide screens in both themes", async t => {
  const page = await open(t)
  for (const width of [1400, 1100, 980, 471, 390, 320]) {
    await page.setViewportSize({ width, height: width < 600 ? 680 : 880 })
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme })
      const check = async selector => {
        const overflow = await page.evaluate(selector => {
          const root = document.documentElement
          const el = document.querySelector(selector)
          const rect = el.getBoundingClientRect()
          return [root.scrollWidth - innerWidth, el.scrollWidth - el.clientWidth,
            ...[...el.querySelectorAll("button, input, select, textarea")].filter(child => {
              const box = child.getBoundingClientRect()
              return box.width && (box.left < rect.left - 1 || box.right > rect.right + 1)
            }).map(child => child.title || child.id)]
        }, selector)
        assert.deepEqual(overflow, [0, 0], selector + " at " + width + " in " + colorScheme)
      }
      await check("#top")
      assert.match(await page.locator('[data-action="connect"]').innerText(), /MCP/)
      const header = await page.locator("#top").boundingBox()
      const name = await page.locator("#name").boundingBox()
      assert.ok(name.y + name.height <= header.height)
      await action(page, "preview")
      await check("#popup")
      await action(page, "install")
      await check("#popup")
      await page.keyboard.press("Escape")
      await action(page, "guide")
      await check("#guide")
      await page.keyboard.press("Escape")
      await action(page, "play")
      await page.click("[data-run-mode=api]")
      await check("#playback")
      await page.keyboard.press("Escape")
    }
  }
})

test("denied clipboard permission offers selectable links and preserves the filtered library", async t => {
  const page = await open(t, 390)
  await page.context().grantPermissions([])
  await action(page, "share")
  const link = page.locator("#popup textarea[readonly]:visible")
  assert.match(await link.inputValue(), /#flow=/)
  assert.ok(await link.evaluate(el => el.selectionStart === 0 && el.selectionEnd === el.value.length))
  await page.keyboard.press("Escape")
  await action(page, "guide")
  await page.fill("#search", "Friday update bot")
  await page.locator(".card:visible [data-pattern=link]").click()
  assert.equal(await link.inputValue(), new URL("?pattern=friday-update-bot", url).href)
  await page.click("#popup [data-action=close]")
  assert.equal(await page.locator(".card:visible").count(), 1)
})

test("a deleted input stays disconnected until restored and the trigger caps inputs at eight", async t => {
  const page = await open(t)
  await page.locator("#palette [data-kind=manual]").click()
  await action(page, "add-input")
  await page.locator('[data-node="1"]').click()
  await page.locator("[data-bind-key=input-1]").click()
  await page.locator('[data-node="0"]').click()
  await action(page, "remove-input-0")
  for (let i = 0; i < 8; i++) await action(page, "add-input")
  assert.equal(await page.locator("[data-action=add-input]").isDisabled(), true)
  assert.equal(await page.getByLabel("Input 1 key").inputValue(), "input-2")
  await action(page, "preview")
  assert.match(await page.locator("#notice").innerText(), /input-1/)
  await page.locator('[data-node="0"]').click()
  await page.getByLabel("Input 1 key").fill("input-1")
  await page.getByLabel("Input 1 key").fill("restored")
  await page.getByLabel("Input 1 key").fill("INVALID")
  await page.keyboard.press("Escape")
  await action(page, "preview")
  assert.match(await previewText(page), /{{restored}}/)
})

test("workspace installation passes the complete archive sources and a malformed connected decision stops playback", async t => {
  const page = await open(t)
  const flow = await draft(page)
  const output = exportSkill(flow)
  // Exercise the optional host interface with a real origin-private workspace.
  // A faulty classifier must never implicitly select a branch.
  await page.evaluate(() => {
    window.__smithersMcp = {
      async installSkill(payload) {
        const root = await navigator.storage.getDirectory()
        const dir = await root.getDirectoryHandle(payload.name, { create: true })
        for (const [name, body] of Object.entries({
          "SKILL.md": payload.markdown, "flow.ts": payload.typescript,
          "trigger.json": JSON.stringify(payload.trigger), "draft.json": JSON.stringify(payload.draft)
        })) {
          const file = await dir.getFileHandle(name, { create: true })
          const writer = await file.createWritable()
          await writer.write(body)
          await writer.close()
        }
      },
      runStep: () => "0 or 1"
    }
  })
  await action(page, "preview")
  await action(page, "install")
  await action(page, "mcp-install")
  await page.locator(".export-status").filter({ hasText: "Installed to workspace" }).waitFor()
  const files = await page.evaluate(async name => {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(name)
    const result = {}
    for await (const [path, file] of dir.entries()) result[path] = await (await file.getFile()).text()
    return result
  }, output.name)
  assert.deepEqual(files, {
    "SKILL.md": output.markdown, "flow.ts": exportTypeScript(flow),
    "trigger.json": JSON.stringify(output.trigger), "draft.json": JSON.stringify(flow)
  })
  await page.keyboard.press("Escape")
  await page.locator('[data-node="1"]').click()
  await action(page, "delete")
  await action(page, "play")
  await page.click("[data-run-mode=mcp]")
  await page.fill("#run-input", "Classify")
  await page.click("#start-run")
  await runStatus(page, "Could not determine a path")
  assert.doesNotMatch(await page.locator("#trace").innerText(), /Taking |Request changes|Summarize review/)
})

if (!process.env.PATTERNS_URL) {
  test("even an endpoint that reflects its authorization header cannot put the key in questions or saved results", async t => {
    const page = await open(t)
    const calls = []
    // Fault injection at the HTTP boundary. No real credentials or external service.
    const endpoint = createServer(async (req, res) => {
      res.setHeader("Access-Control-Allow-Origin", url)
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type")
      if (req.method === "OPTIONS") return res.writeHead(204).end()
      let body = ""
      for await (const chunk of req) body += chunk
      const { model } = JSON.parse(body)
      calls.push([req.url, model, req.headers.authorization])
      const message = { content: req.headers.authorization }
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ choices: [{ message }] }))
    })
    await new Promise(resolve => endpoint.listen(0, "127.0.0.1", resolve))
    t.after(() => endpoint.close())
    await action(page, "play")
    await page.fill("#run-input", "Check the request.")
    await page.check("#manual-paths")
    await page.click("[data-run-mode=api]")
    await page.fill("#api-url", "http://127.0.0.1:" + endpoint.address().port + "/v1/")
    await page.fill("#api-model", "reflection-test")
    await page.fill("#api-key", "test-reflected-secret")
    await page.click("#start-run")
    await page.locator("#trace .question").waitFor()
    assert.match(await page.locator("#trace .question").innerText(), /Bearer \[redacted\]/)
    await page.locator(".question button").first().click()
    await runStatus(page, "Completed")
    assert.deepEqual(calls, Array(2).fill(["/v1/chat/completions", "reflection-test", "Bearer test-reflected-secret"]))
    const [file] = await Promise.all([page.waitForEvent("download"), page.click("#save-run")])
    assert.doesNotMatch(readFileSync(await file.path(), "utf8"), /test-reflected-secret|reflection-test|127\.0\.0\.1/)
  })
}

test("draft recovery downloads only the old local draft without contacting a server", async t => {
  if (process.env.PATTERNS_URL) return t.skip("Recovery is served on the legacy origin")
  const page = await browser.newPage()
  t.after(() => page.close())
  const requests = []
  page.on("request", req => requests.push(req.url()))
  await page.goto(url + "/recover.html")
  assert.match(await page.locator("[role=status]").innerText(), /No saved draft/)
  await page.evaluate(() => {
    localStorage.setItem("smithers.patterns.draft.v1", '{"name":"Private draft"}')
    sessionStorage.setItem("smithers.patterns.mcp.v1", "session-only")
  })
  await page.reload()
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button").click()])
  assert.equal(readFileSync(await download.path(), "utf8"), '{"name":"Private draft"}')
  assert.deepEqual(requests, [url + "/recover.html", url + "/recover.html"])
  assert.equal(await page.evaluate(() => localStorage.getItem("smithers.patterns.draft.v1")), '{"name":"Private draft"}')
})

test("Simple workflow runs offline in the real engine and saves a fresh, local receipt", async t => {
  const page = await open(t)
  await page.goto(new URL("/?pattern=simple-workflow", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Simple workflow")
  await action(page, "play")
  assert.equal(await page.locator("[data-run-mode=browser]").getAttribute("aria-pressed"), "true")
  await page.locator("[data-run-mode=cloud]").click()
  await page.locator("#run-input").fill("Ada")
  await page.locator("#start-run").click()
  assert.match(await page.locator("#run-status").textContent(), /workspace ID and token/)
  await page.locator("[data-run-mode=browser]").click()
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  const requests = []
  page.on("request", request => requests.push(request.url()))
  const ids = new Set()
  for (const name of ["Ada", "李 & <b>Grace</b>"]) {
    await page.locator("#run-input").fill(name)
    await page.locator("#start-run").click()
    await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
    assert.equal(await page.locator("#trace details:last-child div").textContent(), "Hello, " + name + ".")
    assert.equal(await page.locator("#trace .question").count(), 0)
    const [file] = await Promise.all([page.waitForEvent("download"), page.locator("#save-run").click()])
    const { receipt } = JSON.parse(readFileSync(await file.path(), "utf8"))
    assert.equal(receipt.result, "Hello, " + name + ".")
    assert.equal(receipt.host, "browser")
    assert.match(receipt.executionId, /^[a-f0-9-]{36}$/)
    ids.add(receipt.executionId)
    await page.locator("#another-run").click()
  }
  assert.equal(ids.size, 2)
  assert.deepEqual(requests, [])
})

test("Race keeps the first settlement and produces a real lossless archive offline", async t => {
  const page = await open(t)
  await page.goto(new URL("/?pattern=race-first-to-settle", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Race (first to settle)")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  const input = "  hello λ 👋\n".repeat(20)
  await page.locator("#run-input").fill(input)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  const [file] = await Promise.all([page.waitForEvent("download"), page.locator("#save-run").click()])
  const { receipt, events } = JSON.parse(readFileSync(await file.path(), "utf8"))
  const [header, data] = receipt.result.split("\n")
  const format = header.split(" ")[0]
  const restored = await page.evaluate(async ({ format, data }) => {
    const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0))
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format))
    return new Response(stream).text()
  }, { format, data })
  assert.equal(restored, input)
  assert.deepEqual(events.filter(e => e.text === "Winner").map(e => e.name), [format])
  assert.equal(receipt.lanes.length, 3)
  assert.deepEqual(events.filter(e => e.status === "stopped").map(e => e.text),
    receipt.lanes.filter(lane => ["interrupted", "Not started"].includes(lane)))
  assert.equal(await page.locator("#trace details").count(), 6)
})

test("Hedging recovers the archive on a backup lane and rejects invalid data offline", async t => {
  const page = await open(t)
  await page.goto(new URL("/?pattern=hedging-first-to-succeed", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Hedging (first to succeed)")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "Recovered from raw deflate.")
  assert.equal(await page.locator("#trace details").filter({ hasText: "deflate-raw" }).locator("div").textContent(), "Winner")
  await page.locator("#another-run").click()
  await page.locator("#run-input").fill("%")
  await page.locator("#start-run").click()
  await page.waitForSelector('#trace details[data-status="failed"]')
  assert.match(await page.locator("#run-status").textContent(), /decoder/)
  assert.doesNotMatch(await page.locator("#trace").textContent(), /Recovered/)
})

test("Quorum runs the p95 gate offline and refuses two breaches", async t => {
  const page = await open(t)
  await page.goto(new URL("/?pattern=quorum-k-of-n-join", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Quorum (k-of-n join)")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(),
    "Quorum reached · p95 ≤ 100 ms\nB · 75 ms from 3 samples\nC · 90 ms from 3 samples")
  await page.locator("#another-run").click()
  await page.locator("#run-input").fill(JSON.stringify({ limitMs: 5, A: [6], B: [2], C: [8] }))
  await page.locator("#start-run").click()
  await page.waitForSelector('#trace details[data-status="failed"]')
  assert.match(await page.locator("#run-status").textContent(), /Quorum impossible/)
  assert.doesNotMatch(await page.locator("#trace").textContent(), /Quorum reached/)
})

test("offline catalog · Sequence", async t => {
  const page = await open(t)
  await page.goto(new URL("/?pattern=sequence", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Sequence")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "?tag=flows&tag=c%2B%2B&tag=r%26d")
})

test("offline catalog · Parallel", async t => {
  const page = await open(t)
  await page.goto(new URL("/?pattern=parallel", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Parallel")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "A  8ed3f6ad685b959ead7022518e1af76cd816f8e8ec7ccdda1ed4018e8f2223f8\nB  f144a6907dc4284d1f9fe6a7d9b9ff53c02c1d07ba68f24d413d7ff7f757a782\nC  b9dd960c1753459a78115d3cb845a57d924b6877e805b08bd01086ccdf34433c")
  assert.equal(await page.locator('#trace details[data-status="done"]').count(), 6)
})

test("offline catalog · Branch", async t => {
  const page = await open(t)
  await page.goto(new URL("/?pattern=branch", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Branch")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "Tuesday, February 29, 2028")
  assert.doesNotMatch(await page.locator("#trace").textContent(), /Return errors/)
  await page.locator("#another-run").click()
  await page.locator("#run-input").fill("2027-02-29")
  await page.locator("#start-run").click()
  await page.waitForSelector("#trace details:nth-child(3)")
  assert.match(await page.locator("#trace").textContent(), /Return errors/)
  assert.doesNotMatch(await page.locator("#trace").textContent(), /Format date/)
})

test("offline catalog · Loop", async t => {
  const page = await open(t)
  await page.goto(new URL("/?pattern=loop", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Loop")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "Target met · 4 words\nWe need clearer notes.")
  assert.equal(await page.locator("#trace details").count(), 5)
  await page.locator("#another-run").click()
  await page.locator("#run-input").fill(JSON.stringify({ draft: "really very just too long", limit: 1 }))
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Limit reached · This browser")
  assert.match(await page.locator("#trace").textContent(), /Limit reached · 2 words/)
})

test("offline catalog · Task", async t => {
  const page = await open(t)
  await page.goto(new URL("/?pattern=task", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Task")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "{\"red\":75,\"green\":115,\"blue\":255}")
})

test("offline catalog · Optional step", async t => {
  const page = await open(t)
  await page.goto(new URL("/?pattern=optional-step", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Optional step")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "28 UTF-8 bytes\nJSON object · 2 keys")
  await page.locator("#another-run").click()
  await page.locator("#run-input").fill("λ")
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.match(await page.locator("#trace").textContent(), /2 UTF-8 bytes\s+Optional analysis unavailable/)
})

test("offline catalog · Try / Catch / Finally", async t => {
  const page = await open(t)
  await page.goto(new URL("/?pattern=try-catch-finally", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Try / Catch / Finally")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "Recovered · kept original: Caf%C3%A9%20%ZZ\nReader released once")
  await page.locator("#another-run").click()
  await page.locator("#run-input").fill("Caf%C3%A9")
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "Decoded · Café\nReader released once")
})
