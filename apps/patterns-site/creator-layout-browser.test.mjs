// Every draft step must be reachable and editable in short creator windows.
// Run with: node --test apps/patterns-site/creator-layout-browser.test.mjs
import { toolbarAction } from "./tour/toolbar-actions.mjs"
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { startStudioWithMcp } from "./tour/studio-host.mjs"

const request = "Every Friday at 9am UTC, review open issues, then ask for approval, then write a team digest."

let browser, host
before(async () => {
  await (await import("./build.mjs")).bundle()
  host = await startStudioWithMcp()
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await host?.close()
})

// Resize observers run after layout, so wait for two frames.
const settle = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
const steps = page => page.locator(".cfw-board [data-cfw-node-id]")

async function draft(t, width, height) {
  const page = await browser.newPage({ viewport: { width, height }, reducedMotion: "reduce" })
  const errors = []
  page.setDefaultTimeout(8000)
  page.on("pageerror", e => errors.push(e.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.goto(host.url)
  await page.locator('#popup.welcome [data-action="close"]').first().click()
  await toolbarAction(page, "create-flow")
  await page.locator(".cfw-request").fill(request)
  assert.ok(await inView(page.locator(".cfw-request")), "the request is on screen")
  await page.locator('[data-cfw-action="describe"]').click()
  await page.locator('#create-flow[data-stage="1"] [data-cfw-action="advance"]').click()
  await page.locator('[data-cfw-choose="2"]').click()
  await page.locator('#create-flow[data-stage="3"] .cfw-tour').waitFor()
  // The finished dry run redraws the board, so measure after it.
  await page.locator(".cfw-checks").getByText("Needs manual input at “Human approval”").waitFor()
  assert.equal(await steps(page).count(), 4)
  await settle(page)
  return page
}

// Lists steps under the walkthrough, and steps a click cannot reach after scrolling.
const blocked = page => page.evaluate(() => {
  const tour = document.querySelector(".cfw-tour")
  return [...document.querySelectorAll(".cfw-board [data-cfw-node-id]")].flatMap(node => {
    node.scrollIntoView({ block: "nearest" })
    const box = node.getBoundingClientRect(), cover = tour.getBoundingClientRect(), found = []
    if (box.left < cover.right && box.right > cover.left && box.top < cover.bottom && box.bottom > cover.top) {
      found.push(node.title + " is under the walkthrough")
    }
    for (const [x, y] of [[.5, .5], [.1, .2], [.9, .2], [.1, .8], [.9, .8]]) {
      const hit = document.elementFromPoint(box.left + box.width * x, box.top + box.height * y)
      if (!node.contains(hit)) found.push(`${node.title} is unreachable at ${x},${y}`)
    }
    return found
  })
})

const inView = locator => locator.evaluate(el => {
  const box = el.getBoundingClientRect()
  const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
  return box.top >= 0 && box.left >= 0 && box.bottom <= innerHeight && box.right <= innerWidth && el.contains(hit)
})

for (const [width, height] of [[844, 390], [812, 375], [932, 430], [1024, 480]]) {
  test(`every step can be reached and edited at ${width}x${height}`, async t => {
    const page = await draft(t, width, height)
    assert.deepEqual(await blocked(page), [])
    assert.equal(await steps(page).first().evaluate(el => el.getBoundingClientRect().width / el.offsetWidth), 1, "full size")
    const root = page.locator("#create-flow")
    for (const box of [root, page.locator(".cfw-board")]) {
      assert.ok(await box.evaluate(el => el.scrollWidth <= el.clientWidth), "no sideways scrolling")
    }

    // The walkthrough is on screen first, and the sidebar stays while the canvas scrolls.
    await root.evaluate(el => { el.scrollTop = 0 })
    assert.ok(await inView(page.locator('[data-cfw-action="tour-next"]')))
    assert.ok(await root.evaluate(el => (el.scrollTop = el.scrollHeight, el.scrollTop)) > 0)
    assert.ok(await inView(page.locator('.cfw-footer [data-cfw-action="advance"]')))

    const last = steps(page).last(), form = page.locator(".cfw-edit")
    const save = form.getByRole("button", { name: "Save changes" }), cancel = form.getByRole("button", { name: "Cancel" })
    const name = await last.getAttribute("title")
    await last.click()
    await form.locator("input").fill("Discarded")
    assert.ok(await inView(save), "Save is on screen")
    assert.ok(await inView(cancel), "Cancel is on screen")
    await cancel.click()
    await form.waitFor({ state: "detached" })
    assert.equal(await last.getAttribute("title"), name)

    await last.click()
    await form.locator("input").fill("Team digest")
    await save.click()
    await form.waitFor({ state: "detached" })
    assert.equal(await last.getAttribute("title"), "Team digest")
    assert.deepEqual(await blocked(page), [])
  })
}

test("the keyboard reaches, edits and saves steps at 812x375", async t => {
  const page = await draft(t, 812, 375)
  const form = page.locator(".cfw-edit")
  await page.locator('[data-cfw-action="editor"]').focus()
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Tab")
    assert.equal(await page.evaluate(() => document.activeElement.dataset.cfwNodeId), String(i))
    assert.ok(await inView(steps(page).nth(i)), `step ${i} scrolls into view on focus`)
  }
  await page.keyboard.press("Tab")
  assert.ok(await inView(page.locator('[data-cfw-action="tour-next"]')), "the walkthrough scrolls back on focus")
  await page.keyboard.press("Enter")
  await page.getByText("WALKTHROUGH · 2 / 4").waitFor()

  await steps(page).last().focus()
  await page.keyboard.press("Enter")
  await form.waitFor()
  await page.keyboard.press("ControlOrMeta+A")
  await page.keyboard.type("Typed digest")
  for (const target of ["instructions", "cancel", "submit"]) {
    await page.keyboard.press("Tab")
    const focused = page.locator(":focus")
    assert.equal(await focused.evaluate(el => el.name || el.dataset.cfwAction || el.type), target)
    assert.ok(await inView(focused), target + " is on screen")
  }
  await page.keyboard.press("Enter")
  await form.waitFor({ state: "detached" })
  assert.equal(await steps(page).last().getAttribute("title"), "Typed digest")
})

test("rotating a phone keeps every step reachable", async t => {
  const page = await draft(t, 390, 844)
  for (const [width, height] of [[390, 844], [844, 390], [390, 844]]) {
    await page.setViewportSize({ width, height })
    await settle(page)
    assert.deepEqual(await blocked(page), [], `${width}x${height}`)
  }
})

test("a tall window still fits the whole draft above the walkthrough", async t => {
  const page = await draft(t, 1400, 880)
  assert.deepEqual(await blocked(page), [])
  assert.ok(await page.locator("#create-flow").evaluate(el => el.scrollHeight <= el.clientHeight), "nothing to scroll")
  const last = await steps(page).last().boundingBox(), tour = await page.locator(".cfw-tour").boundingBox()
  assert.ok(last.y + last.height < tour.y)
})

test("keyboard focus follows the creator through references, editing, and review", async t => {
  const page = await draft(t, 1366, 768)
  const focused = selector => page.locator(selector).evaluate(el => el === document.activeElement)
  const current = ".cfw-step[aria-current=step]"
  const enter = action => page.locator('[data-cfw-action="' + action + '"]').press("Enter")
  await page.locator('[data-cfw-go="0"]').press("Enter")
  assert.ok(await focused(current))
  await enter("describe")
  assert.ok(await focused(current))
  const card = page.locator(".cfw-refbox").last()
  await card.press("Enter")
  assert.ok(await card.evaluate(el => el === document.activeElement))
  assert.ok(await inView(card))
  await enter("advance")
  assert.ok(await focused(current))
  await page.locator('[data-cfw-choose="2"]').press("Enter")
  await page.locator(".cfw-checks").getByText("Needs manual input at “Human approval”").waitFor()
  assert.ok(await focused(current))
  const step = steps(page).last()
  await step.press("Enter")
  await page.locator(".cfw-edit input").fill("Discard me")
  await page.keyboard.press("Shift+Tab")
  assert.equal(await page.evaluate(() => !!document.activeElement.closest(".cfw-canvas,.cfw-sidebar")), false)
  await page.keyboard.press("Escape")
  await page.locator(".cfw-edit").waitFor({ state: "detached" })
  assert.ok(await step.evaluate(el => el === document.activeElement))
  assert.notEqual(await step.getAttribute("title"), "Discard me")
  await page.keyboard.press("Enter")
  await page.locator(".cfw-edit input").fill("Keep this")
  await page.keyboard.press("Enter")
  await page.locator(".cfw-checks").getByText("Needs manual input at “Human approval”").waitFor()
  assert.equal(await step.getAttribute("title"), "Keep this")
  assert.ok(await step.evaluate(el => el === document.activeElement))
  for (let i = 0; i < 4; i++) await enter("tour-next")
  assert.ok(await focused(current))
  assert.equal(await page.locator(current).getAttribute("data-cfw-go"), "4")
})

test("a short phone shows the entire step dialog, including the field label", async t => {
  const page = await draft(t, 568, 320)
  const last = steps(page).last()
  await last.click()
  const modal = page.getByRole("dialog", { name: "Edit step" })
  await modal.waitFor()
  const box = await modal.boundingBox()
  assert.ok(box.y >= 0 && box.y + box.height <= 320)
  assert.ok(await inView(modal.locator("input")))
  assert.ok(await inView(modal.getByRole("button", { name: "Save changes" })))
  await modal.getByRole("button", { name: "Cancel" }).click()
  assert.ok(await last.evaluate(el => el === document.activeElement))
  assert.ok(await inView(last))
})

test("the review scrolls into view when the browser activates Finish without focusing it", async t => {
  const page = await draft(t, 568, 320)
  const next = page.locator('[data-cfw-action="tour-next"]')
  for (let i = 0; i < 3; i++) await next.click()
  await next.scrollIntoViewIfNeeded()
  assert.equal((await next.innerText()).trim(), "Finish")
  // WebKit leaves the page body focused on a pointer click.
  await next.evaluate(button => { button.blur(); button.click() })
  await settle(page)
  const review = page.locator('[data-cfw-go="4"][aria-current=step]')
  assert.ok(await inView(review))
  assert.ok(await inView(page.locator(".cfw-checks .cfw-log").first()))
  await page.locator('[data-cfw-action="back"]').click()
  assert.ok(await inView(page.locator('[data-cfw-go="3"][aria-current=step]')))
  assert.equal(await page.locator(".cfw-time").count(), 0)
})
