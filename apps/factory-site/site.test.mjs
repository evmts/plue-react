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
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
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
  page.on("request", (request) => requests.push(request.url()))
  await page.goto(origin)
  assert.equal(await page.locator('.comparison [aria-live="polite"]').count(), 1)
  assert.equal(await page.locator("button[aria-describedby]").count(), 0)
  assert.equal(
    await page.getByRole("heading", { level: 1 }).textContent(),
    "Edit the prompt that wrote the code."
  )
  assert.equal(await page.locator(".preview-link").getAttribute("href"), "#docs")
  assert.match(await page.locator("#why").textContent(), /Both versions passed all 30 protocol cases/)
  assert.match(await page.locator("#try").textContent(), /without a model call/)
  assert.equal(
    await page.getByRole("link", { name: /VibeLang factory/ }).getAttribute("href"),
    "https://factory.smithers.sh/smithersai/vibelang/-/factory"
  )
  for (const href of await page
    .locator('a[href^="#"]')
    .evaluateAll((links) => links.map((link) => link.hash))) {
    assert.equal(await page.locator(href).count(), 1, href)
  }
  await page.locator("#start summary").press("Enter")
  assert.ok(await page.locator("#prompt").isVisible())
  await page.keyboard.press("Escape")
  assert.ok(await page.locator("#prompt").isHidden())
  for (const [id, pattern] of [
    ["prompt", /smithers-factory\/SKILL.md/],
    ["action", /AgentFiles.make/],
    ["commands", /--build --preview/]
  ]) {
    const expected = await page.locator("#" + id).textContent()
    assert.match(expected, pattern)
    assert.doesNotMatch(expected, /--author/)
    const button = page.locator('.snippet button[data-copy-target="' + id + '"]')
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
  assert.equal(
    await page.evaluate(() => getSelection().toString()),
    await page.locator("#prompt").textContent()
  )
})

test("the scripted starter prompt wraps with a mouse or keyboard on small screens", async () => {
  const page = await browser.newPage()
  await page.goto(origin)
  const summary = page.locator("#start summary.hint")
  await summary.waitFor()
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 840 })
    for (const key of ["Enter", "Escape"]) {
      await summary.press(key)
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    }
  }
  await page.close()
})

test("the recorded run comparison works without scripts and fits small screens", async () => {
  const page = await browser.newPage({ javaScriptEnabled: false, colorScheme: "dark" })
  await page.goto(origin)
  assert.equal(await page.locator("button:visible").count(), 0)
  for (const width of [1320, 1024, 900, 781, 761, 600, 390, 320]) {
    await page.setViewportSize({ width, height: 840 })
    await page.locator("input").first().focus()
    for (const [i, [changed, result]] of [
      [["inbox.swift", "integration.swift"], "Desktop checks passed"],
      [
        ["contracts.rs", "reducer.rs", "inbox.rs", "composer.rs", "workflow.rs", "integration.rs"],
        "6 of 30 protocol tests failed"
      ],
      [["reducer.rs", "integration.rs"], "30 of 30 protocol tests passed"],
      [[], "0 model calls"]
    ].entries()) {
      if (i) await page.keyboard.press("ArrowRight")
      const report = page.locator(".report:visible")
      assert.equal(await report.count(), 1)
      const graph = await page.locator(".step-graph").boundingBox()
      const controls = await page.locator(".controls").boundingBox()
      assert.ok(
        controls.x + controls.width <= graph.x || graph.y + graph.height <= controls.y ||
          controls.y + controls.height <= graph.y,
        "The saved run controls and workflow must not overlap at " + width
      )
      assert.equal(await report.locator(".score span").textContent(), result)
      assert.equal(await report.locator(".score b").textContent(), 7 - changed.length + " cached")
      assert.equal(await report.locator(".sr span").count(), 7)
      const names = await report.locator(".sr span").evaluateAll((items) =>
        items
          .map((item) => item.textContent)
          .filter((name) => name.includes("generated"))
          .map((name) => name.split(" ")[0])
      )
      assert.deepEqual(names, changed)
      const cards = await page.locator(".plates .label").evaluateAll((items) =>
        items.map((item, i) => {
          const sheet = document.querySelector(".sheet.layer" + i)
          const style = getComputedStyle(sheet)
          const highlighted = style.getPropertyValue("--stock") === style.getPropertyValue("--signal")
          const label = item.querySelector("text")
          return {
            highlighted,
            file: [...label.childNodes]
              .filter((part) => !part.tagName || getComputedStyle(part).display !== "none")
              .map((part) => part.textContent)
              .join("")
          }
        })
      )
      assert.equal(cards.length, 7)
      assert.deepEqual(
        cards.filter((card) => card.highlighted).map((card) => card.file),
        changed
      )
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      assert.ok(
        await page
          .locator("h1, .opening, .choices, .score, pre, nav")
          .evaluateAll((items) => items.every((item) => item.scrollWidth <= item.clientWidth + 1)),
        String(width)
      )
    }
    await page.keyboard.press("ArrowRight")
  }
  await page.locator("#start summary").press("Enter")
  await page.keyboard.press("Tab")
  assert.ok(await page.getByRole("region", { name: "Starter prompt" }).isVisible())
  assert.ok(await page.locator("#prompt:focus").isVisible())
  await page.keyboard.press("Tab")
  assert.ok(await page.locator(".after-prompt:focus").isVisible())
  const preview = await page.locator("#prompt").boundingBox()
  const guide = await page.locator(".after-prompt").boundingBox()
  assert.ok(preview.y + preview.height < guide.y)
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
})

test("the complete Factory guide opens directly and returns to the example without scripts", async () => {
  const page = await browser.newPage({ javaScriptEnabled: false })
  await page.goto(origin + "/#docs")
  const article = page.locator("#docs")
  assert.ok(await article.isVisible())
  assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "Smithers Factory")
  assert.ok(await page.locator(".visual").isHidden())
  for (const name of ["Skip to content", "Back to top ↑"]) {
    const link = page.getByRole("link", { name, exact: true })
    await link.press("Enter")
    assert.ok(await article.isVisible())
    assert.equal(page.url(), origin + "/#docs")
  }
  assert.equal(await article.locator("svg").count(), 1)
  assert.equal(await article.locator("table").count(), 3)
  assert.match(await article.textContent(), /Expect reuse on all seven steps/)
  assert.equal(await article.locator('a[href^="/docs/"]').count(), 0)
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 800 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
  }
  await page.getByRole("link", { name: "Back to the example" }).click()
  assert.ok(await page.locator(".visual").isVisible())
  await page.locator(".preview-link").press("Enter")
  assert.ok(await article.isVisible())
})

test("a saved comparison and each guide chapter open directly", async () => {
  const page = await browser.newPage()
  await page.goto(origin)
  await page.locator("label:has(#run-language)").click()
  assert.equal(page.url(), origin + "/#run-language")
  await page.reload()
  assert.ok(await page.locator(".report.language").isVisible())
  await page.getByRole("link", { name: /See the test results/ }).click()
  assert.ok(await page.locator("#docs-fix:target").isVisible())
  const chapters = await page.locator(".manual nav a").evaluateAll((links) => links.map((a) => a.hash))
  assert.equal(chapters.length, 6)
  for (const hash of chapters) {
    await page.goto(origin + "/" + hash)
    assert.ok(await page.locator(hash + ":target").isVisible())
    assert.ok(await page.locator(".visual").isHidden())
  }
  await page.setViewportSize({ width: 320, height: 700 })
  await page.locator(".contents summary").press("Enter")
  await page.locator('.contents a[href="#docs-replay"]').click()
  assert.ok(await page.locator("#docs-replay:target").isVisible())
  await page.getByRole("link", { name: "Back to the example" }).click()
  assert.ok(await page.locator(".visual").isVisible())
  await page.goto(origin + "/#run-replay")
  assert.ok(await page.locator(".report.replay").isVisible())
})

test("every saved run opens and can be changed without a script", async () => {
  const page = await browser.newPage({ javaScriptEnabled: false })
  for (const id of ["language", "replay", "fix", "mentions"]) {
    await page.goto(origin + "/#run-" + id)
    await page.reload()
    assert.equal(await page.locator(".report:visible").count(), 1)
    assert.ok(await page.locator(".report." + id).isVisible())
    assert.equal(await page.locator(".choices:visible").count(), 1)
    await page.locator('.permalinks a[href="#run-fix"]').press("Enter")
    assert.ok(await page.locator(".report.fix").isVisible())
  }
})

test("the saved graph exposes actual inputs and language-specific outputs and copies the skill", async () => {
  const page = await browser.newPage({ permissions: ["clipboard-read", "clipboard-write"] })
  await page.goto(origin)
  await page.getByRole("button", { name: "Copy skill prompt" }).click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await page.locator("#prompt").textContent())
  assert.equal(await page.locator(".parallel .step").count(), 4)
  for (const [id, generated] of [["mentions", 2], ["language", 6], ["fix", 2], ["replay", 0]]) {
    await page.locator("label:has(#run-" + id + ")").click()
    assert.equal(await page.locator(".step .generated:visible").count(), generated)
    assert.equal(await page.locator(".step .cached:visible").count(), 7 - generated)
    const extension = id === "language" || id === "fix" ? "rs" : "swift"
    for (const [i, name] of ["architecture", "contracts", "reducer", "inbox", "composer", "workflow", "integration"].entries()) {
      const step = page.locator(".step").nth(i)
      await step.locator("summary").press("Enter")
      const text = await step.locator(".step-info").innerText()
      assert.ok(text.includes(i ? "src/" + name + "." + extension : "spec/architecture.md"), text)
      const inputs = ["the product brief", "architecture"][i] ?? (i === 6
        ? "architecture, contracts, reducer, inbox, composer, workflow" : "architecture, contracts")
      assert.ok(text.includes("Reads " + inputs), text)
    }
  }
  await page.setViewportSize({ width: 320, height: 740 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 320)
  await page.close()
})

test("the opening skill button reveals and selects the prompt on clipboard denial", async () => {
  const page = await browser.newPage({ permissions: [], viewport: { width: 360, height: 740 } })
  await page.goto(origin)
  const button = page.getByRole("button", { name: "Copy skill prompt" })
  await button.focus()
  await button.press("Enter")
  await page.locator("#prompt:focus").waitFor({ timeout: 3000 })
  assert.equal(await page.evaluate(() => getSelection().toString()), await page.locator("#prompt").textContent())
  await page.close()
})
