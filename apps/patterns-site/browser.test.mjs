// Run with node --test apps/patterns-site/browser.test.mjs. Set PATTERNS_URL
// to exercise the same tests against a deployed copy in fresh browser contexts.
import assert from "node:assert/strict"
import { installPrompt } from "./site/install-prompt.mjs"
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

// Tests with a direct catalog URL should only navigate once. Leaving the
// home page immediately can abort its requests before an example even loads.
async function createPage(t, width = 1400, videoRanges = false) {
  const page = await browser.newPage({
    viewport: { width, height: 880 },
    hasTouch: width < 600,
    colorScheme: width < 600 ? "dark" : "light"
  })
  const errors = []
  page.setDefaultTimeout(6000)
  page.on("pageerror", e => errors.push(e.message))
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()) })
  // Chromium seeks across a local MP4 by canceling one byte range and
  // reading another. Require a completed range on that same media blob.
  const seeks = [], finished = new Set()
  const mediaRange = r => videoRanges && r.resourceType() === "media" && r.url().startsWith("blob:") && r.headers().range
  page.on("requestfinished", r => { if (mediaRange(r)) finished.add(r.url()) })
  page.on("requestfailed", r => {
    if (mediaRange(r) && r.failure().errorText === "net::ERR_ABORTED") seeks.push(r.url())
    else errors.push(r.failure().errorText + " " + r.url())
  })
  page.on("response", r => { if (r.status() >= 400) errors.push(r.url()) })
  t.after(async () => {
    await page.close()
    assert.deepEqual(seeks.filter(url => !finished.has(url)), [])
    assert.deepEqual(errors, [])
  })
  return page
}

async function open(t, width) {
  const page = await createPage(t, width)
  await page.addInitScript(() => localStorage.setItem("smithers.flows.welcome.v1", "seen"))
  await page.goto(url)
  await page.waitForSelector("#world .node")
  return page
}

const action = (page, key) => page.locator(`[data-action="${key}"]:visible`).first().click()
const downloadSkill = async page => {
  await action(page, "export")
  await page.locator(".skill-install [data-action=preview]").click()
  return download(page, "download")
}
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
  assert.deepEqual(await downloadSkill(page), { filename: "SKILL.md", contents: content })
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

test("Dreaming opens from a memory search and exports the scheduled review before the write", async t => {
  const page = await open(t)
  await page.locator('button[data-action="guide"]:visible').first().click()
  await page.locator("#search").fill("memory consolidation")
  const card = page.locator(".card:visible").filter({ has: page.getByRole("heading", { name: "Dreaming", exact: true }) })
  assert.match(await card.innerText(), /Approval-gated/i)
  await card.locator('[data-pattern="open"]').click()
  await page.waitForSelector("#guide", { state: "hidden" })
  const flow = await draft(page)
  assert.equal(flow.name, "Dreaming")
  const { trigger, markdown } = exportSkill(flow)
  assert.equal(trigger.cron, "0 2 * * *")
  assert.equal(trigger.timezone, "UTC")
  assert.match(markdown, /Read project memory[\s\S]*Approve patch[\s\S]*Apply memory patch/)
  assert.deepEqual(flow.steps[2].lists[1].map(s => s.kind), ["output"])
})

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
  assert.deepEqual(await downloadSkill(page), { filename: "SKILL.md", contents: exportSkill(friday).markdown })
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
  assert.deepEqual(await downloadSkill(page), { filename: "SKILL.md", contents: exportSkill(inserted).markdown })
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
  assert.deepEqual(await downloadSkill(page), { filename: "SKILL.md", contents: exportSkill(inserted).markdown })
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
  if (await page.locator("[data-run-mode=local]").count()) await page.click("[data-run-mode=local]")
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
    assert.equal(await page.locator("#run-status").textContent(), "Completed · Check model output")
    assert.equal(await page.locator("#playback").getAttribute("data-streamed"), "yes")
    const rows = page.locator('#trace details[data-status="done"]')
    assert.equal(await rows.count(), 3)
    assert.match(await rows.nth(1).textContent(), /apricot/i)
    assert.match(await rows.nth(2).textContent(), /apricot/i)
    await page.keyboard.press("Escape")
    await page.click("#more")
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
  await page.click("#more")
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
  await page.click("#more")
  await action(page, "generate")
  await page.locator("#description").fill('Review <img src=x onerror="throw Error(1)"> then write a digest')
  await page.locator("#generate").click()
  assert.equal(await page.locator("#proposal img").count(), 0)
  assert.match(await page.locator("#proposal").textContent(), /<img/)
  await page.keyboard.press("Escape")
  assert.equal(await name.inputValue(), before)
})

test("all 216 editable patterns compile into browser Smithers plans with canvas block order", async t => {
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
  assert.equal(new Set(checked).size, 216)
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
  // An explicit file choice downloads and shows confirmation status
  const file = await downloadSkill(page)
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
  assert.equal(await page.locator("#visible-count").textContent(), "216 patterns")
  await page.locator('#guide [data-action="close"]').click()
  await page.waitForSelector("#guide", { state: "hidden" })

  await page.click("#more")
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
  assert.deepEqual(await page.getByRole("tab").allInnerTexts(), ["Add to project", "SKILL.md", "Install", "Smithers TS", "Trigger"])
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
  assert.equal(await previewText(page), installPrompt(flow))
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
  assert.equal(await page.locator('[data-run-mode=dry]').getAttribute("aria-pressed"), "true")
  const notice = page.getByText(/492 MB/)
  assert.equal(await notice.isVisible(), false)
  await page.locator("[data-run-mode=local]").click()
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
  assert.match(result, /Dry run · Draft requested changes/)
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
  assert.deepEqual(await cards.locator(".badges span").allInnerTexts(), ["Research & Docs", "Scheduled", "Skill draft"])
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
  assert.equal(await cards.count(), 216)
  for (const kind of ["filter", "topic", "trigger"]) {
    assert.equal(await page.locator(`[data-${kind}=all]`).getAttribute("aria-pressed"), "true")
  }
  assert.match(await page.innerText("[data-trigger=installed]"), /Core primitives/)
  await page.click("[data-trigger=installed]")
  assert.equal(await cards.count(), 29)
  await page.click("[data-topic=marketing]")
  assert.deepEqual(await cards.locator("h3").allInnerTexts(), ["Product launch video", "Feature walkthrough video", "Social video"])
  await page.click("[data-topic=all]")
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
          const inHorizontalScroller = child => {
            for (let node = child.parentElement; node && node !== el; node = node.parentElement) {
              const style = getComputedStyle(node)
              if ((style.overflowX === "auto" || style.overflowX === "scroll") && node.scrollWidth > node.clientWidth) {
                const box = node.getBoundingClientRect()
                return box.left >= rect.left - 1 && box.right <= rect.right + 1
              }
            }
            return false
          }
          return [root.scrollWidth - innerWidth, el.scrollWidth - el.clientWidth,
            ...[...el.querySelectorAll("button, input, select, textarea")].filter(child => {
              const box = child.getBoundingClientRect()
              if (!box.width) return false
              if (inHorizontalScroller(child) && child.matches('[role="tab"]:not([aria-selected="true"])')) return false
              return box.left < rect.left - 1 || box.right > rect.right + 1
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
  assert.doesNotMatch(await page.locator("#trace").innerText(), /Taking |Draft requested changes|Summarize review/)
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
    await page.click("[data-run-mode=api]")
    await page.fill("#run-input", "Check the request.")
    await page.check("#manual-paths")
    await page.fill("#api-url", "http://127.0.0.1:" + endpoint.address().port + "/v1/")
    await page.fill("#api-model", "reflection-test")
    await page.fill("#api-key", "test-reflected-secret")
    await page.check("#keep-results")
    await page.click("#start-run")
    await page.locator("#trace .question").waitFor()
    assert.match(await page.locator("#trace .question").innerText(), /Bearer \[redacted\]/)
    await page.locator(".question button").first().click()
    await runStatus(page, "Completed")
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /test-reflected-secret/)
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
  const page = await createPage(t)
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
  const page = await createPage(t)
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
  const page = await createPage(t)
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
  const page = await createPage(t)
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
  const page = await createPage(t)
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
  const page = await createPage(t)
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
  const page = await createPage(t)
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
  const page = await createPage(t)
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
  const page = await createPage(t)
  await page.goto(new URL("/?pattern=task", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Task")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  const result = page.locator("#trace details:last-child")
  assert.equal(await result.locator("div").textContent(), JSON.stringify({ red: 75, green: 115, blue: 255 }, null, 2))
  await result.evaluate(row => { row.open = true })
  await result.getByRole("button", { name: "Show raw JSON" }).click()
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "{\"red\":75,\"green\":115,\"blue\":255}")
})

test("offline catalog · Optional step", async t => {
  const page = await createPage(t)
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
  const page = await createPage(t)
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

async function openApproval(page) {
  await page.goto(new URL("/?pattern=human-approval", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Human approval")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.waitForSelector('#start-run:enabled')
}

test("offline catalog · Human approval preserves a pending review across reload and a denial leaves the saved note alone", async t => {
  const page = await createPage(t, 390)
  await openApproval(page)
  const context = page.context()
  const text = "<img src=invalid> & Δ\nsecond line"
  await context.setOffline(true)
  await page.locator("#run-input").fill(text)
  await page.locator("#start-run").click()
  await page.waitForSelector(".review-note")
  assert.equal(await page.locator(".review-note p").first().textContent(), text)
  assert.equal(await page.locator(".review-note img").count(), 0)
  const before = await page.locator("#trace details").nth(1).locator("div").textContent()
  await context.setOffline(false)
  await page.reload()
  await openApproval(page)
  assert.equal(await page.locator("#run-input").inputValue(), text)
  assert.equal(await page.locator("#run-input").getAttribute("readonly"), "")
  assert.match(await page.locator(".review-summary").textContent(), /Review pending/)
  await context.setOffline(true)
  await page.locator("#start-run").click()
  await page.locator(".review-note textarea").fill("Reviewed")
  await page.getByRole("button", { name: "Approve and save" }).click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details").nth(1).locator("div").textContent(), before)
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "Approved · saved in this browser\n" + text)
  await page.locator("#another-run").click()
  await page.waitForSelector("#start-run:enabled")
  assert.match(await page.locator(".review-summary").textContent(), /approved · Reviewed/)
  await page.locator("#run-input").fill("Do not store")
  await page.locator("#start-run").click()
  await page.locator(".review-note textarea").fill("Not ready")
  await page.getByRole("button", { name: "Deny", exact: true }).click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "Denied · saved note unchanged")
  await page.locator("#another-run").click()
  await page.waitForSelector("#start-run:enabled")
  const saved = await page.locator(".review-summary").textContent()
  assert.ok(saved.includes(text))
  assert.ok(saved.includes("denied · Not ready"))
  assert.ok(!saved.includes("Do not store"))
  await page.getByRole("button", { name: "Delete local record" }).click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Local record deleted.")
  await context.setOffline(false)
  await openApproval(page)
  assert.doesNotMatch(await page.locator(".review-summary").textContent(), /Last decision|Saved note/)
})

test("offline catalog · Human approval rejects a stale tab after another tab denies the request", async t => {
  const context = await browser.newContext()
  context.setDefaultTimeout(6000)
  t.after(() => context.close())
  const first = await context.newPage()
  await openApproval(first)
  await first.locator("#start-run").click()
  await first.waitForSelector(".review-note")
  const second = await context.newPage()
  await openApproval(second)
  await first.context().setOffline(true)
  await second.locator("#start-run").click()
  await second.waitForSelector(".review-note")
  await first.getByRole("button", { name: "Deny", exact: true }).click()
  await first.waitForFunction(() => document.querySelector("#run-status").textContent.startsWith("Completed"))
  await second.getByRole("button", { name: "Approve and save" }).click()
  await second.waitForFunction(() => document.querySelector("#run-status").textContent.includes("another tab"))
  await second.locator("#another-run").click()
  await second.waitForSelector("#start-run:enabled")
  const saved = await second.locator(".review-summary").textContent()
  assert.match(saved, /Last decision · denied/)
  assert.doesNotMatch(saved, /Saved note/)
})

test("offline catalog · Human task restores the issue after reload and keeps invalid answers open", async t => {
  const page = await createPage(t, 390)
  const playTask = async () => {
    await page.goto(new URL("/?pattern=human-task", url).href)
    await page.waitForFunction(() => document.querySelector("#name").value === "Human task")
    await action(page, "play")
    await page.waitForSelector('#run-setup[data-runtime="ready"]')
    await page.waitForSelector("#start-run:enabled")
    await page.context().setOffline(true)
  }
  await playTask()
  const issue = "Check the next release"
  await page.locator("#run-input").fill(issue)
  await page.locator("#start-run").click()
  await page.waitForSelector(".triage")
  const id = await page.locator("#trace details").nth(1).locator("div").textContent()
  await page.context().setOffline(false)
  await page.reload()
  await playTask()
  assert.equal(await page.locator("#start-run").textContent(), "Resume task")
  assert.equal(await page.locator("#run-input").inputValue(), issue)
  await page.locator("#start-run").click()
  await page.locator(".triage [name=owner]").fill("Ada")
  await page.locator(".triage [name=priority]").selectOption("high")
  await page.locator(".triage [name=hours]").fill("0")
  await page.getByRole("button", { name: "Submit triage" }).click()
  await page.waitForSelector(".triage [role=alert]")
  assert.match(await page.locator(".triage [role=alert]").textContent(), /whole hours/)
  assert.equal(await page.locator("#run-status").textContent(), "Waiting for triage")
  assert.equal(await page.locator("#trace details").nth(1).locator("div").textContent(), id)
  assert.equal(await page.locator(".triage [name=owner]").inputValue(), "Ada")
  await page.locator(".triage [name=hours]").fill("4")
  await page.getByRole("button", { name: "Submit triage" }).click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  const result = JSON.parse(await page.locator("#trace details:last-child div").textContent())
  assert.deepEqual(result, { issue, owner: "Ada", priority: "high", hours: 4 })
  await page.locator("#another-run").click()
  await page.waitForSelector("#start-run:enabled")
  assert.equal(await page.locator("#start-run").textContent(), "Start task")
  await page.locator("#start-run").click()
  await page.waitForSelector(".triage")
  await page.locator("#stop-run").click()
  await page.locator("#another-run").click()
  await page.getByRole("button", { name: "Discard task" }).click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Task discarded.")
  assert.equal(await page.locator("#run-input").getAttribute("readonly"), null)
})

test("offline catalog · Wait for signal retains one correlated event across closed tabs and refuses duplicates", async t => {
  const context = await browser.newContext()
  context.setDefaultTimeout(6500)
  t.after(() => context.close())
  const errors = []
  const tab = async () => {
    const page = await context.newPage()
    page.on("pageerror", error => errors.push(error.message))
    await page.goto(new URL("/?pattern=wait-for-signal", url).href)
    await page.waitForFunction(() => document.querySelector("#name").value === "Wait for signal")
    await action(page, "play")
    await page.waitForSelector('#run-setup[data-runtime="ready"]')
    await page.waitForSelector("#start-run:enabled")
    return page
  }
  const page = await tab()
  const sender = await tab()
  const send = data => sender.evaluate(async payload => {
    const { deliverSignal } = await import("./signal-inbox.mjs")
    try { await deliverSignal(payload); return "delivered" } catch (error) { return error.message }
  }, data)
  await context.setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForSelector(".triage")
  const executionId = (await page.locator(".triage p").first().textContent()).split("\n")[1]
  const event = { executionId, topic: "build.ready", message: "Release candidate 42" }
  await page.locator(".triage [name=topic]").fill("build.failed")
  await page.locator(".triage [name=message]").fill("Wrong topic")
  await page.getByRole("button", { name: "Send signal" }).click()
  await page.waitForSelector(".triage [role=alert]")
  assert.match(await page.locator(".triage [role=alert]").textContent(), /No open wait/)
  assert.match(await send({ ...event, executionId: crypto.randomUUID() }), /No open wait/)
  assert.equal(await page.locator("#run-status").textContent(), "Waiting for signal")
  await page.close()
  assert.equal(await send(event), "delivered")
  assert.match(await send({ ...event, message: "Duplicate" }), /already arrived/)
  await context.setOffline(false)
  const restored = await tab()
  await context.setOffline(true)
  assert.match(await restored.locator(".review-summary").textContent(), /Signal received/)
  await restored.locator("#start-run").click()
  await restored.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  const read = async () => JSON.parse(await restored.locator("#trace details:last-child div").textContent())
  assert.deepEqual(await read(), { topic: event.topic, message: event.message })
  assert.match(await send(event), /No open wait/)
  await restored.locator("#another-run").click()
  await restored.waitForSelector("#start-run:enabled")
  await restored.locator("#start-run").click()
  await restored.waitForSelector(".triage")
  const next = (await restored.locator(".triage p").first().textContent()).split("\n")[1]
  assert.notEqual(next, executionId)
  assert.match(await send(event), /No open wait/)
  assert.equal(await send({ ...event, executionId: next, message: "Second build" }), "delivered")
  await restored.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.deepEqual(await read(), { topic: event.topic, message: "Second build" })
  assert.deepEqual(errors, [])
})

test("offline catalog · Retry with backoff", async t => {
  const page = await createPage(t)
  await page.goto(new URL("/?pattern=retry-with-backoff", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Retry with backoff")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "{\"version\":1}\n{\"id\":\"r42\",\"entry\":\"Ready to deploy\"}")
  assert.match(await page.locator("#trace").textContent(), /busy/)
  await page.locator("#another-run").click()
  await page.locator("#run-input").fill('{"id":"a","entry":"b","attempts":1,"deadlineMs":300}')
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Limit reached · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "Attempts exhausted")
})

test("offline catalog · Timeout and fallback", async t => {
  const page = await createPage(t)
  await page.goto(new URL("/?pattern=timeout-and-fallback", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Timeout and fallback")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "Timed out · comparison stopped\nEdit distance between 2 and 33")
  assert.doesNotMatch(await page.locator("#trace").textContent(), /Exact distance/)
  await page.locator("#another-run").click()
  await page.locator("#run-input").fill('{"from":"kitten","to":"sitting","deadlineMs":500}')
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "Exact edit distance · 3")
  assert.doesNotMatch(await page.locator("#trace").textContent(), /Fallback/)
})

test("zoom after opening the inspector survives the pending canvas resize", async t => {
  const page = await open(t)
  const shot = await page.evaluate(async () => {
    document.querySelector('[data-action="deselect"]')?.click()
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
    const canvas = document.querySelector("#canvas")
    const value = () => document.querySelector("#percent").textContent
    const before = canvas.clientWidth
    document.querySelector('[data-node="1"]').click()
    const after = canvas.clientWidth
    document.querySelector('[data-action="in"]').click()
    const requested = value()
    await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
    return { before, after, requested, displayed: value() }
  })
  assert.ok(shot.after < shot.before)
  assert.equal(shot.displayed, shot.requested)
  await page.setViewportSize({ width: 1040, height: 530 })
  await page.waitForFunction(previous => document.querySelector("#percent").textContent !== previous, shot.requested)
  const fitted = await page.locator("#percent").textContent()
  await action(page, "fit")
  assert.equal(await page.locator("#percent").textContent(), fitted)
})

test("offline catalog · Subflow", async t => {
  const page = await createPage(t)
  await page.goto(new URL("/?pattern=subflow", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Subflow")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "7 words · 4 seconds")
  const trace = await page.locator("#trace details div").allTextContents()
  assert.equal(trace.length, 4)
  assert.match(trace[2], /^word-count · /)
  assert.notEqual(trace[1].split(" · ").at(-1), trace[2].split(" · ").at(-1))
})

test("offline catalog · Continue-as-new", async t => {
  const page = await createPage(t)
  await page.goto(new URL("/?pattern=continue-as-new", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Continue-as-new")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "14 units · 3 unique shipments · 1 duplicate")
  const trace = await page.locator("#trace details div").allTextContents()
  assert.match(trace[2], /cursor 2 · 12 units/)
  assert.match(trace[3], /cursor 4 · 14 units/)
  assert.notEqual(trace[2].split(" · ")[1], trace[3].split(" · ")[1])
})

test("offline catalog · Durable timer", async t => {
  const page = await createPage(t)
  await page.goto(new URL("/?pattern=durable-timer", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Durable timer")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "Take a break.")
  assert.match(await page.locator("#trace").textContent(), /Woke at/)
})

test("offline catalog · Durable timer resumes after close, rejects duplicate tabs and supports discard", async t => {
  const context = await browser.newContext()
  t.after(() => context.close())
  context.setDefaultTimeout(7000)
  const openTimer = async () => {
    const page = await context.newPage()
    await page.goto(new URL("/?pattern=durable-timer", url).href)
    await page.waitForFunction(() => document.querySelector("#name").value === "Durable timer")
    await action(page, "play")
    await page.waitForSelector('#run-setup[data-runtime="ready"]')
    await page.waitForSelector("#start-run:enabled")
    return page
  }
  const state = page => page.evaluate(async () => (await import("./pending-state.mjs")).pendingState("durable-timer"))
  const start = page => page.locator("#start-run").click()
  const wait = page => page.waitForFunction(() => document.querySelector("#run-status").textContent.startsWith("Waiting until"))
  const first = await openTimer()
  const stale = await openTimer()
  await context.setOffline(true)
  await start(first)
  await wait(first)
  const { pending } = await state(first)
  assert.deepEqual(Object.keys(pending).sort(), ["executionId","message","seconds","until"])
  await first.close()
  await stale.waitForFunction(until => Date.now() >= until, pending.until)
  await start(stale)
  await stale.getByText(/Timer changed in another tab/).first().waitFor()
  await context.setOffline(false)
  const resumed = await openTimer()
  assert.match(await resumed.locator(".review-summary").textContent(), new RegExp(pending.executionId))
  await context.setOffline(true)
  await start(resumed)
  await resumed.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.deepEqual(await state(resumed), { last: pending.executionId })
  assert.ok((await resumed.locator("#trace").textContent()).includes(new Date(pending.until).toISOString()))
  assert.equal(await resumed.locator("#trace details:last-child div").textContent(), pending.message)
  await resumed.locator("#another-run").click()
  await resumed.locator("#start-run:enabled").waitFor()
  await resumed.locator("#run-input").fill('{"seconds":90,"message":"Second"}')
  await start(resumed)
  await wait(resumed)
  const other = (await state(resumed)).pending
  assert.notEqual(other.executionId, pending.executionId)
  await stale.locator("#another-run").click()
  await stale.getByRole("button", { name: "Resume timer" }).click()
  await stale.getByText(/Timer running in another tab/).first().waitFor()
  await resumed.locator("#stop-run").click()
  await resumed.locator("#another-run").click()
  await resumed.getByRole("button", { name: "Discard timer" }).click()
  await resumed.getByText("Timer discarded.").waitFor()
  assert.deepEqual(await state(resumed), { last: other.executionId })
})

test("offline catalog · Durable timer refuses long Cloud commands without sending or keeping credentials", async t => {
  const page = await createPage(t)
  await page.goto(new URL("/?pattern=durable-timer", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Durable timer")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator('[data-run-mode="cloud"]').click()
  await page.locator("#cloud-workspace").fill("cloud-example")
  await page.locator("#cloud-token").fill("unusable-test-value")
  await page.locator("#run-input").fill('{"seconds":60,"message":"Long timer"}')
  await page.locator("#start-run").click()
  await page.locator("#run-status").filter({ hasText: /time-limited/ }).waitFor()
  assert.equal(await page.locator("#cloud-token").inputValue(), "")
  assert.deepEqual(await page.evaluate(async () =>
    (await import("./pending-state.mjs")).pendingState("durable-timer")), {})
})

test("offline catalog · Durable memory", async t => {
  const context = await browser.newContext()
  t.after(() => context.close())
  context.setDefaultTimeout(6000)
  const page = await context.newPage()
  await page.goto(new URL("/?pattern=durable-memory", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Durable memory")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "docs · 5 words\nPrevious best · none\nSaved best · 5")
  await page.context().setOffline(false)
  const reopened = await page.context().newPage()
  await page.close()

  const next = async (scope, draft) => {
    await reopened.context().setOffline(false)
    await reopened.goto(new URL("/?pattern=durable-memory", url).href)
    await reopened.waitForFunction(() => document.querySelector("#name").value === "Durable memory")
    await action(reopened, "play")
    await reopened.waitForSelector('#run-setup[data-runtime="ready"]')
    await reopened.context().setOffline(true)
    await reopened.locator("#run-input").fill(JSON.stringify({ scope, draft }))
    await reopened.locator("#start-run").click()
    await reopened.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
    return reopened.locator("#trace details:last-child div").textContent()
  }
  assert.equal(await next("docs", "Next"), "docs · 1 word\nPrevious best · 5\nSaved best · 5")
  assert.match(await next("news", "First"), /Previous best · none/)
  assert.match(await next("docs", "A much longer draft with six"), /Saved best · 6/)
  await reopened.evaluate(async () => {
    const { runCatalog } = await import("./smithers-runtime.mjs")
    await Promise.all([9, 2, 8, 3].map(size =>
      runCatalog("durable-memory", JSON.stringify({ scope: "docs", draft: "test ".repeat(size) }))))
  })
  assert.match(await next("docs", "Last"), /Previous best · 9/)
  await reopened.close()
})

test("offline catalog · Idempotent side effects", async t => {
  const page = await createPage(t)
  await page.goto(new URL("/?pattern=idempotent-side-effects", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Idempotent side effects")
  await action(page, "play")
  await page.waitForSelector('#run-setup[data-runtime="ready"]')
  await page.context().setOffline(true)
  await page.locator("#start-run").click()
  await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser")
  assert.equal(await page.locator("#trace details:last-child div").textContent(), "bookmark/guide · saved\nhttps://smithers.sh/")
  const check = () => page.evaluate(async () => {
    const { runCatalog } = await import("./smithers-runtime.mjs")
    const run = action => runCatalog("idempotent-side-effects", JSON.stringify({
      id: "guide", url: "https://smithers.sh/", action
    }))
    const counts = () => new Promise((resolve, reject) => {
      const open = indexedDB.open("smithers.examples.bookmarks", 1)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const tx = db.transaction(["bookmarks", "receipts"])
        const bookmarks = tx.objectStore("bookmarks").count()
        const receipts = tx.objectStore("receipts").count()
        tx.oncomplete = () => resolve([bookmarks.result, receipts.result])
        tx.onabort = () => reject(tx.error)
        db.close()
      }
    })
    const saved = await run("save")
    const before = await counts()
    const undone = await Promise.all([run("undo"), run("undo")])
    const replay = await run("save")
    return [before, await counts(), saved.result, undone[0].result, replay.result]
  })
  const [before, after, saved, undone, replay] = await check()
  assert.deepEqual(before, [1, 1])
  assert.deepEqual(after, [0, 2])
  assert.match(saved, /saved/)
  assert.match(undone, /undone/)
  assert.equal(replay, undone)
})

test("the first run checks two fixed diffs without a model and labels sample evidence", async t => {
  const page = await open(t, 390)
  const requests = []
  page.on("request", req => requests.push(req.url()))
  await action(page, "play")
  assert.equal(await page.getAttribute("[data-run-mode=sample]", "aria-pressed"), "true")
  assert.equal(await page.isVisible("#run-input"), false)
  assert.match(await page.innerText("#run-setup"), /Trigger inactive/)
  await page.click("#start-run")
  await runStatus(page, "Completed · Sample test")
  assert.match(await page.innerText("#trace"), /expected 21, got 10[\s\S]*Taking Yes[\s\S]*Nothing was posted/)
  const [file] = await Promise.all([page.waitForEvent("download"), page.click("#save-run")])
  const saved = JSON.parse(readFileSync(await file.path(), "utf8"))
  assert.equal(saved.mode, "sample")
  assert.equal(saved.receipt, undefined)
  await page.click("#another-run")
  await page.selectOption("#sample-case", "1")
  await page.click("#start-run")
  await runStatus(page, "Completed · Sample test")
  assert.match(await page.innerText("#trace"), /expected 21, got 21[\s\S]*Taking No[\s\S]*No PR was approved/)
  assert.doesNotMatch(await page.innerText("#trace"), /Taking Yes/)
  await page.click("#another-run")
  await page.click("[data-run-mode=local]")
  assert.equal(await page.isChecked("#manual-paths"), true)
  assert.equal(await page.inputValue("#run-input"), "")
  assert.deepEqual(requests, [new URL("./smithers-runtime.mjs", url).href])
})

test("Add to project copies the edited prompt without downloading or changing the draft", async t => {
  for (const width of [390, 1400]) {
    const page = await open(t, width)
    await grantClipboard(page)
    await page.locator("#name").fill("Weekly customer review")
    const before = await draft(page)
    let downloads = 0
    page.on("download", () => { downloads++ })
    await action(page, "export")
    assert.equal(await previewText(page), installPrompt(before, "claude"))
    assert.equal(await page.locator("#skill-agent").inputValue(), "claude")
    await page.getByRole("button", {name: "Copy prompt"}).click()
    await page.getByText("Paste it into your coding agent", {exact: true}).waitFor()
    assert.equal(await clipboard(page), installPrompt(before, "claude"))
    assert.equal(downloads, 0)
    assert.equal(await page.locator("#popup").evaluate(el => el.scrollWidth <= el.clientWidth + 1), true)
    await page.keyboard.press("Escape")
    assert.deepEqual(await draft(page), before)
  }
})

for (const width of [390, 1280]) test("Code matches export and restores the canvas at " + width, async t => {
  const page = await open(t, width)
  await grantClipboard(page)
  const expected = exportTypeScript(await draft(page))
  await page.click("[data-node='1']")
  if (width < 600) await page.keyboard.press("Escape")
  const view = () => page.locator("#world").evaluate(w => [w.style.transform, w.querySelector(".selected")?.dataset.node])
  const before = await view()
  await page.click("#more")
  await action(page, "code")
  assert.match(await page.innerText("#source .source-status"), /Generated plan/)
  await page.click("[data-source=wrap]")
  await page.click("[data-line='6']")
  assert.equal(await page.locator("#source .marked").count(), 1)
  await page.click("[data-source=copy]")
  assert.equal(await clipboard(page), expected)
  await page.keyboard.press("Escape")
  assert.ok(await page.locator("#source").isHidden())
  assert.deepEqual(await view(), before)
})

test("a host can inject an Effect filesystem in Chromium, with no tool access in dry runs", async t => {
  const page = await open(t)
  const { build } = await import("esbuild")
  const fixture = await build({
    stdin: { resolveDir: new URL(".", import.meta.url).pathname, contents: `
      import * as Effect from "effect/Effect"
      import * as FS from "effect/FileSystem"
      window.reads = []
      window.hostFixture = {
        layer: FS.layerNoop({ readFileString: path => Effect.sync(() => {
          window.reads.push(path)
          return "virtual " + path
        }) }),
        tools: new Map([["fs.read", ({input}) => Effect.flatMap(FS.FileSystem, fs => fs.readFileString(input))]])
      }`
    }, write: false, bundle: true, minify: true, platform: "browser"
  })
  await page.addScriptTag({ content: fixture.outputFiles[0].text })
  const result = await page.evaluate(async () => {
    const { execute } = await import("/smithers-runtime.mjs")
    const { play } = await import("/run.mjs")
    const { block } = await import("/flow.mjs")
    const flow = { name: "Read", trigger: block("manual"), steps: [block("tool", "Read", { role: "fs.read" })] }
    const run = mode => play(flow, "/demo", {
      host: window.hostFixture, mode, execute, signal: new AbortController().signal,
      emit: () => {}, ask: async () => "manual"
    })
    const dry = await run("dry")
    const live = await run("local")
    flow.steps[0].role = "fs.write"
    const unbound = await run("local")
    return { dry, live, unbound, reads: window.reads }
  })
  assert.deepEqual(result, { dry: "manual", live: "virtual /demo", unbound: "manual", reads: ["/demo"] })
})

for (const width of [390, 1280]) test("inspector, Play and export agree on tool requirements at " + width, async t => {
  const page = await createPage(t, width)
  await page.goto(new URL("/?pattern=sequence", url).href)
  await page.locator("[data-node='1']").click()
  assert.match(await page.innerText("#tool-binding"), /Included/)
  if (width < 600) await page.keyboard.press("Escape")
  await page.fill("#name", "My version")
  assert.doesNotMatch(await page.innerText("#notice"), /generated plan/)
  await page.click("[data-node='1']")
  await page.getByLabel("Tool name").fill("fs.read")
  assert.match(await page.innerText("#tool-binding"), /Unbound/)
  assert.match(await page.innerText("#notice"), /generated plan/)
  if (width < 600) await page.keyboard.press("Escape")
  await action(page, "export")
  await page.click("#export-panel > summary")
  await page.click("#export-panel .requirements summary")
  const deps = await page.innerText("#export-panel .requirements")
  assert.match(deps, /FileSystem/)
  assert.match(deps, /fs.read · step 1/)
  await page.keyboard.press("Escape")
  await action(page, "play")
  await page.click("#tool-preflight summary")
  assert.match(await page.innerText("#tool-preflight"), /fs.read · Unbound/)
  await page.keyboard.press("Escape")
  await action(page, "undo")
  await action(page, "play")
  assert.match(await page.innerText("#run-setup"), /Installed program · Sequence/)
  assert.equal(await page.locator("#tool-preflight").count(), 0)
  await page.keyboard.press("Escape")
  await action(page, "redo")
  assert.match(await page.innerText("#notice"), /generated plan/)
})

test("schedule inspector previews three UTC dates and clears invalid previews", async t => {
  const page = await open(t)
  await page.clock.setFixedTime(new Date("2026-12-25T09:00:00.000Z"))
  await page.click("[data-node='0']")
  await page.selectOption("[data-field=kind]", "schedule")
  assert.match(await page.innerText("#schedule-preview"), /if activated · 09:00 UTC\s+Dec 28 · Dec 29 · Dec 30/)
  await page.selectOption("[data-field=days]", "5")
  assert.match(await page.innerText("#schedule-preview"), /Jan 1 · Jan 8 · Jan 15/)
  await page.fill("[data-field=time]", "09:01")
  assert.match(await page.innerText("#schedule-preview"), /09:01 UTC\s+Dec 25 · Jan 1 · Jan 8/)
  await page.fill("[data-field=time]", "")
  assert.match(await page.innerText("#schedule-preview"), /valid UTC time/)
})

test("tool preflight respects simulation and compact streaming preserves the full receipt", async t => {
  const page = await open(t, 390)
  await page.evaluate(async () => {
    const { openRun } = await import("/playback.mjs")
    const { block } = await import("/flow.mjs")
    const flow = { name: "Inspect", trigger: block("manual"), steps: [
      block("agent", "Draft"), block("tool", "Look up", { role: "Search" })
    ] }
    const answer = "part ".repeat(140)
    window.__smithersMcp = { runStep: ({ stream }) => new Promise(resolve => {
      stream(answer)
      window.finishStream = () => resolve(answer + "end")
    }) }
    openRun(flow, () => {}, text => { window.receipt = JSON.parse(text) }, { tools: new Map([["Search", () => { throw Error("unexpected host failure") }]]) })
  })
  await page.click("#tool-preflight summary")
  assert.match(await page.innerText("#tool-preflight"), /Unbound/)
  await page.click("[data-run-mode=mcp]")
  assert.match(await page.innerText("#tool-preflight"), /Provided by host/)
  await page.fill("#run-input", "Inspect")
  await page.click("#start-run")
  const output = page.locator("#trace [data-status=writing] > div")
  await output.waitFor()
  assert.match(await page.innerText("#run-progress"), /Draft · 0 done/)
  assert.ok((await output.innerText()).length <= 400)
  await page.click(".output-toggle")
  assert.equal(await output.textContent(), "part ".repeat(140))
  await page.click(".output-toggle")
  await page.evaluate(() => window.finishStream())
  await page.locator("#save-run").waitFor()
  assert.match(await page.innerText("#run-status"), /unexpected/)
  await page.click("#save-run")
  assert.equal(await page.evaluate(() => window.receipt.events.find(e => e.name === "Draft").text), "part ".repeat(140) + "end")
  assert.equal(await page.innerText("#run-progress"), "")
})

test("live progress counts completed steps and JSON results toggle safely to raw text", async t => {
  const page = await open(t)
  await prepareRun(page, [runBlock("tool", "Read files", { text: "Read files" }), runBlock("tool", "Inspect data", { text: "Inspect data" })], "Check files")
  const raw = '{"id":9007199254740993,"data":["<img src=x>","a,b"]}'
  await toolResult(page, "Read files", "Read")
  await page.locator("#trace .question textarea").waitFor()
  assert.match(await page.innerText("#run-progress"), /Waiting for Inspect data · 1 done/)
  await toolResult(page, "Inspect data", raw)
  await runStatus(page, "Completed")
  assert.equal(await page.innerText("#run-progress"), "")
  const body = page.locator("#trace details:last-child > div")
  assert.equal(await body.textContent(), '{\n  "id": 9007199254740993,\n  "data": [\n    "<img src=x>",\n    "a,b"\n  ]\n}')
  assert.equal(await body.locator("img").count(), 0)
  await page.getByRole("button", {name: "Show raw JSON"}).click()
  assert.equal(await body.textContent(), raw)
})

test("export and preview tabs do not collide at 320x568 and keep selected and focused tabs visible", async t => {
  const page = await open(t, 320)
  await page.setViewportSize({ width: 320, height: 568 })

  const assertTabs = async expectedId => {
    const metrics = await page.evaluate(() => {
      const popup = document.querySelector("#popup")
      const list = popup.querySelector(".tabs")
      const listRect = list.getBoundingClientRect()
      const popupRect = popup.getBoundingClientRect()
      const tabs = [...list.querySelectorAll('[role="tab"]')]
      const current = list.querySelector('[role="tab"][aria-selected="true"]')
      const focused = document.activeElement?.matches('#popup .tabs [role="tab"]') ? document.activeElement : null
      const inView = el => {
        const r = el.getBoundingClientRect()
        return r.left >= listRect.left - 1 && r.right <= listRect.right + 1
      }
      const rects = tabs.map(el => {
        const r = el.getBoundingClientRect()
        return {
          id: el.id,
          left: r.left,
          right: r.right,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          flexShrink: getComputedStyle(el).flexShrink
        }
      })
      const collisions = []
      for (let i = 1; i < rects.length; i++) {
        if (rects[i].left < rects[i - 1].right + 1) collisions.push([rects[i - 1].id, rects[i].id])
      }
      return {
        pageOverflow: document.documentElement.scrollWidth - innerWidth,
        popupOverflow: popup.scrollWidth - popup.clientWidth,
        listScrollable: list.scrollWidth > list.clientWidth,
        listFitsPopup: listRect.left >= popupRect.left - 1 && listRect.right <= popupRect.right + 1,
        shrunk: rects.filter(r => r.flexShrink !== "0" || r.scrollWidth > r.clientWidth + 1).map(r => r.id),
        collisions,
        currentId: current?.id ?? null,
        currentVisible: current ? inView(current) : false,
        focusedId: focused?.id ?? null,
        focusedVisible: focused ? inView(focused) : null
      }
    })
    assert.equal(metrics.pageOverflow, 0)
    assert.equal(metrics.popupOverflow, 0)
    assert.equal(metrics.listScrollable, true)
    assert.equal(metrics.listFitsPopup, true)
    assert.deepEqual(metrics.shrunk, [])
    assert.deepEqual(metrics.collisions, [])
    assert.equal(metrics.currentId, expectedId)
    assert.equal(metrics.currentVisible, true)
    if (metrics.focusedId) assert.equal(metrics.focusedVisible, true)
  }

  await action(page, "export")
  await page.locator(".skill-install [data-action=preview]").click()
  await action(page, "prompt")
  await assertTabs("tab-prompt")
  assert.equal(await page.evaluate(() => document.activeElement?.id), "tab-prompt")

  await page.keyboard.press("ArrowLeft")
  await assertTabs("tab-trigger")
  assert.equal(await page.evaluate(() => document.activeElement?.id), "tab-trigger")

  await page.keyboard.press("ArrowLeft")
  await assertTabs("tab-typescript")
  assert.equal(await page.evaluate(() => document.activeElement?.id), "tab-typescript")

  await page.keyboard.press("Home")
  await assertTabs("tab-prompt")
  assert.equal(await page.evaluate(() => document.activeElement?.id), "tab-prompt")

  await page.keyboard.press("ArrowRight")
  await page.keyboard.press("ArrowRight")
  await assertTabs("tab-install")
  const otherTarget = Object.keys(installTargets).find(key => key !== "claude") ?? Object.keys(installTargets)[0]
  await action(page, "install-target-" + otherTarget)
  await assertTabs("tab-install")

  await page.keyboard.press("Escape")
  await action(page, "preview")
  await assertTabs("tab-preview")
  assert.equal(await page.evaluate(() => document.activeElement?.id), "tab-preview")

  // Focusing a scrolled-away tab brings it back into view.
  await page.evaluate(() => {
    const list = document.querySelector("#popup .tabs")
    list.scrollLeft = list.scrollWidth
    document.querySelector("#popup pre").focus()
  })
  await page.locator("#tab-preview").focus()
  await assertTabs("tab-preview")
  await page.keyboard.press("Escape")
})

test("popup dialogs expose accessible names and place initial focus inside content across flows", async t => {
  const assertPopup = async (page, expectedName) => {
    const info = await page.evaluate(() => {
      const popup = document.querySelector("#popup")
      const labelledBy = popup.getAttribute("aria-labelledby")
      const labelEl = labelledBy ? document.getElementById(labelledBy) : null
      const name = (labelEl?.textContent ?? popup.getAttribute("aria-label") ?? "").trim()
      const active = document.activeElement
      return {
        open: popup.open,
        name,
        focusInside: popup.contains(active),
        activeAction: active?.dataset?.action ?? null,
        activeTag: active?.tagName ?? null
      }
    })
    assert.equal(info.open, true)
    assert.ok(info.name.length > 0)
    if (expectedName) assert.equal(info.name, expectedName)
    assert.equal(await page.getByRole("dialog", { name: info.name }).count(), 1)
    assert.equal(info.focusInside, true)
    assert.notEqual(info.activeAction, "close")
    return info
  }

  // Fresh visit: choosing an agent stays in the welcome panel (separate page so MCP session fetch cannot fail static server 404 checks)
  const fresh = await browser.newPage({ viewport: { width: 1400, height: 880 } })
  const pageErrors = []
  fresh.on("pageerror", error => pageErrors.push(error.message))
  t.after(async () => {
    await fresh.close()
    assert.deepEqual(pageErrors, [])
  })
  await fresh.goto(url)
  await fresh.waitForSelector("#popup[open].welcome")
  await assertPopup(fresh)
  await fresh.locator('#popup [data-action^="pair-"]').first().click()
  await fresh.waitForSelector("#popup[open].welcome pre", { state: "attached" })
  await assertPopup(fresh)
  await fresh.keyboard.press("Escape")
  await fresh.waitForSelector("#popup", { state: "hidden" })

  await action(fresh, "connect")
  await fresh.waitForSelector("#popup[open].connect")
  await assertPopup(fresh)
  await fresh.keyboard.press("Escape")
  await fresh.waitForSelector("#popup", { state: "hidden" })
  await fresh.waitForFunction(() => document.activeElement?.dataset?.action === "connect")

  const page = await open(t)
  await page.context().grantPermissions([])

  await action(page, "templates")
  await assertPopup(page, "Templates and drafts")
  await action(page, "import-skill")
  const importInfo = await assertPopup(page, "Import SKILL.md")
  assert.equal(importInfo.activeTag, "TEXTAREA")
  await page.keyboard.press("Escape")
  await page.waitForSelector("#popup", { state: "hidden" })
  await page.waitForFunction(() => document.activeElement?.dataset?.action === "templates")

  await action(page, "skill-settings")
  const skillInfo = await assertPopup(page, "Skill settings")
  assert.equal(skillInfo.activeTag, "INPUT")
  await page.keyboard.press("Escape")
  await page.waitForSelector("#popup", { state: "hidden" })
  await page.waitForFunction(() => document.activeElement?.dataset?.action === "skill-settings")

  await action(page, "export")
  const exportInfo = await assertPopup(page, "Install as a skill")
  assert.equal(exportInfo.activeTag, "SELECT")
  await page.keyboard.press("Escape")
  await page.waitForSelector("#popup", { state: "hidden" })
  await page.waitForFunction(() => document.activeElement?.dataset?.action === "export")

  await action(page, "share")
  await page.waitForSelector("#popup[open] textarea[readonly]")
  const shareInfo = await assertPopup(page, "Copy link")
  assert.equal(shareInfo.activeTag, "TEXTAREA")
  await page.keyboard.press("Escape")
  await page.waitForSelector("#popup", { state: "hidden" })
  await page.waitForFunction(() => document.activeElement?.dataset?.action === "share")
})

test("mobile sheets contain focus, restore focus on Escape, respect dialogs and source view, and preserve phone and desktop workflows", async t => {
  const phone = await open(t, 320)
  await phone.setViewportSize({ width: 320, height: 568 })
  await phone.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))

  const initialPhone = await phone.evaluate(() => {
    const canvas = document.querySelector("#canvas")
    const inspector = document.querySelector("#inspector")
    const library = document.querySelector("#library")
    const nodes = [...document.querySelectorAll("#world .node")]
    const canvasRect = canvas.getBoundingClientRect()
    const visibleNodes = nodes.filter(node => {
      const r = node.getBoundingClientRect()
      return r.width > 0 && r.height > 0 && r.bottom > canvasRect.top && r.top < canvasRect.bottom && r.right > canvasRect.left && r.left < canvasRect.right
    })
    return {
      canvasInert: canvas.inert,
      inspectorHidden: inspector.hidden,
      libraryOpen: library.classList.contains("open"),
      nodeCount: nodes.length,
      visibleNodeCount: visibleNodes.length,
      pageOverflow: document.documentElement.scrollWidth - innerWidth
    }
  })
  assert.deepEqual(initialPhone, {
    canvasInert: false,
    inspectorHidden: true,
    libraryOpen: false,
    nodeCount: 5,
    visibleNodeCount: 5,
    pageOverflow: 0
  })

  await phone.locator('[data-node="1"]').click()
  assert.deepEqual(await phone.evaluate(() => {
    const canvas = document.querySelector("#canvas")
    const inspector = document.querySelector("#inspector")
    return {
      hidden: inspector.hidden,
      role: inspector.getAttribute("role"),
      modal: inspector.getAttribute("aria-modal"),
      canvasInert: canvas.inert,
      focusInInspector: inspector.contains(document.activeElement),
      focusInCanvas: canvas.contains(document.activeElement)
    }
  }), {
    hidden: false,
    role: "dialog",
    modal: "true",
    canvasInert: true,
    focusInInspector: true,
    focusInCanvas: false
  })

  await phone.keyboard.press("Shift+Tab")
  assert.equal(await phone.evaluate(() => document.querySelector("#inspector").contains(document.activeElement)), true)
  await phone.keyboard.press("Tab")
  assert.equal(await phone.evaluate(() => document.querySelector("#inspector").contains(document.activeElement)), true)

  // Dialog over mobile inspector: Escape closes only the dialog
  await action(phone, "after")
  await phone.waitForSelector("#popup[open]")
  await phone.keyboard.press("Escape")
  await phone.waitForSelector("#popup", { state: "hidden" })
  assert.equal(await phone.locator("#inspector").isVisible(), true)
  assert.equal(await phone.evaluate(() => document.querySelector("#canvas").inert), true)

  // Editing Block name re-renders #world; Escape still returns focus to the block
  await phone.getByLabel("Block name").fill("Check pull request")
  await phone.keyboard.press("Escape")
  assert.equal(await phone.locator("#inspector").isVisible(), false)
  assert.deepEqual(await phone.evaluate(() => ({
    canvasInert: document.querySelector("#canvas").inert,
    role: document.querySelector("#inspector").getAttribute("role"),
    activeNode: document.activeElement?.dataset?.node ?? null
  })), { canvasInert: false, role: null, activeNode: "1" })

  // Mobile library contains focus and Escape closes it even from the search input
  await action(phone, "library")
  assert.deepEqual(await phone.evaluate(() => {
    const library = document.querySelector("#library")
    const canvas = document.querySelector("#canvas")
    return {
      open: library.classList.contains("open"),
      role: library.getAttribute("role"),
      modal: library.getAttribute("aria-modal"),
      canvasInert: canvas.inert,
      focusInLibrary: library.contains(document.activeElement)
    }
  }), { open: true, role: "dialog", modal: "true", canvasInert: true, focusInLibrary: true })

  await phone.keyboard.press("Shift+Tab")
  assert.equal(await phone.evaluate(() => document.querySelector("#library").contains(document.activeElement)), true)
  await phone.locator("#find").fill("agent")
  await phone.keyboard.press("Escape")
  assert.deepEqual(await phone.evaluate(() => {
    const library = document.querySelector("#library")
    return {
      open: library.classList.contains("open"),
      role: library.getAttribute("role"),
      canvasInert: document.querySelector("#canvas").inert,
      activeAction: document.activeElement?.dataset?.action ?? null
    }
  }), { open: false, role: null, canvasInert: false, activeAction: "library" })

  // Source view on mobile: Escape closes source view and returns focus to Code button
  await phone.locator("#more").click()
  await action(phone, "code")
  assert.equal(await phone.locator("#source").isVisible(), true)
  assert.equal(await phone.evaluate(() => document.querySelector("#canvas").inert), true)
  await phone.keyboard.press("Escape")
  assert.equal(await phone.locator("#source").isHidden(), true)
  assert.equal(await phone.evaluate(() => document.querySelector("#canvas").inert), false)
  assert.equal(await phone.evaluate(() => document.activeElement?.id), "more")

  // Desktop stays non-modal and leaves the library visible on Escape
  const desktop = await open(t, 1280)
  await desktop.locator('[data-node="1"]').click()
  assert.deepEqual(await desktop.evaluate(() => ({
    inspectorHidden: document.querySelector("#inspector").hidden,
    inspectorRole: document.querySelector("#inspector").getAttribute("role"),
    libraryRole: document.querySelector("#library").getAttribute("role"),
    canvasInert: document.querySelector("#canvas").inert,
    activeNode: document.activeElement?.dataset?.node ?? null
  })), { inspectorHidden: false, inspectorRole: null, libraryRole: null, canvasInert: false, activeNode: "1" })
  await desktop.keyboard.press("Escape")
  assert.equal(await desktop.locator("#inspector").isVisible(), false)
  assert.equal(await desktop.locator("#library").isVisible(), true)
  assert.equal(await desktop.evaluate(() => document.querySelector("#canvas").inert), false)
})

for (const width of [390, 1280]) test("Code mode edits canvas instructions and protects unsupported drafts at " + width, async t => {
  const page = await open(t, width)
  const initial = await draft(page)
  assert.ok(await page.locator('[data-action="code"]').isHidden())
  await page.click("#more")
  const [direct] = await Promise.all([page.waitForEvent("download"), page.click("#advanced [data-source=download]")])
  assert.equal(readFileSync(await direct.path(), "utf8"), exportTypeScript(initial))
  await page.click("#more")
  await page.keyboard.press("Escape")
  assert.ok(await page.locator("#more").evaluate(el => el === document.activeElement))
  await page.click("#more")
  await action(page, "code")
  const raw = page.locator("#source textarea")
  const button = name => page.click('[data-source="' + name + '"]')
  await button("edit")
  const source = await raw.inputValue()
  assert.equal(source, exportTypeScript(initial))
  const next = 'Check "unsafe" input.\n</textarea><script>throw 1</script>'
  const edited = source.replace(JSON.stringify(initial.steps[0].text), JSON.stringify(next))
  await raw.fill(edited)
  await button("apply")
  assert.ok(await raw.isHidden())
  await button("edit")
  const updated = structuredClone(initial)
  updated.steps[0].text = next
  assert.equal(await raw.inputValue(), exportTypeScript(updated))
  const unsupported = edited + "\nthrow Error('must never run')"
  await raw.fill(unsupported)
  await page.keyboard.press("Escape")
  assert.ok(await page.locator(".source-status.error").isVisible())
  await action(page, "canvas")
  assert.equal(await raw.inputValue(), unsupported)
  const [file] = await Promise.all([page.waitForEvent("download"), button("save")])
  assert.equal(readFileSync(await file.path(), "utf8"), unsupported)
  page.once("dialog", dialog => dialog.dismiss())
  await button("cancel")
  assert.equal(await raw.inputValue(), unsupported)
  page.once("dialog", dialog => dialog.accept())
  await button("cancel")
  await action(page, "canvas")
  assert.deepEqual(await draft(page), updated)
  await action(page, "undo")
  assert.deepEqual(await draft(page), initial)
})

test("skill agent picker copies the selected instructions and keeps other formats accessible", async t => {
  const page = await open(t, 320)
  await grantClipboard(page)
  const flow = await draft(page)
  await action(page, "export")
  const panel = page.locator(".skill-install")
  assert.equal(await panel.locator("pre").isVisible(), false)
  for (const id of ["codex", "cursor", "agy", "http", "claude"]) {
    await panel.locator("select").selectOption(id)
    assert.equal(await panel.locator("select").inputValue(), id)
    await panel.locator("#export-panel > summary").click()
    assert.equal(await panel.locator("pre").innerText(), installPrompt(flow, id))
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await action(page, "copy")
    await panel.locator(".export-status:not(:empty)").waitFor()
    assert.equal(await clipboard(page), installPrompt(flow, id))
  }
  await panel.locator("[data-action=preview]").click()
  assert.equal(await previewText(page), exportSkill(flow).markdown)
  await page.keyboard.press("Escape")
  assert.deepEqual(await draft(page), flow)
})

test("Inbox presents the real proposal, blocks synthetic approval and resumes once", async t => {
  const page = await open(t)
  const proposal = "private proposal <button>Run</button>"
  await prepareRun(page, [
    runBlock("approve", "Review proposal", { text: "Proceed?" }),
    runBlock("tool", "After review", { text: "Only after approval" })
  ], proposal)
  await page.locator(".node.blocked").waitFor()
  await page.click("#run-inbox")
  const box = page.locator("#inbox")
  assert.ok((await box.innerText()).includes(proposal))
  const approve = box.getByRole("button", { name: "Approve", exact: true })
  await approve.evaluate(button => button.click())
  await page.keyboard.press("Escape")
  await page.locator("#trace .question[data-review]").waitFor()
  await page.click("#run-inbox")
  await approve.click()
  await toolResult(page, "Only after approval", "finished")
  await runStatus(page, "Completed")
  await page.click("#run-inbox")
  assert.match(await box.innerText(), /Review proposal · Approved/)
  await box.getByText("Clear history").click()
  assert.match(await box.innerText(), /Nothing here yet/)
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }])), /private proposal/)
})

test("Inbox subscriptions collect only the requested step in this tab", async t => {
  const page = await open(t)
  await page.click('[data-node="1"]')
  await page.click("[data-subscription]")
  await action(page, "play")
  await page.click("#start-run")
  await runStatus(page, "Completed")
  await page.click("#run-inbox")
  assert.equal(await page.locator("#inbox details").count(), 1)
  assert.match(await page.locator("#inbox details").textContent(), /Review changes · Output/)
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await page.click('[data-node="1"]')
  await page.getByText("Sending to Inbox · Stop").click()
  await action(page, "play")
  await page.click("#start-run")
  await runStatus(page, "Completed")
  await page.click("#run-inbox")
  assert.equal(await page.locator("#inbox details").count(), 1)
})

test("Inbox on mobile preserves the installed review and records only the validated outcome", async t => {
  const page = await createPage(t, 390)
  await openApproval(page)
  await page.fill("#run-input", "Proposed note")
  await page.click("#start-run")
  await page.locator(".review-note").waitFor()
  await page.click("#run-inbox")
  await page.fill("#inbox .review-note textarea", "Keep the original")
  await page.getByRole("button", { name: "Close inbox" }).click()
  assert.equal(await page.locator("#trace .review-note textarea").inputValue(), "Keep the original")
  await page.click("#run-inbox")
  await page.getByRole("button", { name: "Deny", exact: true }).click()
  await runStatus(page, "Completed")
  assert.match(await page.locator("#trace details:last-child").innerText(), /saved note unchanged/)
  await page.click("#run-inbox")
  assert.match(await page.locator("#inbox details").textContent(), /Denied.*Keep the original/s)
})

test("Live needs setup before starting and dry runs stay available", async t => {
  const page = await open(t, 390)
  assert.deepEqual(await page.locator("#world .live-issue").allTextContents(), ["Connect GitHub"])
  assert.match(await page.innerText(".setup-live"), /4 steps/)
  await page.click(".setup-live")
  assert.equal(await page.locator(".provider-setup select").count(), 0)
  assert.match(await page.innerText(".provider-setup"), /No agents connected · 4 steps/)
  await page.getByRole("button", { name: "Close setup" }).click()
  await action(page, "play")
  await page.click("[data-run-mode=providers]")
  assert.equal(await page.isDisabled("#start-run"), true)
  assert.match(await page.textContent("#live-summary"), /No host connected/)
  await page.click("#live-setup")
  await page.getByRole("button", { name: "Close setup" }).click()
  assert.equal(await page.isDisabled("#start-run"), true)
  await page.click("[data-run-mode=dry]")
  assert.equal(await page.isEnabled("#start-run"), true)
})

test("Setup gates Live, then routes each model step to its assigned host and repository", async t => {
  const page = await open(t)
  await page.evaluate(() => {
    const base = { account: "team", revision: 1, available: true }
    window.calls = []
    const agent = id => ({
      ...base, id, kind: "local", paired: true, models: [{ id: "tiny", efforts: ["low", "high"] }],
      run({ agent, model, effort, github, step }) {
        window.calls.push([agent, model, effort, github.repository])
        return step.kind === "branch" ? "0" : "checked"
      }
    })
    window.__smithersProviders = {
      registry: {
        account: base.account, agents: [agent("first"), agent("second"), { ...agent("foreign"), account: "elsewhere" }],
        github: { installations: [{ ...base, id: "app", repositories: [{ id: "42", fullName: "team/repo", available: true }] }] }
      },
      connectGitHub() { window.connected = true }
    }
  })
  await action(page, "assign")
  const select = (key, value = "0") => page.selectOption(`[data-setting="${key}"]`, value)
  await page.check('[data-setting="account"]')
  await page.getByRole("button", { name: "Connect GitHub", exact: true }).click()
  assert.equal(await page.evaluate(() => window.connected), true)
  await select("app")
  await select("repo")
  assert.doesNotMatch(await page.locator(".provider-setup").textContent(), /foreign/)
  await select("default")
  await select("default-model")
  await select("default-effort")
  await select("1", "1")
  await select("1-model")
  await select("1-effort", "1")
  assert.match(await page.locator(".provider-setup").textContent(), /Ready for Live/)
  await page.getByRole("button", { name: "Close setup" }).click()
  await page.waitForSelector(".assigned")
  assert.equal(await page.isVisible(".setup-live"), false)
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /team\/repo|tiny/)
  await action(page, "play")
  await page.click("[data-run-mode=providers]")
  await page.fill("#run-input", "test")
  await page.uncheck("#manual-paths")
  await page.evaluate(() => {
    // Disconnect between the last readiness check and the click.
    window.__smithersProviders.registry.agents[1].paired = false
    document.querySelector("#start-run").click()
  })
  await page.waitForSelector("#start-run:disabled")
  assert.match(await page.textContent("#live-summary"), /Disconnected/)
  assert.deepEqual(await page.evaluate(() => window.calls), [])
  await page.evaluate(() => { window.__smithersProviders.registry.agents[1].paired = true })
  await page.click("#start-run")
  await page.waitForSelector("#run-status:text('Completed')")
  assert.deepEqual(await page.evaluate(() => window.calls), [
    ["second", "tiny", "high", "42"], ["first", "tiny", "low", "42"], ["first", "tiny", "low", "42"]
  ])
})

for (const width of [390, 1400]) {
  test("inspect real runs, compare a step and check saved evals at " + width, async t => {
    const page = await open(t, width)
    const history = page.locator("#run-history")
    const inspect = () => page.locator("#playback [data-records]:visible").click()
    const close = () => history.getByRole("button", { name: "Close history" }).click()
    await action(page, "play")
    await inspect()
    assert.match(await history.innerText(), /No history yet/)
    await close()
    await page.click("#start-run")
    await runStatus(page, "Completed · Sample test")
    await inspect()
    assert.doesNotMatch(await history.innerText(), /expected 21, got 10/)
    assert.equal(await history.getByText("Save as eval").count(), 0)
    await close()
    for (const choice of ["0", "1"]) {
      await page.click("#another-run")
      assert.equal(await page.isChecked("#keep-results"), false)
      await page.check("#keep-results")
      await page.selectOption("#sample-case", choice)
      await page.click("#start-run")
      await runStatus(page, "Completed · Sample test")
    }
    await inspect()
    await history.getByRole("button", { name: "Review changes", exact: true }).click()
    assert.match(await history.innerText(), /Step history/)
    await history.getByLabel("Compare with").selectOption({ index: 1 })
    assert.match(await history.innerText(), /expected 21, got 21/)
    assert.match(await history.innerText(), /expected 21, got 10/)
    assert.ok(await history.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    await history.getByText("Save as eval").first().click()
    await history.getByLabel("Expected text").fill("expected 21, got 21")
    await history.getByRole("button", { name: "Save eval" }).click()
    assert.match(await history.innerText(), /Step · Review changes/)
    assert.match(await history.innerText(), /Pass/)
    assert.match(await history.innerText(), /Different trigger input/)
    await history.locator("[data-runs]").click()
    await history.getByText("Save as eval").click()
    await history.getByLabel("Expected text").fill("Will never match")
    await history.getByRole("button", { name: "Save eval" }).click()
    assert.match(await history.innerText(), /Workflow · Based on/)
    assert.match(await history.innerText(), /Fail/)
    await close()
    await page.getByRole("button", { name: "Close run" }).click()
    await page.locator('[data-node="1"]').click()
    await action(page, "step-history")
    assert.match(await history.innerText(), /expected 21, got 21/)
    await close()
    await page.reload()
    await action(page, "play")
    await inspect()
    assert.match(await history.innerText(), /expected 21, got 21/)
    await history.locator("[data-evals]").click()
    assert.match(await history.innerText(), /Will never match/)
    await history.getByText("Clear history").click()
    await history.getByText("Delete runs and evals").click()
    await history.getByText(/No history yet/).waitFor()
    assert.doesNotMatch(await page.evaluate(() => JSON.stringify(localStorage)), /expected 21, got 21|Will never match/)
  })
}

test("inspect cache provenance without counting reused results as fresh evals", async t => {
  const page = await open(t)
  await page.evaluate(async () => {
    const { beginHistory } = await import("./history-store.mjs")
    const { templates, walk } = await import("./flow.mjs")
    const flow = templates.review()
    const context = { family: "builtin:" + flow.name, variant: "Cache test" }
    for (const cached of [true, false]) {
      const run = beginHistory(flow, context, "local", true, [], message => { throw Error(message) })
      run.event(flow.trigger, "done", "The same input")
      for (const step of walk(flow.steps)) {
        run.event(step, "done", "The same result", cached ? { kind: "cache-hit", key: "test-hit" } : undefined)
      }
      run.finish("completed")
    }
  })
  await action(page, "play")
  await page.locator("#playback [data-records]:visible").click()
  const history = page.locator("#run-history")
  await history.getByRole("button", { name: "Review changes", exact: true }).click()
  await history.getByLabel("Compare with").selectOption({ index: 1 })
  assert.match(await history.innerText(), /Fresh/)
  assert.match(await history.innerText(), /From cache/)
  await history.getByText("Save as eval").first().click()
  await history.getByRole("button", { name: "Save eval" }).click()
  assert.match(await history.innerText(), /From cache/)
  assert.equal(await history.getByText("Pass", { exact: true }).count(), 1)
})

test("history remains inspectable in the tab when device storage is full", async t => {
  const page = await open(t)
  await page.evaluate(() => {
    const set = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("run-records:")) throw new DOMException("Full", "QuotaExceededError")
      return set.call(this, key, value)
    }
  })
  await action(page, "play")
  await page.click("#start-run")
  await runStatus(page, "Completed · Sample test")
  await page.locator("#playback [data-records]:visible").click()
  assert.match(await page.innerText("#run-history"), /Storage unavailable/)
  assert.match(await page.innerText("#run-history"), /Review changes/)
})

test("eval identity includes named fields alongside free text without retaining either by default", async t => {
  const page = await open(t)
  const records = await page.evaluate(async () => {
    const { beginHistory, recordsFor } = await import("./history-store.mjs")
    const { templates } = await import("./flow.mjs")
    const flow = templates.review()
    const context = { family: crypto.randomUUID(), variant: "Named fields" }
    for (const repo of ["private-repo-A", "private-repo-B"]) {
      const run = beginHistory(flow, context, "dry", false, [], message => { throw Error(message) }, { repo })
      run.event(flow.trigger, "done", "private free text")
      run.finish("stopped")
    }
    return (await recordsFor(flow, context.family)).runs.map(item => item.raw)
  })
  assert.notEqual(records[0].input.digest, records[1].input.digest)
  assert.doesNotMatch(JSON.stringify(records), /private-repo|private free text/)
})

test("subflow conversion, local version edits, history, reuse and portable export", async t => {
  const page = await open(t)
  const click = key => action(page, key)
  const confirm = page.locator("[data-confirm]")
  await page.locator('[data-node="1"]').click()
  await click("convert-child")
  await page.locator(".child-editor input").fill("Review child")
  await confirm.click()
  await click("open-child")
  await page.locator("[data-instruction]").fill("Look for regressions")
  await confirm.click()
  await click("undo")
  await page.locator('[data-node="1"]').click()
  await click("open-child")
  assert.match(await page.locator("[data-instruction]").inputValue(), /pull request diff/)
  await click("close")
  await click("redo")
  await page.reload()
  await page.locator('[data-node="1"]').click()
  await click("open-child")
  assert.equal(await page.locator("[data-instruction]").inputValue(), "Look for regressions")
  await click("close")
  const exported = (await downloadSkill(page)).contents
  assert.match(exported, /Look for regressions/)
  assert.doesNotMatch(exported, /Subflow/)
  await click("close")
  await page.locator('[data-node="1"]').click()
  await click("after")
  await click("reuse-child")
  await confirm.click()
  assert.equal(await page.locator("#world .node small").allTextContents().then(labels => labels.filter(s => s === "Subflow").length), 2)
})

test("shift selection previews external inputs and rejects invalid edits", async t => {
  const page = await open(t)
  await page.locator('[data-node="1"]').click()
  await page.locator('#inspector textarea[data-field=text]').fill("Review {{input}}")
  await page.locator('[data-node="2"]').click({ modifiers: ["Shift"] })
  assert.match(await page.locator("#component-selection").innerText(), /4 selected/)
  await page.locator("#component-selection [data-action=convert-child]").click()
  assert.match(await page.locator("[data-summary]").innerText(), /4 selected/)
  assert.match(await page.locator("[data-summary]").innerText(), /\{\{input\}\}/)
  await page.locator("[data-confirm]").click()
  await action(page, "open-child")
  await page.locator("[data-instruction]").first().fill("Review {{missing}}")
  assert.ok(await page.locator("[data-confirm]").isDisabled())
  await action(page, "close")
  await page.click("#more")
  await action(page, "code")
  assert.match(await page.locator("#source pre").innerText(), /Review /)
  assert.doesNotMatch(await page.locator("#source pre").innerText(), /Subflow|missing\}\}/)
})

test("trigger tests use editable events and cannot enable without a host", async t => {
  const page = await open(t, 390)
  await page.click('[data-node="0"]')
  await action(page, "test-trigger")
  const dialog = page.getByRole("dialog", { name: "Test trigger" })
  const event = dialog.locator("textarea")
  const original = await event.inputValue()
  assert.match(original, /main/)
  await dialog.locator("[data-check]").click()
  assert.equal(await dialog.getByRole("status").innerText(), "Event matched.")
  assert.match(await dialog.innerText(), /No host connected/)
  assert.ok(await dialog.locator("[data-enable]").isDisabled())
  await event.fill(original.replaceAll("main", "other"))
  await dialog.locator("[data-check]").click()
  assert.match(await dialog.getByRole("status").innerText(), /didn’t match/)
  await event.fill("{")
  await dialog.locator("[data-check]").click()
  assert.match(await dialog.getByRole("status").innerText(), /valid JSON/)
  await page.keyboard.press("Escape")
  assert.equal(await page.inputValue('[data-field="text"]'), "main")
})

test("scheduled trigger requires explicit enable and a confirmed host receipt", async t => {
  const page = await open(t)
  const flow = { name: "Audit", trigger: runBlock("schedule"), steps: [runBlock("approve")] }
  await page.evaluate(flow => localStorage.setItem("smithers.patterns.draft.v1", JSON.stringify(flow)), flow)
  await page.reload()
  await page.evaluate(() => {
    window.calls = []
    window.__smithersProviders = {
      registry: { account: "team" },
      triggers: {
        async publish({ selection, flow }) {
          window.calls.push([selection.account, flow.name])
          if (window.calls.length === 1) throw new Error("offline")
          return "receipt"
        },
        async disable(id) { window.calls.push(id) }
      }
    }
  })
  await page.click('[data-node="0"]')
  await action(page, "test-trigger")
  const dialog = page.getByRole("dialog", { name: "Test trigger" })
  await dialog.locator("[data-setup]").click()
  await page.check('[data-setting="account"]')
  await page.getByRole("button", { name: "Close setup" }).click()
  await dialog.locator("[data-check]").click()
  assert.deepEqual(await page.evaluate(() => window.calls), [])
  const enable = dialog.locator("[data-enable]")
  await enable.click()
  assert.match(await dialog.getByRole("status").innerText(), /could not confirm/)
  assert.ok(await dialog.locator("[data-disable]").isHidden())
  assert.ok(await enable.isDisabled())
  await dialog.locator("[data-check]").click()
  await enable.click()
  await dialog.locator("[data-disable]").click()
  assert.deepEqual(await page.evaluate(() => window.calls), [["team", "Audit"], ["team", "Audit"], "receipt"])
})

for (const width of [390, 1280]) test("connector action picker preserves instructions and supports custom tools and Setup at " + width, async t => {
  const page = await createPage(t, width)
  await page.goto(new URL("/?pattern=sequence", url).href)
  await page.click("[data-node='1']")
  const picker = page.getByLabel("Connector action", { exact: true })
  const role = page.getByLabel("Tool name")
  const instructions = page.locator('[data-field="text"]')
  const before = await instructions.inputValue()
  assert.equal(await picker.locator("optgroup option").count(), 48)
  assert.equal(await picker.locator('[value*="receive"]').count(), 0)
  await page.getByText("Incoming events (2)", { exact: true }).click()
  assert.match(await page.innerText("#inspector"), /receiveFormResponse.*formId/)
  assert.match(await page.innerText("#inspector"), /receiveInviteeChange.*organization/)
  const name = "connectors.slack.listReplies"
  await picker.selectOption(name)
  assert.equal(await role.inputValue(), name)
  assert.equal(await instructions.inputValue(), before)
  assert.match(await page.innerText("#connector-fields"), /channelId, ts, limit/)
  assert.match(await page.innerText("#tool-binding"), /Unbound/)
  await role.fill("custom.tool")
  assert.equal(await picker.inputValue(), "")
  assert.doesNotMatch(await page.innerText("#connector-fields"), /channelId/)
  await picker.selectOption(name)
  await page.evaluate(name => {
    window.__smithersProviders = { registry: {
      account: "team", providers: [{ account: "team", id: "workspace", revision: 1,
        available: true, tools: new Map([[name, () => "replies"]]) }]
    } }
  }, name)
  await action(page, "assign")
  const provider = page.locator('[data-setting="1"]')
  await provider.selectOption({ label: "workspace" })
  assert.equal(await provider.inputValue(), "0")
})

test("subflows preserve canvas assignments, subscriptions, step history and direct TypeScript download", async t => {
  const page = await open(t)
  const initial = await draft(page)
  await page.click('[data-node="2"]')
  await action(page, "convert-child")
  await page.locator(".child-editor input").fill("Routing")
  await page.click("[data-confirm]")
  await page.click("#more")
  const [direct] = await Promise.all([page.waitForEvent("download"), page.click("#advanced [data-source=download]")])
  assert.equal(readFileSync(await direct.path(), "utf8"), exportTypeScript(initial))
  await page.click("#more")
  await action(page, "code")
  assert.ok(await page.isDisabled("[data-source=edit]"))
  await action(page, "canvas")
  await page.evaluate(() => {
    window.__smithersProviders = { registry: { account: "team", agents: [
      { id: "reviewer", account: "team", available: true, revision: 1, kind: "cloud", run: () => "review", models: [{ id: "tiny" }] }
    ] } }
  })
  await page.click('[data-node="1"]')
  await page.click("[data-subscription]")
  await action(page, "assign")
  assert.equal(await page.evaluate(() => document.activeElement.dataset.setting), "1")
  await page.check('[data-setting="account"]')
  await page.selectOption('[data-setting="1"]', "0")
  await page.selectOption('[data-setting="1-model"]', "0")
  await page.getByRole("button", { name: "Close setup" }).click()
  assert.match(await page.locator('[data-node="1"] .assigned').innerText(), /reviewer/)
  await action(page, "play")
  await page.click("#start-run")
  await runStatus(page, "Completed")
  await page.click("#run-inbox")
  assert.match(await page.locator("#inbox details").textContent(), /Review changes · Output/)
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await page.click('[data-node="1"]')
  await action(page, "step-history")
  await page.getByRole("heading", { name: "Step history" }).waitFor()
})

test("project evals open from the catalog and menu and display local JSON without changing the draft", async t => {
  for (const width of [390, 1400]) {
    const page = await open(t, width)
    if (width === 390) await page.click("#more")
    else {
      await action(page, "guide")
      await page.locator("#search").fill("Eval suite")
    }
    await action(page, "project-evals")
    const dialog = page.locator("#run-history")
    assert.match(await dialog.innerText(), /smthrs eval list --format json/)
    const read = async data => {
      await dialog.locator("textarea").fill(JSON.stringify(data))
      await dialog.getByText("Read JSON").click()
    }
    await read({ suites: [{ name: "hello" }, { name: "nested/test" }] })
    await dialog.locator("select").selectOption({ index: 1 })
    assert.match(await dialog.innerText(), /smthrs eval run nested\/test --output/)
    const sample = { case: "<img>", scorer: "polite", stepKey: "hello", kind: "score", score: 0.75, at: "today" }
    const run = { version: 1, suite: "hello", runId: "r1", cases: [{ case: sample.case, observations: [sample] }], observations: [sample] }
    await dialog.locator("input").setInputFiles({ name: "scores.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(run)) })
    await dialog.getByText("hello · Scored").waitFor()
    assert.equal(await dialog.locator("[data-output]").count(), 0)
    assert.equal(await dialog.locator("img").count(), 0)
    assert.match(await dialog.innerText(), /polite ·\s*0.75/)
    assert.match(await dialog.innerText(), /smthrs eval compare r1 --output/)
    assert.ok(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth))
    await read({ wrong: true })
    assert.match(await dialog.innerText(), /Expected Smithers/)
    assert.doesNotMatch(await dialog.innerText(), /Scored/)
    await page.keyboard.press("Escape")
    assert.equal(await page.locator("#name").inputValue(), "Pull request review")
  }
})

test("engineering patterns run from share links and download local evidence", async t => {
  const page = await createPage(t)
  for (const [slug, title, expected] of [
    ["sidecar-shadow", "Sidecar shadow", "Primary retained"],
    ["launch-readiness", "Launch readiness", "Repair and retest"],
    ["work-overlap", "Work overlap", "Overlapping edits"],
    ["classify-active-projects", "Classify active projects", "maintained"],
    ["vibelang-dialect-lab", "VibeLang dialect lab", "Net tokens saved: 30"]
  ]) {
    await page.goto(new URL("/?pattern=" + slug, url).href)
    await page.waitForFunction(name => document.querySelector("#name").value === name, title, { timeout: 9000 })
    await action(page, "play")
    await page.waitForSelector('#run-setup[data-runtime="ready"]')
    await page.click("#start-run")
    await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed · This browser", null, { timeout: 9000 })
    const [file] = await Promise.all([page.waitForEvent("download"), page.click("#save-run")])
    const { receipt } = JSON.parse(readFileSync(await file.path(), "utf8"))
    assert.equal(receipt.host, "browser")
    assert.ok(receipt.result.includes(expected), title)
  }
})


test("marketing videos build local cuts, encode playable media, and clear obsolete downloads", async t => {
  const page = await createPage(t, 1400, true)
  await page.goto(new URL("/?pattern=social-video", url).href)
  await page.waitForFunction(() => document.querySelector("#name").value === "Social video")
  await action(page, "play")
  await page.locator(".film-editor input").first().fill("Night radio")
  await page.click("#start-run")
  await page.waitForSelector(".film canvas")
  const save = async selector => {
    const [download] = await Promise.all([page.waitForEvent("download"), page.click(selector)])
    return readFileSync(await download.path())
  }
  const plan = JSON.parse(await save("[data-json]"))
  assert.equal(plan.product, "Night radio")
  assert.equal(plan.shots[2].end, 10)
  assert.match(String(await save("[data-vtt]")), /WEBVTT\n\n00:00:00.000 --> 00:00:02.000/)
  const file = page.locator(".film-shots input").nth(1)
  const image = await page.locator(".film canvas").screenshot()
  await file.setInputFiles({ name: "proof.png", mimeType: "image/png", buffer: image })
  await page.waitForSelector(".film-shots button:visible:text('Clear')")
  await page.click("[data-render]")
  await page.click("[data-render]")
  await page.waitForSelector(".film p:text('canceled')")
  assert.equal(await page.isVisible("[data-movie]"), false)
  await page.click("[data-render]")
  await page.waitForSelector("[data-movie]", { timeout: 25000 })
  await page.waitForFunction(() => document.querySelector(".film video").readyState >= 3)
  assert.deepEqual(await page.locator(".film video").evaluate(v => [v.videoWidth,v.videoHeight]), [720,1280])
  const bytes = await save("[data-movie]")
  assert.ok(bytes.length > 10000)
  const mimeType = await page.locator(".film video").evaluate(async v => (await fetch(v.src)).headers.get("Content-Type"))
  assert.ok(["video/webm", "video/mp4"].includes(mimeType))
  await file.setInputFiles({ name: "clip." + mimeType.split("/")[1], mimeType, buffer: bytes })
  await page.waitForSelector(".film p:text('Media added locally')")
  assert.equal(await page.isVisible("[data-movie]"), false)
  await page.click("[data-render]")
  await page.waitForSelector("[data-movie]", { timeout: 25000 })
  await page.waitForFunction(() => document.querySelector(".film video").readyState >= 3)
  assert.ok((await save("[data-movie]")).length > 10000)
  await page.click(".film-shots button:visible:text('Clear')")
  assert.equal(await page.isVisible("[data-movie]"), false)
  await page.click("#another-run")
  assert.equal(await page.locator(".film").count(), 0)
})

test("the More menu lists every action inside the canvas at each width", async t => {
  const page = await open(t)
  await page.keyboard.press("Escape")
  for (const width of [320, 768, 1024, 1360]) {
    await page.setViewportSize({ width, height: 800 })
    await page.click("#more")
    const boxes = await page.locator("#advanced button").evaluateAll(els => els.map(el => {
      const { left, right, top, bottom } = el.getBoundingClientRect()
      return { left, right, top, inside: el.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2)) }
    }))
    assert.deepEqual((await page.locator("#advanced button").allInnerTexts()).map(text => text.trim()), [
      "Generate with local AI", ...width <= 360 ? ["Point at blocks"] : [], "Setup", "Inbox", "Project evals",
      "Run history", "Download flow.ts", "Switch to code mode"
    ])
    assert.equal(boxes.length, width <= 360 ? 8 : 7)
    for (const [i, box] of boxes.entries()) {
      assert.ok(box.inside && box.left >= 0 && box.right <= width, `item ${i} is reachable at ${width}px`)
      if (i) assert.ok(box.top > boxes[i - 1].top, `item ${i} has its own row at ${width}px`)
    }
    await page.keyboard.press("Escape")
  }
})

test("Delete removes the selected block, and never while typing or for the trigger", async t => {
  const page = await open(t)
  const names = () => page.locator("#world .node b").allInnerTexts()
  const before = await names()
  await page.click('[data-node="4"]')
  await page.keyboard.press("Delete")
  assert.deepEqual(await names(), before.filter(name => name !== "Summarize review"))
  await page.keyboard.press("ControlOrMeta+z")
  assert.deepEqual(await names(), before)
  await page.click('[data-node="1"]')
  await page.locator("#inspector [data-field=name]").press("Backspace")
  assert.equal((await names()).length, before.length)
  await page.click('[data-node="0"]')
  await page.keyboard.press("Delete")
  assert.equal((await names()).length, before.length)
})

test("a cleared flow name becomes Untitled flow", async t => {
  const page = await open(t)
  await page.fill("#name", "  ")
  await page.locator("#name").blur()
  assert.equal(await page.inputValue("#name"), "Untitled flow")
  await page.reload()
  assert.equal(await page.inputValue("#name"), "Untitled flow")
})

test("pattern search lists name matches first and clearing it restores the catalog", async t => {
  const page = await open(t)
  await action(page, "guide")
  const names = () => page.locator("#catalog .card:visible h3").allInnerTexts()
  const before = await names()
  await page.fill("#search", "review")
  assert.match((await names())[0], /review/i)
  await page.fill("#search", "")
  assert.deepEqual(await names(), before)
})

test("drag Repeat around a fan-out, edit its join and append an Eval inside the loop", async t => {
  const page = await open(t)
  await action(page, "new")
  await page.fill("#find", "fan-in")
  await page.click("#palette [data-kind=fanout]")
  await page.fill("#find", "")
  await page.click(".fork-join")
  await page.getByRole("textbox", { name: "Fan in", exact: true }).fill("Combine the evidence.")
  await page.locator("#palette [data-kind=repeat]").dragTo(page.locator('[data-node="1"]'))
  await page.waitForSelector(".loop-shape")
  await action(page, "undo")
  assert.equal(await page.locator(".loop-shape").count(), 0)
  await action(page, "redo")
  await page.click(".loop-return")
  await page.getByLabel("Stop when").fill("The eval passes.")
  await page.locator(".slot").nth(-2).click()
  await page.click("#popup [data-kind=eval]")
  const clearance = await page.locator(".wires .connection").evaluate(path => {
    const review = document.querySelector('[aria-label="Edit Review"]')
    return path.getBBox().x + path.getBBox().width - (review.offsetLeft + review.offsetWidth)
  })
  assert.ok(clearance > 10, "The trigger reference should run outside the review path")
  await page.getByLabel("Passing score").fill("95")
  await page.getByLabel("Rubric").fill("Cite the source.")
  await page.reload()
  const box = selector => page.locator(selector).boundingBox()
  const frame = await box(".loop-shape"), join = await box(".fork-join"), score = await box(".score-track")
  assert.ok(frame.y < join.y && join.y < score.y && score.y < frame.y + frame.height)
  assert.match(await page.locator(".node.rose").textContent(), /95\/100/)
  await action(page, "play")
  await page.fill("#run-input", "Review this brief.")
  await page.click("#start-run")
  await page.locator("#trace .question").getByRole("button", { name: "Yes" }).click()
  await runStatus(page, "Completed")
  const trace = await page.locator("#trace").innerText()
  assert.match(trace, /Simulated result from Analysis[\s\S]*Simulated result from Review[\s\S]*Combine the evidence\./)
  assert.match(trace, /Grade the supplied data[\s\S]*Cite the source\./)
  await page.keyboard.press("Escape")
  await action(page, "preview")
  const markdown = await page.locator("#popup pre").textContent()
  assert.match(markdown, /The eval passes\.[\s\S]+Wait for both paths\. Combine the evidence\.[\s\S]+PASS at 95[\s\S]+Cite the source\./)
})

test("mobile insertion and keyboard wrapping keep the synthesis control reachable", async t => {
  const page = await open(t, 390)
  await action(page, "new")
  await page.click(".empty-step")
  await page.click("#popup [data-kind=gather]")
  await page.locator('[data-action="wrap"]').press("Enter")
  await page.keyboard.press("Escape")
  const join = page.locator(".fork-join")
  assert.match(await join.textContent(), /Synthesize/)
  const box = await join.boundingBox()
  assert.ok(box.x >= 0 && box.x + box.width <= 390)
  await join.press("Enter")
  assert.ok(await page.getByRole("textbox", { name: "Synthesis", exact: true }).evaluate(el => el === document.activeElement))
})
