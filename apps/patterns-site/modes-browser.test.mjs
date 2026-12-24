// Debug, Compare and Cache in the real studio, on the real browser engine. The
// model is an OpenAI-compatible HTTP endpoint on this machine.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { build } from "esbuild"
import { chromium } from "playwright"
import vibelang from "vibelang-unplugin/esbuild"
import { engineRuns, toJsonl } from "./evidence-engine.mjs"
import { block } from "./site/flow.mjs"
import { callTool, startStudioWithMcp } from "./tour/studio-host.mjs"

const fixture = name => fileURLToPath(new URL(`./evidence-fixtures/${name}.json`, import.meta.url))
let host, browser, folder, model, modelUrl, calls = [], grade = 91

before(async () => {
  folder = mkdtempSync(join(tmpdir(), "flows-modes-"))
  const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL("./runtime.mjs", import.meta.url))], write: false, bundle: true,
    platform: "browser", format: "esm", logLevel: "silent", plugins: [vibelang()] })
  writeFileSync(join(folder, "runtime.mjs"), outputFiles[0].contents)
  model = createServer(async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*")
    res.setHeader("Access-Control-Allow-Headers", "*")
    if (req.method === "OPTIONS") return res.end()
    let body = ""
    for await (const chunk of req) body += chunk
    const task = JSON.parse(body).messages[1].content.split("Task:")[1]
    calls.push(task.trim())
    const content = /Grade/.test(task) ? grade + "\nClear evidence" : "Result of " + task.trim()
    res.setHeader("Content-Type", "application/json")
    res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, cost: 0.001 } }))
  })
  await new Promise(done => model.listen(0, "127.0.0.1", done))
  modelUrl = `http://127.0.0.1:${model.address().port}/v1`
  host = await startStudioWithMcp(join(folder, "runtime.mjs"))
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await host?.close()
  model?.close()
  if (folder) rmSync(folder, { recursive: true, force: true })
})

const step = (kind, name, extra = {}) => Object.assign(block(kind), { name, text: name + " it", ...extra })
const flow = () => ({ name: "Three steps", trigger: block("manual"), steps: [step("agent", "Plan", { key: "plan", role: "planner" }),
  step("eval", "Grade", { threshold: "80", key: "grade" }), step("output", "Final", { key: "final" })] })

async function open(t, options = {}) {
  const { draft = flow(), ...context } = options
  const page = await browser.newPage({ viewport: { width: 1420, height: 1000 }, ...context })
  const errors = []
  page.setDefaultTimeout(8000)
  page.on("pageerror", error => errors.push(error.stack))
  page.on("console", message => { if (message.type() === "error") errors.push(message.text()) })
  await page.addInitScript(raw => {
    localStorage.setItem("smithers.flows.welcome.v1", "seen")
    if (localStorage.getItem("smithers.patterns.draft.v1")) return
    localStorage.setItem("smithers.patterns.draft.v1", raw)
    // Saving any edit writes this identity beside the draft.
    localStorage.setItem("smithers.patterns.variants.v1", JSON.stringify({ items: [],
      active: { origin: "Three steps", family: "three-steps", currentId: null, builtIn: false } }))
  }, JSON.stringify(draft))
  calls = []
  grade = 91
  await page.goto(host.url)
  await page.waitForSelector("#world .node")
  t.after(async () => { await page.close(); assert.deepEqual(errors, []) })
  return page
}
const mode = (page, name) => page.locator(`[data-workspace=${name}]`).click()
async function start(page, input = "hello") {
  await page.locator("#run-input").fill(input)
  await page.locator("[data-run-mode=api]").click()
  await page.locator("#api-url").fill(modelUrl)
  await page.locator("#api-model").fill("local")
  await page.locator("#start-run").click()
}
const finished = page => page.locator("#playback .foot").waitFor()
const close = page => page.locator('[aria-label="Close run"]').click()
const fact = (page, name, scope = "#mode-panel") => page.locator(`${scope} .fact`, { has: page.locator(`span:text-is("${name}")`) }).first().locator("b").innerText()

test("Debug pauses before a step, steps, resumes and reports what the provider reported", async t => {
  const page = await open(t)
  await mode(page, "debug")
  assert.equal(await page.locator("#library").isVisible(), false)
  await page.getByLabel("Pause before Grade").click()
  await page.locator("[data-start]").click()
  await start(page)
  await page.locator("#timeline strong", { hasText: "Paused before Grade" }).waitFor()
  assert.equal(calls.length, 1)
  assert.match(await page.locator(".node[data-status=paused]").innerText(), /^Grade/)
  await page.locator("[data-step]").click()
  await page.locator("#timeline strong", { hasText: "Paused before Final" }).waitFor()
  assert.equal(calls.length, 2)
  await page.locator("[data-play]").click()
  await finished(page)
  await close(page)
  assert.equal(calls.length, 3)
  assert.equal(await fact(page, "Tokens"), "90")
  assert.equal(await fact(page, "Cost"), "$0.00300")
})

test("a finished run scrubs by keyboard and calls nothing", async t => {
  const page = await open(t)
  await mode(page, "debug")
  await page.locator("[data-start]").click()
  await start(page)
  await finished(page)
  await close(page)
  const slider = page.getByLabel("Scrub events")
  await slider.focus()
  await page.keyboard.press("Home")
  // The canvas draws on the next frame.
  await page.locator(".timeline-place", { hasText: /^0 \/ / }).waitFor()
  assert.equal(await page.locator(".node[data-status]").count(), 0)
  assert.equal(await slider.getAttribute("aria-valuetext"), "Start")
  await page.keyboard.press("ArrowRight")
  await page.locator(".node[data-current]").waitFor()
  await page.keyboard.press("End")
  await page.locator(".timeline-place", { hasText: /^(\d+) \/ \1$/ }).waitFor()
  assert.equal(await page.locator(".node[data-status=done]").count(), 4)
  assert.equal(calls.length, 3)
  await page.locator(".node", { hasText: "Grade" }).first().click()
  assert.match(await page.locator('#mode-panel [aria-label="Output"]').innerText(), /PASS · 91\/100/)
  // The run survives a reload with its timeline and without its text.
  await page.reload()
  await page.waitForSelector("#world .node")
  await mode(page, "debug")
  await page.locator(".node", { hasText: "Grade" }).first().click()
  await page.getByText("Output not kept").waitFor()
  assert.equal(await page.locator(".events button").count() > 3, true)
})

test("rerun from here previews and reuses earlier results", async t => {
  const page = await open(t)
  await mode(page, "debug")
  await page.locator("[data-start]").click()
  await start(page)
  await finished(page)
  await close(page)
  await page.locator(".node", { hasText: "Final" }).first().click()
  await page.getByRole("button", { name: "Rerun from here" }).click()
  assert.equal(await fact(page, "Reuses", "#playback"), "2 steps")
  assert.equal(await fact(page, "Last time", "#playback"), "30 tokens · $0.00100")
  assert.equal(await page.locator("#run-input").inputValue(), "hello")
  await page.locator("#start-run").click()
  await finished(page)
  await close(page)
  assert.deepEqual(calls.map(text => text.split(" ")[0]), ["Plan", "Grade", "Final", "Final"])
  await page.locator(".node", { hasText: "Plan" }).first().click()
  assert.match(await fact(page, "Reused from"), /^#/)
})

test("a pinned output answers the same step until its input changes", async t => {
  const page = await open(t)
  await mode(page, "debug")
  await page.locator("[data-start]").click()
  await start(page)
  await finished(page)
  await close(page)
  await page.locator(".node", { hasText: "Plan" }).first().click()
  await page.getByRole("button", { name: "Pin output", exact: true }).click()
  await page.locator(".pinned").waitFor()
  for (const [input, expected] of [["hello", 5], ["other", 8]]) {
    await page.locator("[data-start]").click()
    await start(page, input)
    await finished(page)
    await close(page)
    assert.equal(calls.length, expected)
  }
  await page.locator(".node", { hasText: "Plan" }).first().click()
  assert.equal(await fact(page, "Pin"), "Not used · input or step changed")
})

test("Compare finds a regression, and only the reviewed click promotes", async t => {
  const page = await open(t)
  const play = async () => { await page.locator('[data-action="play"]').click(); await start(page); await finished(page); await close(page) }
  await play()
  await page.locator(".node", { hasText: "Plan" }).first().click()
  await page.locator("#inspector [data-field=text]").fill("Plan it briefly")
  grade = 60
  await play()
  await mode(page, "compare")
  await page.locator(".matched", { hasText: "1 of 1 matched · 1 regression" }).waitFor()
  assert.deepEqual(await page.locator(".mode-card tbody").first().locator("tr").first().locator("td").allInnerTexts(), ["91", "60 −31"])
  assert.match(await page.locator("#mode-panel").innerText(), /1 changed step[\s\S]*Plan it[\s\S]*Plan it briefly/)
  await page.getByRole("button", { name: "Promote candidate" }).click()
  const confirm = page.locator("[data-confirm]")
  assert.equal(await confirm.isDisabled(), true)
  // A scripted click is not a person's decision.
  await page.evaluate(() => { const button = document.querySelector("[data-confirm]"); button.disabled = false; button.click(); button.disabled = true })
  assert.equal(await page.evaluate(() => localStorage.getItem("smithers.patterns.baseline.v1")), null)
  await page.locator("#promote input").check()
  await confirm.click()
  await page.locator(".mode-foot", { hasText: "Undo" }).waitFor()
  const stored = () => page.evaluate(() => Object.values(JSON.parse(localStorage.getItem("smithers.patterns.baseline.v1")))[0].length)
  assert.equal(await stored(), 2)
  await page.locator('[data-do="undo"]').click()
  assert.equal(await stored(), 1)
  await page.locator(".cases td button").first().click()
  assert.equal(await page.locator("body").getAttribute("data-workspace"), "debug")
})

test("Cache draws a recorded repository build and explains what changed", async t => {
  const page = await open(t)
  await mode(page, "cache")
  await page.getByText("smthrs graph").waitFor()
  await page.locator("#evidence-import").setInputFiles(["cold", "warm", "edited", "graph"].map(fixture))
  await page.locator(".counts", { hasText: "1 Cache read" }).waitFor()
  assert.equal(await page.locator(".cache-node.ran").count(), 2)
  assert.equal(await page.locator(".cache-graph path").count(), 1)
  const picked = name => page.locator(`[data-pick="${name}"] option:checked`).innerText()
  assert.match(await picked("run"), /edited\.json$/)
  assert.match(await picked("before"), /warm\.json$/)
  await page.locator(".cache-node", { hasText: "//:integration" }).click()
  assert.equal(await fact(page, "Changed dependency"), "//:api")
  assert.match(await fact(page, "Key"), /^0b9aa5cd4faa$/)
  // Its reason was never recorded, so none is given.
  await page.getByText("No reason recorded").waitFor()
  await page.locator('[data-pick="run"]').selectOption({ index: 1 })
  assert.equal(await page.locator(".cache-node.read").count(), 3)
  await page.locator(".cache-node", { hasText: "//:api" }).focus()
  await page.keyboard.press("ArrowRight")
  assert.match(await page.evaluate(() => document.activeElement.textContent), /integration/)
  await page.locator(".cache-node", { hasText: "//:api" }).click()
  assert.equal(await fact(page, "Measured"), "Ran in 311 ms · read in 20 ms")
  assert.equal(await page.evaluate(() => JSON.stringify(localStorage).includes("//:api")), false)
})

test("Cache traces a durable step to the run that produced it", async t => {
  const runs = await engineRuns([["cold", "a"], ["warm", "a"]])
  const page = await open(t)
  await mode(page, "cache")
  await page.getByRole("button", { name: "Paste" }).click()
  await page.locator(".paste textarea").fill("{oops")
  await page.getByRole("button", { name: "Read", exact: true }).click()
  await page.getByRole("alert").filter({ hasText: "not Smithers" }).waitFor()
  await page.locator(".paste textarea").fill(runs.map(toJsonl).join(""))
  await page.getByRole("button", { name: "Read", exact: true }).click()
  await page.locator(".counts", { hasText: "3 Cache read" }).waitFor()
  await page.locator(".cache-node", { hasText: "incremental/package" }).click()
  assert.match(await fact(page, "Produced by"), /^run cold · event \d+$/)
  await page.getByRole("button", { name: "Open producer" }).click()
  await page.locator(".counts", { hasText: "3 Recomputed" }).waitFor()
})

test("a phone gets sheets, 44 px targets and no sideways page scroll", async t => {
  const page = await open(t, { viewport: { width: 390, height: 844 }, colorScheme: "dark", reducedMotion: "reduce", hasTouch: true })
  await mode(page, "debug")
  await page.locator("[data-start]").tap()
  await start(page)
  await finished(page)
  await close(page)
  await page.locator(".node", { hasText: "Grade" }).first().tap()
  await page.locator("#mode-panel.open").waitFor()
  assert.equal(await page.evaluate(() => document.activeElement.hasAttribute("data-close-panel")), true)
  assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector("#mode-panel")).animationName), "none")
  await page.keyboard.press("Escape")
  assert.equal(await page.locator("#mode-panel").isVisible(), false)
  assert.equal(await page.locator("body").getAttribute("data-workspace"), "debug")
  await mode(page, "cache")
  await page.locator("#evidence-import").setInputFiles(["edited", "graph"].map(fixture))
  await page.locator(".cache-node").first().waitFor()
  for (const selector of ["#modes button", ".mode-head .btn"]) {
    for (const box of await page.locator(selector).evaluateAll(items => items.map(item => item.getBoundingClientRect().height))) assert.ok(box >= 38, selector + " " + box)
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
})

test("a landscape phone shows the whole finished run above its timeline", async t => {
  const page = await open(t, { viewport: { width: 667, height: 375 } })
  await mode(page, "debug")
  await page.locator("[data-start]").click()
  await start(page)
  await finished(page)
  await close(page)
  await page.locator(".timeline-place", { hasText: /^(\d+) \/ \1$/ }).waitFor()
  const { nodes, top, bottom } = await page.evaluate(() => ({ nodes: [...document.querySelectorAll("#world .node")].map(el => el.getBoundingClientRect()).map(box => [box.top, box.bottom]),
    top: document.querySelector("#canvas").getBoundingClientRect().top, bottom: document.querySelector("#timeline").getBoundingClientRect().top }))
  assert.equal(nodes.length, 4)
  for (const [start, end] of nodes) assert.ok(start >= top && end <= bottom, `${start}–${end} is outside ${top}–${bottom}`)
})

test("an agent debugs its own run, and cannot read a person's or promote", async t => {
  const page = await open(t)
  const token = await pair(page)
  const tool = args => callTool(host.url, "inspect_workflow", args, { token })
  const set = await tool({ action: "breakpoint", nodeIndex: 2 })
  assert.equal(set.isError, false, JSON.stringify(set.payload))
  await callTool(host.url, "ui_control", { action: "run_workflow", input: "from the agent" }, { token })
  const held = await tool({ action: "state" })
  assert.deepEqual(held.payload.workspace.debug.run.paused, ["Grade"])
  await tool({ action: "clear_breakpoints" })
  await tool({ action: "resume" })
  await finished(page)
  const done = await tool({ action: "state" })
  assert.equal(done.payload.workspace.debug.run.status, "completed")
  assert.equal(JSON.stringify(done.payload).includes("from the agent"), false)
  const rerun = await tool({ action: "rerun", nodeIndex: 3 })
  assert.equal(rerun.isError, false, JSON.stringify(rerun.payload))
  await finished(page)
  await close(page)

  await page.locator("[data-start]").click()
  await page.locator("#run-input").fill("private")
  await page.locator("#start-run").click()
  await finished(page)
  await close(page)
  const secret = await tool({ action: "state" })
  assert.deepEqual(secret.payload.workspace.debug.run, { private: true })
  assert.equal((await tool({ action: "rerun", nodeIndex: 3 })).isError, true)
  assert.equal((await tool({ action: "review_promotion" })).isError, true)
})

async function pair(page) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"])
  await page.locator('[data-action="connect"]').click()
  await page.locator("[data-action=pair-claude]").click()
  await page.locator("#popup.connect .mcp-status.live").waitFor()
  const text = await page.evaluate(() => navigator.clipboard.readText())
  await page.locator("#popup [data-action=close]").first().click()
  return /pms_[a-f0-9]{24}\.[A-Za-z0-9_-]+|pm[sb]_[a-f0-9]{24}\.[A-Za-z0-9_-]+/.exec(text)[0]
}
