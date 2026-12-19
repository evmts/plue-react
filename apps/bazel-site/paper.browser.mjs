import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { chromium } from "playwright"
import { paperTokens } from "../../packages/smithers/ui/src/design/tokens.ts"

const read = path => readFileSync(new URL(path, import.meta.url), "utf8")

test("Bazel follows the OS and Starlight follows the reader", async t => {
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE_PATH })
  t.after(() => browser.close())
  for (const colorScheme of ["dark", "light"]) {
    const page = await browser.newPage({ offline: true, colorScheme })
    await page.setContent(read("./site/index.html"))
    for (const width of [320, 768, 1280]) {
      await page.setViewportSize({ width, height: 800 })
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width)
    }
    const colors = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement)
      return [style.getPropertyValue("--sm-paper").trim(), style.backgroundColor]
    })
    assert.equal(colors[0], paperTokens[colorScheme].paper)
    const theme = colorScheme === "light" ? "dark" : "light"
    await page.setContent(`<!doctype html><html data-theme="${theme}"><style>
      ${read("../site/src/styles/starlight.css")}
      html { background: var(--sl-color-black); color: var(--sl-color-gray-2) }
    </style></html>`)
    const docs = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement)
      return [style.getPropertyValue("--sl-color-black").trim(), style.backgroundColor]
    })
    assert.equal(docs[0], paperTokens[theme].paper)
    assert.notEqual(docs[1], colors[1])
  }
})
