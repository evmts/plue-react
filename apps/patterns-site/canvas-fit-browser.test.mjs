// Fit to screen must keep the flow clear of the floating canvas controls.
// Run with: node --test apps/patterns-site/canvas-fit-browser.test.mjs
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { after, before, test } from "node:test"
import { chromium } from "playwright"

const types = { html: "text/html", css: "text/css", mjs: "text/javascript", svg: "image/svg+xml", woff2: "font/woff2" }
const server = createServer((req, res) => {
  const { pathname } = new URL(req.url, "http://localhost")
  const path = pathname === "/" ? "/index.html" : pathname
  if (!/^\/[a-zA-Z0-9/-]+\.\w+$/.test(path)) return res.writeHead(404).end()
  const data = readFileSync(new URL("./site" + path, import.meta.url))
  res.writeHead(200, { "Content-Type": types[path.split(".").at(-1)] }).end(data)
})

let browser, url
before(async () => {
  await (await import("./build.mjs")).bundle()
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  url = "http://127.0.0.1:" + server.address().port
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  server.close()
})

async function open(t, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, hasTouch: width < 700 })
  const errors = []
  page.setDefaultTimeout(6000)
  page.on("pageerror", e => errors.push(e.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.goto(url)
  // The first visit opens the welcome dialog over the built-in flow.
  await page.locator('#popup.welcome [data-action="close"]').first().click()
  assert.equal(await page.inputValue("#name"), "Pull request review")
  await page.evaluate(async () => { await document.fonts.ready })
  await settle(page)
  return page
}

// Resize observers run after layout, so wait for two frames.
const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
const camera = page => page.evaluate(() => document.querySelector("#world").style.transform)
const fit = page => page.locator('.zoom [data-action="fit"]').click()

async function rotate(page, width, height) {
  await page.setViewportSize({ width, height })
  await settle(page)
}

// Lists flow parts that leave the canvas or sit under a visible control.
const obstructed = page => page.evaluate(() => {
  const box = el => el.getBoundingClientRect()
  const canvas = box(document.querySelector("#canvas"))
  const controls = [...document.querySelectorAll(".tools > *, .zoom, .setup-live, #count")].filter(el => box(el).width)
  const parts = [...document.querySelectorAll("#world :is(.node, .slot)")]
  if (parts.length < 5) return ["The flow did not render."]
  return parts.flatMap(part => {
    const p = box(part), name = part.title
    const found = controls.filter(el => {
      const c = box(el)
      return p.left < c.right && p.right > c.left && p.top < c.bottom && p.bottom > c.top
    }).map(el => name + " is under " + (el.title || el.textContent.trim() || el.className))
    if (p.top < canvas.top || p.bottom > canvas.bottom || p.left < canvas.left || p.right > canvas.right) found.push(name + " is off the canvas")
    return found
  })
})

for (const [width, height] of [[375, 667], [390, 740], [320, 568], [568, 320], [667, 375]]) {
  test(`the whole flow clears the controls at ${width}x${height} and after rotation`, async t => {
    const page = await open(t, width, height)
    assert.deepEqual(await obstructed(page), [], "on load")
    const initial = await camera(page)
    await page.locator('.zoom [data-action="in"]').click()
    assert.notEqual(await camera(page), initial)
    await fit(page)
    assert.equal(await camera(page), initial)
    await rotate(page, height, width)
    assert.deepEqual(await obstructed(page), [], "after rotation")
    await rotate(page, width, height)
    assert.equal(await camera(page), initial, "rotating back restores the fit")
  })
}

test("a toolbar that wraps later refits, but keeps a manual zoom or pan", async t => {
  const page = await open(t, 390, 740)
  const wrap = width => page.evaluate(width => { document.querySelector(".tools").style.width = width }, width)
  const initial = await camera(page)
  await wrap("150px")
  await settle(page)
  assert.notEqual(await camera(page), initial)
  assert.deepEqual(await obstructed(page), [])

  await page.locator('.zoom [data-action="in"]').click()
  const zoomed = await camera(page)
  await wrap("")
  await settle(page)
  assert.equal(await camera(page), zoomed)

  await fit(page)
  await page.locator("#canvas").dispatchEvent("wheel", { deltaX: 30, deltaY: 40 })
  const panned = await camera(page)
  assert.notEqual(panned, initial)
  await wrap("150px")
  await settle(page)
  assert.equal(await camera(page), panned)
})

test("desktop keeps the centered fit", async t => {
  const page = await open(t, 1400, 880)
  assert.deepEqual(await obstructed(page), [])
  const { actual, expected } = await page.evaluate(() => {
    const canvas = document.querySelector("#canvas"), wires = document.querySelector(".wires")
    const w = +wires.getAttribute("width"), h = +wires.getAttribute("height") + 15
    const scale = Math.max(.35, Math.min(1, (canvas.clientWidth - 16) / w, (canvas.clientHeight - 132) / h))
    const matrix = new DOMMatrix(getComputedStyle(document.querySelector("#world")).transform)
    return {
      actual: [matrix.a, matrix.e, matrix.f],
      expected: [scale, (canvas.clientWidth - w * scale) / 2, Math.max(68, (canvas.clientHeight - h * scale) / 2)]
    }
  })
  actual.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) < .1, `${actual} should equal ${expected}`))
})
