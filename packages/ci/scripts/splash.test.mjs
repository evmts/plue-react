// node --test packages/ci/scripts/splash.test.mjs
// Set CHROMIUM_EXECUTABLE_PATH to use an existing browser instead of Playwright's bundled Chromium.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { test } from "node:test"
import { chromium } from "playwright"

test("Smithers CI landing page works with a keyboard, denied clipboard access and no scripts", async (t) => {
  const html = await readFile(new URL("../docs/splash/index.html", import.meta.url))
  const server = createServer((request, response) => {
    if (request.url === "/manual") response.setHeader("Permissions-Policy", "clipboard-write=()")
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    response.end(html)
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const origin = `http://127.0.0.1:${server.address().port}`
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  const page = await browser.newPage({ permissions: ["clipboard-read", "clipboard-write"] })
  const errors = []
  const external = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.on("request", (request) => {
    if (new URL(request.url()).origin !== origin) external.push(request.url())
  })
  await page.goto(origin)
  assert.equal(await page.locator("h1").innerText(), "Faster CI for coding agents.")
  assert.equal(await page.locator("button:visible").count(), 1)
  assert.match(await page.locator("#prompt-benchmark").innerText(), /--commits 3/)
  assert.match(await page.locator("#prompt-benchmark").innerText(), /ask before running/i)
  assert.match(await page.locator("#benchmarks").innerText(), /0\.84×/)
  assert.equal(await page.locator("#worktrees svg.fan").isVisible(), true)
  const prompts = page.locator(".prompt")
  assert.equal(await prompts.count(), 8)
  for (const summary of await page.locator("summary").all()) {
    await summary.focus()
    await page.keyboard.press("Enter")
  }
  for (const width of [320, 390, 900, 1440]) {
    await page.setViewportSize({ width, height: 860 })
    for (const colorScheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
      assert.equal(await page.evaluate(() => [...document.querySelectorAll(".prompt, table, button")].every(
        (element) => element.scrollWidth <= element.clientWidth
      )), true)
    }
  }
  for (const prompt of await prompts.all()) {
    const button = prompt.locator("button")
    await button.focus()
    await page.keyboard.press("Enter")
    await button.getByText("Copied", { exact: true }).waitFor({ timeout: 2000 })
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await prompt.locator("p").textContent())
  }
  await page.goto(origin + "/manual")
  await page.getByRole("button", { name: "Copy prompt" }).click()
  await page.getByText("Selected · copy manually").waitFor({ timeout: 2000 })
  assert.equal(await page.evaluate(() => window.getSelection().toString()), await page.locator("#prompt-benchmark").innerText())
  assert.deepEqual(errors, [])
  assert.deepEqual(external, [])
  const plain = await browser.newPage({ javaScriptEnabled: false })
  await plain.goto(origin)
  assert.equal(await plain.locator("button:visible").count(), 0)
  assert.equal(await plain.locator("#prompt-benchmark").isVisible(), true)
  await plain.locator("#commands summary").click()
  assert.match(await plain.locator("#commands code").innerText(), /^npx smithers-ci@\S+ --commits 3$/)
})
