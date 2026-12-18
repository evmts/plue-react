// Run with node --test apps/patterns-site/browser.test.mjs. Set PATTERNS_URL
// to exercise the same tests against a deployed copy in fresh browser contexts.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { block as runBlock, exportSkill, readDraft, walk } from "./site/flow.mjs"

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

test("all 156 editable patterns compile into browser Smithers plans with canvas block order", async t => {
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
  assert.equal(new Set(checked).size, 156)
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
