// Control blocks, evaluations and semantic zoom in a real browser.
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { after, before, test } from "node:test"
import { host } from "./controls-host.mjs"
import { block, libraryBlock } from "./site/blocks.mjs"
import { controlTypes } from "./site/controls.mjs"
import { readDraft } from "./site/flow.mjs"

let app
before(async () => { app = await host() })
after(() => app?.close())

const flowOf = (steps, trigger = block("manual")) => ({ name: "Controls", trigger, steps })
const suite = (kinds = ["exact", "latency", "cost"]) => {
  const step = libraryBlock("suite")
  const template = step.checks[0]
  step.checks = kinds.map(kind => ({ ...template, kind, name: kind, value: { exact: "SHIP", latency: "60", cost: "8000", judge: "Be right." }[kind] }))
  return step
}
const evaluated = () => flowOf([block("agent", "Draft"), suite(), block("branch", "Ship?", { lists: [[block("output", "Send")], [block("agent", "Fix")]] })])

async function open(t, flow, options) {
  const page = await app.open(flow, options)
  t.after(async () => {
    await page.close()
    assert.deepEqual(page.errors, [])
  })
  return page
}
const draft = page => page.evaluate(() => JSON.parse(localStorage.getItem("smithers.patterns.draft.v1")))
const node = (page, name) => page.locator(`#world .node[aria-label="Edit ${name}"]`)
const level = async (page, value) => {
  await page.locator("#zoom-level").selectOption(value)
  await page.waitForFunction(() => document.querySelector("#canvas").dataset.zoom)
}

test("every control inserts from the library as its own shape with editable settings", async t => {
  const page = await open(t, flowOf([]))
  const outlines = new Set()
  for (const [kind, { label, settings }] of Object.entries(controlTypes)) {
    await page.locator("#find").fill(label)
    await page.locator(`#palette [data-kind="${kind}"]`).click()
    const shape = page.locator(`.node.shape-${kind}`).first()
    outlines.add(await shape.locator(".shape").first().innerHTML())
    for (const key of Object.keys(settings)) assert.equal(await page.locator(`#inspector [data-field="${key}"]`).count(), 1, kind + " " + key)
    await page.locator("[data-action=undo]").click()
  }
  assert.equal(outlines.size, Object.keys(controlTypes).length)
})

test("semantic zoom moves from names to inline controls and keeps the selected block still", async t => {
  const page = await open(t, evaluated())
  const visible = selector => page.locator(selector).first().isVisible()
  await node(page, "Eval suite").click({ position: { x: 60, y: 24 } })
  const before = await node(page, "Eval suite").boundingBox()
  await level(page, "0.5")
  assert.equal(await page.locator("#canvas").getAttribute("data-zoom"), "overview")
  assert.deepEqual([await visible("#world .node .lines b"), await visible("#world .node .lines small"), await visible("#world .pin")], [true, false, false])
  await level(page, "1")
  assert.deepEqual([await visible("#world .node .lines small"), await visible("#world .pin"), await visible(".inline-fields")], [true, true, false])
  await level(page, "1.5")
  assert.ok(await visible(".inline-fields"))
  await level(page, "2")
  assert.equal(await page.locator("#percent").textContent(), "200%")
  const later = await node(page, "Eval suite").boundingBox()
  const middle = (box, scale) => [box.x + box.width / 2, box.y + 41 * scale]
  const start = before.width / 266
  const [x, y] = middle(before, start), [nextX, nextY] = middle(later, 2)
  assert.ok(Math.abs(x - nextX) < 3 && Math.abs(y - nextY) < 3, JSON.stringify([x, y, nextX, nextY]))
})

test("inline settings save once, undo, and refuse an invalid value", async t => {
  const page = await open(t, flowOf([libraryBlock("retry")]))
  await level(page, "1.5")
  const tries = page.locator('[data-inline="limit"]')
  await tries.fill("5")
  await tries.press("Tab")
  await page.waitForFunction(() => JSON.parse(localStorage.getItem("smithers.patterns.draft.v1")).steps[0].limit === "5")
  assert.equal(await page.evaluate(() => document.activeElement.dataset.inline), "delay")
  await tries.fill("99")
  await tries.press("Enter")
  assert.match(await page.locator("#notice").textContent(), /from 2 to 6/)
  assert.equal(await tries.inputValue(), "5")
  await tries.fill("4")
  await tries.press("Escape")
  assert.equal((await draft(page)).steps[0].limit, "5")
  await page.locator("[data-action=undo]").click()
  assert.equal((await draft(page)).steps[0].limit, "3")
})

test("checks reorder by drag and by keyboard, and arrive from the Evals shelf", async t => {
  const page = await open(t, evaluated())
  const names = async () => (await draft(page)).steps[1].checks.map(check => check.name)
  // Drop in the last row's lower half at the canvas's fitted zoom.
  const last = page.locator('.check-row[data-check="2"]')
  const { width, height } = await last.boundingBox()
  await page.locator('.check-row[data-check="0"]').dragTo(last, { targetPosition: { x: width / 2, y: height * 0.75 } })
  assert.deepEqual(await names(), ["latency", "cost", "exact"])
  await node(page, "Eval suite").click({ position: { x: 60, y: 24 } })
  assert.equal(await page.locator("[data-shelf=evaluators]").getAttribute("aria-pressed"), "true")
  await page.locator('[data-check-move="2"][data-by="-1"]').focus()
  await page.keyboard.press("Enter")
  assert.deepEqual(await names(), ["latency", "exact", "cost"])
  assert.equal(await page.evaluate(() => document.activeElement.dataset.checkMove), "1")
  await page.locator('[data-check-kind="schema"]').dragTo(page.locator('.check-row[data-check="0"]'), { targetPosition: { x: 40, y: 3 } })
  assert.deepEqual(await names(), ["Schema", "latency", "exact", "cost"])
  await page.locator('#palette [data-check-kind="custom"]').click()
  assert.equal((await names()).length, 5)
  assert.equal(await page.locator(".check-row.more").textContent(), "+1 more")
  await page.locator('[data-check-remove="4"]').click()
  assert.equal((await names()).length, 4)
  readDraft(JSON.stringify(await draft(page)))
})

test("a pin offers only compatible targets by keyboard and becomes an editable typed condition", async t => {
  const page = await open(t, evaluated())
  await page.locator("[data-pin=score]").focus()
  await page.keyboard.press("Enter")
  assert.deepEqual(await page.locator("#popup [data-target]").allTextContents(), ["Ship?Condition"])
  await page.keyboard.press("Escape")
  assert.equal(await page.locator("#popup").isVisible(), false)
  assert.equal(await page.evaluate(() => document.activeElement.dataset.pin), "score")
  await page.keyboard.press("Enter")
  await page.keyboard.press("Enter")
  assert.match((await draft(page)).steps[2].text, /^{{[\w-]+}} score is at least 80$/)
  assert.match(await node(page, "Ship\\?").locator("small").first().textContent(), /Eval suite score ≥ 80/)
  await page.locator('#inspector [data-condition="value"]').fill("92")
  assert.match((await draft(page)).steps[2].text, /at least 92$/)
  await page.locator('#inspector [data-condition="source"]').selectOption("0:verdict")
  assert.match((await draft(page)).steps[2].text, /verdict is pass$/)
  assert.equal(await page.locator("#inspector [data-field=text]").isVisible(), false)
  await page.locator('#inspector [data-condition="source"]').selectOption("")
  assert.ok(await page.locator("#inspector [data-field=text]").isVisible())
})

test("a dragged pin connects to a decision and refuses other blocks", async t => {
  const page = await open(t, evaluated())
  const pin = page.locator("[data-pin=verdict]")
  await pin.dragTo(node(page, "Send"))
  assert.match(await page.locator("#notice").textContent(), /connects to If \/ else or Repeat/)
  await pin.dragTo(node(page, "Ship\\?"))
  assert.match((await draft(page)).steps[2].text, /verdict is pass$/)
})

test("a pin can add the decision it needs", async t => {
  const page = await open(t, flowOf([block("agent", "Draft"), suite()]))
  await page.locator("[data-pin=verdict]").click()
  await page.locator('#popup [data-insert="repeat"]').click()
  const { steps: [repeat] } = await draft(page)
  assert.equal(repeat.kind, "repeat")
  assert.deepEqual(repeat.lists[0].map(step => step.kind), ["agent", "suite"])
  assert.match(repeat.text, /verdict is pass$/)
  assert.match(await page.locator(".loop-return").textContent(), /Eval suite passes/)
})

test("fixed paths keep their meaning and quiet blocks show no unused text", async t => {
  const page = await open(t, flowOf([libraryBlock("catch"), libraryBlock("quorum")]))
  await node(page, "Try / catch").click()
  assert.deepEqual([await page.locator("#inspector [data-field=text]").count(), await page.locator("#inspector [data-lane]").count(),
    await page.locator("#inspector [data-action=extend]").count()], [0, 0, 0])
  await node(page, "Quorum").click()
  await page.locator("#inspector [data-action=extend]").click()
  assert.equal((await draft(page)).steps[1].lists.length, 4)
})

test("a dry run retries, evaluates and takes a chosen path through the engine", async t => {
  const page = await open(t, evaluated())
  await page.locator("#top [data-action=play]").click()
  await page.locator("#run-input").fill("Release notes")
  await page.locator("#start-run").click()
  const question = page.locator("#trace .question")
  await question.waitFor({ timeout: 30000 })
  assert.match(await page.locator("#trace details", { hasText: "Eval suite" }).first().textContent(), /Skipped in dry run/)
  await question.getByRole("button").first().click()
  await page.waitForFunction(() => /^Completed/.test(document.querySelector("#run-status").textContent))
  assert.equal(await page.evaluate(() => localStorage.getItem("smithers.flows.scores.v1")), null)
})

test("a real run scores the suite, takes the typed path and draws the trend", async t => {
  // A local OpenAI-compatible endpoint. The app calls it as it calls any other.
  const calls = []
  let reply = "SHIP"
  const api = createServer((req, res) => {
    const headers = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*", "Content-Type": "application/json" }
    if (req.method === "OPTIONS") return res.writeHead(204, headers).end()
    let body = ""
    req.on("data", chunk => { body += chunk })
    req.on("end", () => {
      const request = JSON.parse(body)
      calls.push(request)
      res.writeHead(200, headers).end(JSON.stringify({ usage: { total_tokens: 12 }, choices: [{ message: { content: reply } }] }))
    })
  })
  await new Promise(resolve => api.listen(0, "127.0.0.1", resolve))
  t.after(() => { api.closeAllConnections(); api.close() })
  const flow = evaluated()
  flow.steps[0].model = "writer-large"
  flow.steps[0].effort = "high"
  flow.steps[1].key = "check"
  flow.steps[2].text = "{{check}} verdict is pass"
  const page = await open(t, flow)
  const run = async () => {
    await page.locator("#top [data-action=play]").click()
    await page.locator("[data-run-mode=api]").click()
    await page.locator("#api-url").fill("http://127.0.0.1:" + api.address().port + "/v1")
    await page.locator("#api-model").fill("default-model")
    await page.locator("#run-input").fill("Release notes")
    await page.locator("#start-run").click()
    await page.waitForFunction(() => /^Completed/.test(document.querySelector("#run-status").textContent), undefined, { timeout: 30000 })
    const trace = await page.locator("#trace details summary b").allTextContents()
    await page.locator('#playback [aria-label="Close run"]').click()
    return trace
  }
  assert.ok((await run()).includes("Send"))
  assert.deepEqual([calls[0].model, calls[0].reasoning_effort, calls[1].model, calls[1].reasoning_effort], ["writer-large", "high", "default-model", undefined])
  assert.equal(await page.locator(".trend b").textContent(), "100")
  reply = "HOLD"
  assert.ok((await run()).includes("Fix"))
  await page.locator('.trend[aria-label="Last score 67, failed. 2 runs."]').waitFor()
})

test("memory saved by one run is read by a later visit until it is cleared", async t => {
  const page = await open(t, flowOf([block("memory", "Save it", { mode: "write", text: "note" }), block("memory", "Read it", { text: "note" })]))
  const run = async input => {
    await page.locator("#top [data-action=play]").click()
    await page.locator("#run-input").fill(input)
    await page.locator("#start-run").click()
    await page.waitForFunction(() => document.querySelector("#run-status").textContent === "Completed")
    const text = await page.locator("#trace details").last().textContent()
    await page.locator('#playback [aria-label="Close run"]').click()
    return text
  }
  assert.match(await run("First value"), /First value/)
  await page.reload()
  await node(page, "Save it").click()
  await page.locator("#inspector [data-action=delete]").click()
  assert.match(await run("Second value"), /First value/)
  await node(page, "Read it").click()
  await page.locator("[data-memory-clear]").click()
  assert.match(await run("Third value"), /No saved value/)
})

test("check rows never overlap and stay inside their suite at every size", async t => {
  for (const width of [390, 1440]) {
    const page = await open(t, evaluated(), { viewport: { width, height: 844 } })
    await level(page, "1")
    const boxes = await page.locator(".check-row").evaluateAll(rows => rows.map(row => row.getBoundingClientRect().toJSON()))
    const frame = await node(page, "Eval suite").boundingBox()
    boxes.forEach((box, i) => assert.ok(box.top >= (boxes[i - 1]?.bottom ?? frame.y + 60) && box.bottom < frame.y + frame.height, width + " " + i))
  }
})

test("a phone in dark mode keeps blocks, checks and pins usable", async t => {
  const page = await open(t, evaluated(), { viewport: { width: 390, height: 844 }, colorScheme: "dark", hasTouch: true, reducedMotion: "reduce" })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
  await level(page, "1")
  await page.locator("[data-pin=verdict]").tap()
  await page.locator('#popup [data-target="0"]').tap()
  assert.match((await draft(page)).steps[2].text, /verdict is pass$/)
  assert.ok(await page.locator('#inspector [data-condition="source"]').isVisible())
  const small = await page.locator("#inspector :is(button, input, select, textarea):visible").evaluateAll(items =>
    items.filter(el => el.getBoundingClientRect().right > innerWidth + 1).map(el => el.outerHTML.slice(0, 80)))
  assert.deepEqual(small, [])
})
