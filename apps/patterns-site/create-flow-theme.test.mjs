// The creator follows the Studio theme in a real browser.
// Run with: node --test apps/patterns-site/create-flow-theme.test.mjs
import { toolbarAction } from "./tour/toolbar-actions.mjs"
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { startStudioWithMcp, callTool } from "./tour/studio-host.mjs"

let host, browser
before(async () => {
  host = await startStudioWithMcp()
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await host?.close()
})

async function openPage(t, colorScheme, width = 1360) {
  // Reduced motion settles the arrival and pulse animations before measuring.
  const page = await browser.newPage({ viewport: { width, height: 844 }, colorScheme, reducedMotion: "reduce" })
  page.setDefaultTimeout(12000)
  const errors = []
  page.on("pageerror", e => errors.push(e.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  // Theme needs no dry run, so the result is the same with or without a build.
  await page.route("**/smithers-runtime.mjs", route => route.abort())
  await page.goto(host.url)
  await page.locator("#world .node").first().waitFor()
  await page.locator("dialog[open]").waitFor()
  return page
}

// Paint the real computed colors, layer by layer, and measure what a reader sees.
function audit(page, scope = "body") {
  return page.evaluate(scope => {
    const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
    const paint = layers => {
      context.clearRect(0, 0, 1, 1)
      for (const color of layers) { context.fillStyle = color; context.fillRect(0, 0, 1, 1) }
      return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)]
    }
    const luminance = rgb => {
      const [r, g, b] = rgb.map(v => (v /= 255) <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4)
      return .2126 * r + .7152 * g + .0722 * b
    }
    const layers = el => {
      const found = []
      for (let at = el; at; at = at.parentElement) {
        found.unshift(getComputedStyle(at).backgroundColor)
        // Two node types paint their fill on a shape instead of the box.
        const shape = at.querySelector(":scope > .shape")
        if (shape) found.splice(1, 0, getComputedStyle(shape).fill)
        if (at.matches(".cfw-diamond")) found.splice(1, 0, getComputedStyle(at, "::before").backgroundColor)
      }
      return ["white", ...found]
    }
    const surfaces = {}, unreadable = []
    let texts = 0
    for (const el of document.querySelectorAll(scope + ", " + scope + " *")) {
      if (!el.checkVisibility() || el.closest("svg, #popup")) continue
      const style = getComputedStyle(el)
      const name = el.id ? "#" + el.id : el.tagName.toLowerCase() + [...el.classList].map(c => "." + c).join("")
      const behind = layers(el)
      const back = luminance(paint(behind))
      const owned = el.matches("body, #top, #create-flow, .cfw-floating") || el.closest("#create-flow, .cfw-floating")
      if (owned && el.offsetWidth > 60 && el.offsetHeight > 24 && !el.matches(".cfw-primary")) surfaces[name] = back
      const text = [...el.childNodes].some(n => n.nodeType === 3 && n.data.trim()) || el.matches("input, textarea")
      if (!text || el.closest(":disabled")) continue
      texts++
      const front = luminance(paint([...behind, style.color]))
      const contrast = (Math.max(front, back) + .05) / (Math.min(front, back) + .05)
      if (contrast < 4.5) unreadable.push(name + " " + contrast.toFixed(2) + " “" + (el.value ?? el.textContent).trim().slice(0, 30) + "”")
    }
    return { surfaces, unreadable, texts }
  }, scope)
}

async function assertTheme(page, scheme, label, scope) {
  const { surfaces, unreadable, texts } = await audit(page, scope)
  assert.ok(texts > 0 && Object.keys(surfaces).length > 0, label + " rendered")
  const wrong = Object.entries(surfaces).filter(([, l]) => scheme === "light" ? l < .6 : l > .2)
  assert.deepEqual(wrong, [], label + " surfaces follow " + scheme)
  assert.deepEqual(unreadable, [], label + " text is readable in " + scheme)
}

const background = (page, selector) => page.locator(selector).first().evaluate(el => getComputedStyle(el).backgroundColor)

for (const scheme of ["light", "dark"]) {
  for (const width of [1360, 390]) {
    test(`${scheme} ${width}px: dismissing the welcome and creating a workflow keeps the Studio theme`, async t => {
      const page = await openPage(t, scheme, width)
      await page.keyboard.press("Escape")
      await page.locator("dialog[open]").waitFor({ state: "detached" })
      const paper = await background(page, "#canvas")
      await toolbarAction(page, "create-flow")
      await page.locator("#create-flow .cfw-graph-node").first().waitFor()
      await assertTheme(page, scheme, "describe")
      if (scheme === "light") {
        assert.equal(await background(page, "body"), paper)
        assert.equal(await background(page, ".cfw-board"), paper)
      } else {
        assert.equal(await background(page, "body"), "rgb(22, 29, 25)")
        assert.equal(await background(page, ".cfw-board"), "rgb(21, 28, 24)")
        assert.equal(await background(page, ".cfw-sidebar"), "rgb(28, 35, 31)")
        assert.equal(await background(page, ".cfw-orange"), "rgb(62, 45, 32)")
      }
    })
  }

  test(`${scheme}: agent decision, search, choice, draft, editor and review follow the theme`, async t => {
    const page = await openPage(t, scheme)
    await page.keyboard.press("Escape")
    await page.locator('[data-action="connect"]').click()
    await page.locator("[data-action=pair-claude]").click()
    await page.locator("#popup.connect .mcp-status.live").waitFor()
    const token = (await page.locator("#popup.connect pre").textContent()).match(/Bearer (pms_[a-f0-9]{24}\.[\w-]+)/)[1]
    await page.locator('#popup.connect [data-action="close"]').click()
    const call = async (name, args = {}) => {
      const result = await callTool(host.url, name, args, { token })
      assert.equal(result.isError, false, name)
      return result.payload
    }
    const root = page.locator("#create-flow")

    await call("present_decision", { question: "Which format?", options: ["JSON", "YAML"], recommended: 0 })
    await page.locator(".cfw-floating").waitFor()
    await assertTheme(page, scheme, "floating decision", ".cfw-floating")
    await page.locator('.cfw-floating [data-answer="1"]').click()

    const { flow } = await call("get_studio_state")
    await call("guide_workflow", {
      request: "Every Friday at 9am UTC, review open issues then summarize commits",
      references: [{ kind: "project", flow: { ...flow, name: "Review open issues" }, summary: "Weekly issue triage" }]
    })
    await root.locator(".cfw-toggle").click()
    await root.locator('[data-cfw-ref="0"]').click()
    await root.locator(".cfw-refbox-sel").waitFor()
    await assertTheme(page, scheme, "search")

    await root.locator('[data-cfw-action="advance"]').click()
    await root.locator(".cfw-choice-sel").waitFor()
    await assertTheme(page, scheme, "choose")

    await root.locator('[data-cfw-choose="2"]').click()
    await root.locator(".cfw-tour").waitFor()
    await assertTheme(page, scheme, "build")

    await root.locator('.cfw-board [data-cfw-node-id="1"]').click()
    await root.locator(".cfw-edit").waitFor()
    await assertTheme(page, scheme, "editor", ".cfw-edit")
    await root.locator('[data-cfw-action="cancel"]').click()

    for (let i = 0; i < 20 && await root.locator(".cfw-tour").count(); i++) {
      await root.locator('[data-cfw-action="tour-next"]').click()
    }
    await root.getByRole("button", { name: "Export draft" }).waitFor()
    await assertTheme(page, scheme, "review")
  })
}

test("an open creator follows a theme change without reopening", async t => {
  const page = await openPage(t, "light")
  await page.keyboard.press("Escape")
  await toolbarAction(page, "create-flow")
  await page.locator("#create-flow .cfw-graph-node").first().waitFor()
  for (const scheme of ["dark", "light"]) {
    await page.emulateMedia({ colorScheme: scheme })
    await assertTheme(page, scheme, "live change")
  }
})
