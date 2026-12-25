import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, before, test } from "node:test"
import { pathToFileURL } from "node:url"
import { page as build } from "../build.mjs"
import { graph } from "./graphs.mjs"

const { chromium } = createRequire(process.env.PLAYWRIGHT_FROM ? resolve(process.env.PLAYWRIGHT_FROM, "package.json") : import.meta.url)("playwright")
const folder = mkdtempSync(join(process.env.TMP_DIR ?? tmpdir(), "page-")), file = name => new URL("fixtures/" + name, import.meta.url)
let browser
before(async () => { browser = await chromium.launch() })
after(() => browser?.close())

async function open(run, options = {}) {
  const path = join(folder, `${Math.random().toString(36).slice(2)}.html`)
  writeFileSync(path, build(run))
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, ...options }), problems = [], requests = []
  page.on("pageerror", error => problems.push(error.message))
  page.on("console", message => { if (message.type() === "error") problems.push(message.text()) })
  page.on("request", request => { if (!request.url().startsWith("file:")) requests.push(request.url()) })
  await page.goto(pathToFileURL(path).href)
  return { page, problems, requests }
}
const priced = page => page.waitForFunction(() => document.getElementById("time").textContent !== "…")

test("someone who only uses a keyboard can find a step, read the answer and follow a link", async () => {
  const { page, problems, requests } = await open(graph(200, 4))
  const steps = page.getByRole("listbox", { name: "Steps" })
  await page.getByRole("searchbox", { name: "Find a step" }).focus()
  await page.keyboard.type("-150")
  assert.equal(await page.getByRole("option").count(), 1)
  await page.keyboard.press("Tab")
  assert.ok(await steps.evaluate(item => item === document.activeElement))
  await page.keyboard.press("ArrowDown")
  await priced(page)
  assert.equal(await page.getByRole("option", { selected: true }).count(), 1)
  assert.match(await page.locator("#which").innerText(), /-150$/)
  // A screen reader hears one sentence that holds the whole answer.
  assert.match(await page.getByRole("status").innerText(), /-150\. \d+ steps? runs? again, \d+ might, \d+ reused\. Time .+\. Cost (At least )?\$.+\.$/)
  const at = await steps.getAttribute("aria-activedescendant")
  assert.equal(await page.locator("#" + at).count(), 1)
  await page.getByRole("searchbox").fill("")
  await steps.focus()
  await page.keyboard.press("ArrowLeft")
  assert.notEqual(await steps.getAttribute("aria-activedescendant"), at)
  assert.equal(await page.locator("#" + await steps.getAttribute("aria-activedescendant")).count(), 1)
  await page.keyboard.press("Escape")
  assert.ok(await page.locator("#hint").isVisible())
  assert.deepEqual([problems, requests], [[], []])
})

test("the list, the picture and the numbers give one answer", async () => {
  const run = graph(60, 9), { page } = await open(run)
  await page.evaluate(() => window.forecast.pick(20))
  await priced(page)
  const seen = await page.evaluate(() => ({ run: window.forecast.says.run, maybe: window.forecast.says.maybe, reuse: window.forecast.says.reuse,
    shown: ["n-run", "n-maybe", "n-reuse"].map(id => Number(document.getElementById(id).textContent)) }))
  assert.deepEqual(seen.shown, [seen.run, seen.maybe, seen.reuse])
  // Clicking the card in the picture is the same as picking its row.
  const spot = await page.evaluate(() => { const { view } = window.forecast, map = window.forecast.map(), box = document.getElementById("map").getBoundingClientRect(); window.forecast.fit(); return [box.left + (map.x[30] + 100) * view.scale + view.x, box.top + (map.y[30] + 28) * view.scale + view.y] })
  await page.mouse.click(...spot)
  assert.equal(await page.locator("#which").innerText(), run.steps[30].name)
  assert.match(await page.getByRole("option", { selected: true }).innerText(), new RegExp(run.steps[30].name))
})

test("retry and edit are separate questions", async () => {
  const { page } = await open(graph(60, 9))
  await page.evaluate(() => window.forecast.pick(40))
  const edited = await page.locator("#n-run").innerText()
  await page.getByRole("button", { name: "Retry from a step" }).click()
  assert.notEqual(await page.locator("#n-run").innerText(), edited)
  assert.equal(await page.getByRole("button", { name: "Retry from a step" }).getAttribute("aria-pressed"), "true")
  await page.evaluate(() => window.forecast.pick(window.forecast.run.steps.findIndex(step => step.outcome === "skipped")))
  assert.match(await page.locator("#because").innerText(), /nothing to retry from/)
})

test("a real record opens from disk, and a bad one says what is wrong and keeps the last", async () => {
  const { page, problems } = await open(graph(14, 1))
  await page.locator("#file").setInputFiles([file("sample.jsonl").pathname, file("sample-plan.json").pathname])
  await page.getByRole("heading", { name: "sample", exact: true }).waitFor()
  await page.getByRole("option", { name: /sample\/check/ }).click()
  await priced(page)
  assert.deepEqual(await page.locator("#counts b").allInnerTexts(), ["3", "0", "2"])
  assert.equal(await page.locator("#cost").innerText(), "Unknown")
  assert.equal(await page.locator("#effects").innerText(), "sample/post")
  await page.locator("#file").setInputFiles({ name: "x.jsonl", mimeType: "text/plain", buffer: Buffer.from("{\"a\":1}\nnope") })
  assert.equal(await page.getByRole("alert").innerText(), "Line 2 is not JSON.")
  assert.ok(await page.getByRole("heading", { name: "sample", exact: true }).isVisible())
  assert.deepEqual(problems, [])
})

test("a page with no run asks for one and survives being used", async () => {
  const { page, problems } = await open()
  assert.equal(await page.locator("#hint").innerText(), "Open a run’s log.")
  for (const name of ["Fit", "Zoom in", "Zoom out", "Retry from a step"]) await page.getByRole("button", { name, exact: true }).click()
  await page.mouse.click(800, 300)
  await page.getByRole("searchbox").fill("x")
  await page.getByRole("listbox").focus()
  for (const key of ["ArrowDown", "End", "Escape"]) await page.keyboard.press(key)
  await page.locator("#file").setInputFiles(file("stopped.jsonl").pathname)
  await page.getByRole("option", { name: /sample\/check/ }).click()
  assert.match(await page.getByRole("option", { selected: true }).innerText(), /Runs again/)
  assert.deepEqual(problems, [])
})

test("a step name is text, never markup", async () => {
  const run = graph(5, 2), name = "</script><img src=x onerror=\"window.injected=1\">"
  run.steps[2].name = run.title = name
  const { page, problems } = await open(run)
  await page.evaluate(() => window.forecast.pick(2))
  assert.equal(await page.locator("#which").innerText(), name)
  assert.equal(await page.evaluate(() => window.injected), undefined)
  assert.deepEqual(problems, [])
})

test("ten thousand steps keep one tab stop for the list and a short page", async () => {
  const { page, problems } = await open(graph(10_000, 7))
  await page.getByRole("listbox").focus()
  await page.keyboard.press("End")
  await priced(page)
  assert.equal(await page.getByRole("option", { selected: true }).getAttribute("aria-posinset"), "10000")
  assert.ok(await page.evaluate(() => document.querySelectorAll("*").length) < 200)
  assert.equal(await page.locator("#steps[tabindex='0'], #steps [tabindex]").count(), 1)
  assert.deepEqual(problems, [])
})

const light = ([r, g, b]) => { const f = v => (v /= 255) <= .03928 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; return .2126 * f(r) + .7152 * f(g) + .0722 * f(b) }
for (const colorScheme of ["light", "dark"]) test(`text is readable on a ${colorScheme} page and on a phone`, async () => {
  const { page } = await open(graph(40, 5), { colorScheme, viewport: { width: 390, height: 844 } })
  await page.evaluate(() => window.forecast.pick(12))
  await priced(page)
  const pairs = await page.evaluate(() => {
    const parse = value => value.match(/[\d.]+/g).map(Number)
    const back = item => { for (; item; item = item.parentElement) { const color = parse(getComputedStyle(item).backgroundColor); if (color.length < 4 || color[3] > 0) return color } return [255, 255, 255] }
    return [...document.querySelectorAll("aside *, .zoom *")].filter(item => item.checkVisibility() && [...item.childNodes].some(node => node.nodeType === 3 && node.data.trim()))
      .map(item => ({ text: item.textContent.trim().slice(0, 30), ink: parse(getComputedStyle(item).color), ground: back(item) }))
  })
  assert.ok(pairs.length > 10)
  for (const { text, ink, ground } of pairs) { const [a, b] = [light(ink), light(ground)].sort((x, y) => y - x); assert.ok((a + .05) / (b + .05) >= 4.5, `${text} ${((a + .05) / (b + .05)).toFixed(2)}`) }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390)
  const small = await page.evaluate(() => [...document.querySelectorAll("button")].filter(item => item.getBoundingClientRect().height < 32).length)
  assert.equal(small, 0)
})
