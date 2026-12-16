import assert from "node:assert/strict"
import { createServer } from "node:http"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { build } from "./build.mjs"

let browser, server, origin

before(async () => {
  const html = await build()
  assert.equal(html, await build())
  assert.doesNotMatch(html, /{{|<script[^>]+src=/)
  server = createServer((req, res) => {
    res.writeHead(req.url === "/" ? 200 : 404, { "Content-Type": "text/html; charset=utf-8" })
    res.end(html)
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  origin = "http://127.0.0.1:" + server.address().port
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
})

after(async () => {
  await browser?.close()
  server?.close()
})

test("a keyboard user can copy the brief, VibeLang example and offline replay", async () => {
  const page = await browser.newPage({ permissions: ["clipboard-read", "clipboard-write"] })
  const requests = []
  page.on("request", request => requests.push(request.url()))
  await page.goto(origin)
  assert.equal(await page.locator('.comparison [aria-live="polite"]').count(), 1)
  assert.equal(await page.locator("button[aria-describedby]").count(), 0)
  assert.equal(await page.locator("h1").innerText(), "Build a coding factory")
  assert.equal(await page.getByRole("link", { name: /VibeLang/ }).getAttribute("href"),
    "https://factory.smithers.sh/smithersai/vibelang/-/factory")
  for (const href of await page.locator('a[href^="#"]').evaluateAll(links => links.map(link => link.hash))) {
    assert.equal(await page.locator(href).count(), 1, href)
  }
  await page.locator("summary").press("Enter")
  assert.ok(await page.locator("#prompt").isVisible())
  await page.keyboard.press("Escape")
  assert.ok(await page.locator("#prompt").isHidden())
  for (const [id, pattern] of [["prompt", /smithers-factory\/SKILL.md/], ["action", /AgentFiles.make/], ["commands", /--build --preview/]]) {
    const expected = await page.locator("#" + id).textContent()
    assert.match(expected, pattern)
    assert.doesNotMatch(expected, /--author/)
    const button = page.locator('button[data-copy-target="' + id + '"]')
    await button.press("Enter")
    await button.getByText("Copied").waitFor()
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expected)
  }
  assert.deepEqual(requests, [origin + "/"])
})

test("manual copy still works when clipboard permission is denied", async () => {
  const page = await browser.newPage({ permissions: [] })
  await page.goto(origin)
  await page.getByRole("button", { name: "Copy starter prompt" }).click()
  await page.getByText("Selected · copy manually").waitFor()
  assert.equal(await page.evaluate(() => getSelection().toString()), await page.locator("#prompt").textContent())
})

test("the recorded run comparison works without scripts and fits small screens", async () => {
  const page = await browser.newPage({ javaScriptEnabled: false, colorScheme: "dark" })
  await page.goto(origin)
  assert.equal(await page.locator("button:visible").count(), 0)
  for (const width of [1320, 1024, 761, 600, 390, 320]) {
    await page.setViewportSize({ width, height: 840 })
    await page.locator("input").first().focus()
    for (const [i, [changed, result]] of [
      [["Inbox", "Integration"], "Passed"],
      [["Contracts", "Reducer", "Inbox", "Composer", "Workflow", "Integration"], "6 failed"],
      [["Reducer", "Integration"], "Passed"]
    ].entries()) {
      if (i) await page.keyboard.press("ArrowRight")
      assert.equal(await page.locator(".plan:visible").count(), 1)
      assert.equal(await page.locator(".trace:visible .stages > div").count(), 7)
      assert.equal(await page.locator(".plan:visible div:last-child span").textContent(), result)
      assert.equal(await page.locator(".plan:visible div:first-child span").textContent(), (7 - changed.length) + " of 7")
      const names = await page.locator(".trace:visible .new").evaluateAll(items => items.map(item => item.lastChild.textContent))
      assert.deepEqual(names, changed)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      assert.ok(await page.locator(".edits span, .decisions, .stages > div, pre, nav").evaluateAll(items =>
        items.every(item => item.scrollWidth <= item.clientWidth + 1)), String(width))
    }
    await page.keyboard.press("ArrowRight")
  }
  await page.locator("summary").press("Enter")
  await page.keyboard.press("Tab")
  assert.ok(await page.getByRole("region", { name: "Starter prompt" }).isVisible())
  assert.ok(await page.locator("#prompt:focus").isVisible())
  await page.keyboard.press("Tab")
  assert.ok(await page.locator(".preview-link:focus").isVisible())
  const preview = await page.locator("#prompt").boundingBox()
  const guide = await page.locator(".preview-link").boundingBox()
  assert.ok(preview.y + preview.height < guide.y)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
})
