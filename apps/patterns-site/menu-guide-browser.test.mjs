// The More menu and the pattern library stay usable on every screen size.
// Run with: node --test apps/patterns-site/menu-guide-browser.test.mjs
// Playwright scrolls before it clicks, which hides clipping. These tests drive
// the raw mouse and keyboard and ask the browser what is really on top.
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { startStudioWithMcp } from "./tour/studio-host.mjs"

let host, browser
before(async () => {
  await (await import("./build.mjs")).bundle()
  host = await startStudioWithMcp()
  browser = await chromium.launch()
})
after(async () => {
  await browser?.close()
  await host?.close()
})

const everywhere = ["Setup", "Inbox", "Download flow.ts", "Switch to code mode"]
// The smallest screens hide the canvas Point button, so More carries it.
const commandsAt = (width, height) => width <= 360 || height <= 360 ? everywhere.toSpliced(1, 0, "Point at blocks") : everywhere
const sizes = [[1366, 768], [1024, 768], [900, 420], [844, 390], [568, 320], [390, 844], [320, 568]]

async function open(t, width, height) {
  const page = await browser.newPage({ viewport: { width, height } })
  const errors = []
  page.setDefaultTimeout(12000)
  page.on("pageerror", error => errors.push(error.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.addInitScript(() => localStorage.setItem("smithers.flows.welcome.v1", "seen"))
  await page.goto(host.url)
  await page.waitForSelector("#world .node")
  await page.evaluate(() => document.fonts.ready)
  return page
}

// The center when the whole element is on top, without scrolling it into view.
const hit = (page, selector) => page.evaluate(selector => {
  const el = document.querySelector(selector)
  const { left, right, top, bottom } = el.getBoundingClientRect()
  const x = (left + right) / 2, y = (top + bottom) / 2
  const points = [[left + 6, top + 6], [right - 6, top + 6], [x, y], [left + 6, bottom - 6], [right - 6, bottom - 6]]
  return points.every(([px, py]) => el.contains(document.elementFromPoint(px, py))) ? { x, y } : null
}, selector)

async function press(page, selector) {
  const point = await hit(page, selector)
  assert.ok(point, selector + " is covered or off screen")
  await page.mouse.click(point.x, point.y)
}

const command = index => `#advanced .btn:nth-of-type(${index + 1})`

const listed = async page => (await page.locator("#advanced .btn").allInnerTexts()).map(text => text.trim())

async function reach(page, index) {
  const menu = await page.locator("#advanced").boundingBox()
  await page.mouse.move(menu.x + menu.width / 2, menu.y + menu.height / 2)
  for (let i = 0; i < 20; i++) {
    const point = await hit(page, command(index))
    if (point) return point
    await page.mouse.wheel(0, 30)
    await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
  }
  assert.fail((await listed(page))[index] + " cannot be reached with the wheel")
}

async function assertInsideCanvas(page) {
  const [menu, canvas] = await page.evaluate(() => ["#advanced", "#canvas"].map(selector => {
    const { left, right, top, bottom } = document.querySelector(selector).getBoundingClientRect()
    return { left, right, top, bottom }
  }))
  assert.ok(menu.left >= canvas.left && menu.right <= canvas.right, "menu fits horizontally")
  assert.ok(menu.top >= canvas.top && menu.bottom <= canvas.bottom, "menu fits vertically")
  assert.ok(menu.right - menu.left < 280, "menu is one column")
}

for (const [width, height] of sizes) test(`More reaches every command at ${width}x${height}`, async t => {
  const page = await open(t, width, height), commands = commandsAt(width, height)
  const world = () => page.locator("#world").getAttribute("style")
  await press(page, "#more")
  await assertInsideCanvas(page)
  assert.deepEqual(await listed(page), commands)
  const camera = await world()
  for (let i = 0; i < commands.length; i++) await reach(page, i)
  assert.equal(await world(), camera, "scrolling the menu leaves the canvas still")

  const last = await reach(page, commands.length - 1)
  await page.mouse.click(last.x, last.y)
  assert.ok(await page.locator("#source").isVisible())
  assert.ok(await page.locator("#advanced").isHidden())
})

test("More works from the keyboard, follows a resize and dismisses", async t => {
  const page = await open(t, 1366, 768)
  const expanded = () => page.locator("#more").getAttribute("aria-expanded")
  // Below 850px an open inspector becomes a modal sheet, which closes the menu.
  await page.keyboard.press("Escape")
  assert.ok(await page.locator("#inspector").isHidden())
  await page.locator("#more").focus()
  await page.keyboard.press("Enter")
  for (const [width, height] of [[1366, 768], [568, 320], [320, 568], [844, 390]]) {
    await page.setViewportSize({ width, height })
    await page.waitForFunction(() => {
      const menu = document.querySelector("#advanced").getBoundingClientRect()
      const canvas = document.querySelector("#canvas").getBoundingClientRect()
      return menu.left >= canvas.left && menu.right <= canvas.right && menu.bottom <= canvas.bottom
    })
    await assertInsideCanvas(page)
    assert.deepEqual(await listed(page), commandsAt(width, height))
  }
  await page.setViewportSize({ width: 568, height: 320 })
  const commands = commandsAt(568, 320)
  await page.locator("#advanced").getByText("Point at blocks").waitFor()
  for (let i = 0; i < commands.length; i++) {
    assert.ok(await page.locator(command(i)).evaluate(el => el === document.activeElement), commands[i] + " has focus")
    await page.waitForFunction(selector => {
      const el = document.querySelector(selector), box = el.getBoundingClientRect()
      return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
    }, command(i))
    if (i < commands.length - 1) await page.keyboard.press("Tab")
  }
  await page.keyboard.press("Escape")
  assert.ok(await page.locator("#advanced").isHidden())
  assert.equal(await expanded(), "false")
  assert.ok(await page.locator("#more").evaluate(el => el === document.activeElement))

  await page.keyboard.press("Enter")
  for (let i = 0; i < commands.length; i++) await page.keyboard.press("Tab")
  assert.ok(await page.locator("#advanced").isHidden(), "tabbing past the last command closes the menu")
  assert.equal(await expanded(), "false")

  await press(page, "#more")
  assert.equal(await expanded(), "true")
  await press(page, "#more")
  assert.equal(await expanded(), "false")
})

// Height in the library where a card, not a pinned bar, is what a person sees.
const usable = page => page.evaluate(() => {
  const guide = document.querySelector("#guide"), box = guide.getBoundingClientRect()
  let rows = 0
  for (let y = Math.ceil(box.top); y < Math.min(box.bottom, innerHeight); y++) {
    if (document.elementFromPoint(box.left + box.width / 2, y)?.closest(".guide-body")) rows++
  }
  return { rows, share: rows / box.height }
})

for (const [width, height] of [[1366, 768], [1024, 400], [800, 560], [844, 390], [568, 320], [390, 844], [390, 664], [320, 568]]) {
  test(`Patterns leaves room for results at ${width}x${height}`, async t => {
    const page = await open(t, width, height)
    await press(page, "#new-flow")
    await press(page, ".tools [data-action=guide]")
    for (const selector of ["#search", "#guide [data-action=close]", "[data-filter=all]"]) {
      assert.ok(await hit(page, selector), selector + " is reachable on open")
    }
    const compact = await page.isVisible("#filter-toggle")
    if (compact) {
      assert.ok(await page.isHidden("#facets"))
      await press(page, "#filter-toggle")
    }
    for (const selector of ["[data-topic=all]", "[data-trigger=all]"]) {
      if (compact) await page.locator(selector).scrollIntoViewIfNeeded()
      assert.ok(await hit(page, selector), selector + " is reachable in the panel")
    }
    const clipped = await page.locator("#guide .pills, #guide .filters").evaluateAll(rows =>
      rows.filter(row => row.scrollWidth > row.clientWidth).map(row => row.lastElementChild.textContent))
    assert.deepEqual(clipped, [], "all filters are reachable without sideways scrolling")
    if (compact) await press(page, "#filter-toggle")
    const box = await page.locator("#guide").boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height - 20)
    await page.mouse.wheel(0, 900)
    await page.waitForFunction(() => document.querySelector("#guide").scrollTop >= 600)
    const { rows, share } = await usable(page)
    assert.ok(share >= .6, `results fill ${rows}px, ${Math.round(share * 100)}% of the library`)

    // Search stays pinned, so a new query works from anywhere in the list.
    await press(page, "#search")
    await page.keyboard.type("Friday update bot")
    await page.waitForFunction(() => document.querySelector("#guide").scrollTop === 0)
    assert.equal(await page.locator("#guide .card:visible").count(), 1)
    assert.ok((await usable(page)).rows >= 60, "the search shows its result without scrolling")
    await press(page, "#guide [data-action=close]")
    assert.ok(await page.locator("#guide").isHidden())
  })
}

// Every line of a link, so a wrapped link must be readable to its end.
const covered = (links, center) => links.flatMap(link => {
  if (center) link.scrollIntoView({ block: "center" })
  const card = link.closest(".card").getBoundingClientRect()
  const lines = [...link.getClientRects()]
  const seen = lines.length > 0 && lines.every(({ left, right, top, bottom }) =>
    left >= card.left && right <= card.right &&
    [left + 3, (left + right) / 2, right - 3].every(x => link.contains(document.elementFromPoint(x, (top + bottom) / 2))))
  return seen ? [] : [link.textContent]
})

for (const [width, height] of [[1366, 768], [1024, 768], [730, 700], [375, 667], [320, 568]]) {
  test(`Patterns shows every source link at ${width}x${height}`, async t => {
    const page = await open(t, width, height)
    await press(page, "#new-flow")
    await press(page, ".tools [data-action=guide]")
    const links = page.locator("#guide .source a")
    assert.ok(await links.count() > 500)
    const hidden = await links.evaluateAll(covered, true)
    assert.equal(hidden.length, 0, "clipped or covered: " + hidden.slice(0, 5).join(", "))

    // Shift+Tab scrolls up, where a pinned header can cover the focused link.
    await page.locator("#guide .card").nth(12).locator("[data-pattern=link]").focus()
    let focused = 0
    for (let i = 0; i < 60; i++) {
      await page.keyboard.press("Shift+Tab")
      const active = page.locator("#guide .source a:focus")
      if (!await active.count()) continue
      focused++
      assert.deepEqual(await active.evaluateAll(covered), [], "a focused link is covered")
      assert.equal(await active.evaluate(el => getComputedStyle(el).outlineStyle), "solid")
    }
    assert.ok(focused > 10, `${focused} links took focus`)

    const link = page.locator("#guide .card", { hasText: "Sequence" }).first().getByText("Node.bindPlanned")
    assert.equal(await link.getAttribute("href"), "https://smithers.sh/docs/reference/api/plan/#nodebindplanned")
    await link.click({ trial: true })
  })
}

// Focus, outline included, must be on top wherever Tab or Shift+Tab lands.
const focusState = page => page.evaluate(async () => {
  await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))
  const el = document.activeElement, guide = document.querySelector("#guide")
  const seen = [...el.getClientRects()].every(({ left, right, top, bottom }) =>
    [left + 4, (left + right) / 2, right - 4].every(x => [top + 3, (top + bottom) / 2, bottom - 3].every(y =>
      el.contains(document.elementFromPoint(x, y)))))
  const head = Math.max(...[...guide.querySelectorAll(".guide-head, .guide-head .heading, .guide-search")]
    .filter(bar => getComputedStyle(bar).position === "sticky").map(bar => bar.getBoundingClientRect().bottom))
  const inCard = Boolean(el.closest(".card"))
  const { top } = el.getBoundingClientRect()
  return {
    seen: seen && (!inCard || top - 4 >= head),
    inCard, scroll: guide.scrollTop,
    label: `${el.textContent.trim() || el.id || el.title} at y=${Math.round(top)}, header ends ${Math.round(head)}`
  }
})

for (const [width, height] of [[1366, 768], [1024, 640], [900, 601], [740, 612], [721, 601], [720, 700], [844, 390], [568, 320], [390, 844], [320, 568]]) {
  test(`Patterns never covers the focused control at ${width}x${height}`, async t => {
    const page = await open(t, width, height)
    await press(page, "#new-flow")
    await press(page, ".tools [data-action=guide]")
    assert.ok(await page.locator("#search").evaluate(el => el === document.activeElement))
    const covered = []
    let actions = 0
    for (const key of ["Tab", "Shift+Tab"]) for (let i = 0; i < 68; i++) {
      await page.keyboard.press(key)
      const { seen, inCard, label } = await focusState(page)
      if (inCard) actions++
      if (!seen) covered.push(`${key} ${i + 1}: ${label}`)
    }
    assert.ok(actions > 60, `${actions} card controls took focus`)
    assert.deepEqual(covered, [])
    assert.ok(await page.locator("#search").evaluate(el => el === document.activeElement), "focus returns to search")

    // A pinned control is already visible, so focusing it must not move the results.
    await page.locator("#guide .card").nth(9).scrollIntoViewIfNeeded()
    const { scroll } = await focusState(page)
    assert.ok(scroll > 0)
    await page.keyboard.press("Shift+Tab")
    const close = await focusState(page)
    assert.ok(close.seen)
    assert.equal(close.scroll, scroll, "focusing a pinned control keeps the scroll position")

    // Filtering from the keyboard still works and still starts at the top.
    await page.locator("[data-filter=recipe]").focus()
    await page.keyboard.press("Enter")
    assert.equal(await page.locator("#guide .card:visible:not([data-kind=recipe])").count(), 0)
    assert.equal((await focusState(page)).scroll, 0)
  })
}

test("short screens keep every filter reachable from the keyboard",async t => {
  const page = await open(t, 320, 568)
  await press(page, "#new-flow")
  await press(page, ".tools [data-action=guide]")
  const count = await page.locator("#guide :is(.filter, .pills button)").count()
  assert.ok(count > 10)
  await page.keyboard.press("Tab")
  assert.ok(await page.locator("#filter-toggle").evaluate(el => el === document.activeElement))
  await page.keyboard.press("Enter")
  assert.ok(await page.isVisible("#facets"))
  for (let i = 0; i < count; i++) {
    await page.keyboard.press("Tab")
    const seen = await page.evaluate(() => {
      const el = document.activeElement, box = el.getBoundingClientRect()
      return el.matches(".filter, .pills button") &&
        el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2))
    })
    assert.ok(seen, `filter ${i + 1} is visible when focused`)
  }
  await page.keyboard.press("Enter")
  assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-pressed")), "true")
  await page.keyboard.press("Tab")
  assert.ok(await hit(page, "#show-results"))
  await page.keyboard.press("Enter")
  assert.ok(await page.isHidden("#facets"))
  assert.ok(await page.evaluate(() => document.activeElement.matches(".card [data-pattern=open]")))
})

test("closing a command dialog returns keyboard focus to its menu button", async t => {
  const page = await open(t, 390, 844)
  for (const action of ["generate", "inbox", "project-evals", "run-history", "setup"]) {
    const toggle = page.locator(action === "generate" ? "#new-flow" :
      ["project-evals", "run-history"].includes(action) ? "#play-options" : "#more")
    await toggle.press("Enter")
    await page.locator('[data-action="' + action + '"]:visible').first().press("Enter")
    await page.locator("dialog[open]").first().waitFor()
    await page.keyboard.press("Escape")
    await page.locator("dialog[open]").first().waitFor({ state: "detached" })
    assert.ok(await toggle.evaluate(el => document.activeElement === el), action)
    assert.equal(await toggle.getAttribute("aria-expanded"), "false")
  }
})

test("a toolbar dialog has a return target even when clicks leave the body focused", async t => {
  const page = await open(t, 1366, 768)
  for (const action of ["preview", "skill-settings", "export", "connect", "guide", "setup", "play"]) {
    const menu = { preview: "#play-options", guide: "#new-flow", setup: "#more" }[action]
    if (menu) await page.locator(menu).click()
    const button = page.locator('[data-action="' + action + '"]:visible').first()
    // WebKit does not focus the invoking button on pointer activation.
    await button.evaluate(el => { document.activeElement.blur(); el.click() })
    await page.locator("dialog[open]").first().waitFor()
    await page.keyboard.press("Escape")
    await page.locator("dialog[open]").first().waitFor({ state: "detached" })
    const back = menu ? page.locator(menu) : button
    assert.ok(await back.evaluate(el => el === document.activeElement), action)
  }
})

for (const [width, height] of [[1440, 900], [390, 844], [320, 568], [568, 320]]) {
  test(`the compact toolbar keeps every creation and Play option reachable at ${width}x${height}`, async t => {
    const page = await open(t, width, height)
    assert.equal(await page.locator(".tools #new-flow:visible").count(), 1)
    assert.equal(await page.locator('.tools [data-action]:visible:not([data-action="library"])').count(), 0)
    const top = page.locator("#top")
    assert.equal(await top.locator('[data-action="play"]:visible').count(), 1)
    assert.equal(await top.locator('[data-action="preview"]:visible').count(), 0)
    const output = top.locator('[data-action="export"]')
    assert.equal((await output.innerText()).trim(), "")
    assert.ok(await output.locator("svg").isVisible())
    assert.match(await output.getAttribute("aria-label"), /Export/)
    assert.equal(await top.locator('[data-action="connect"]').getAttribute("aria-label"), "Connect agent")
    for (const [button, menu, commands] of [
      ["#new-flow", "#new-menu", ["new", "create-flow", "guide", "generate"]],
      ["#play-options", "#play-menu", ["preview", "run-history", "project-evals"]]
    ]) {
      await press(page, button)
      assert.deepEqual(await page.locator(menu + " button:visible").evaluateAll(buttons =>
        buttons.map(b => b.dataset.action)), commands)
      assert.equal(await page.locator(button).getAttribute("aria-expanded"), "true")
      for (const command of commands) {
        const selector = menu + ' [data-action="' + command + '"]'
        await page.locator(selector).scrollIntoViewIfNeeded()
        assert.ok(await hit(page, selector), command + " is reachable")
      }
      await page.keyboard.press("End")
      assert.equal(await page.evaluate(() => document.activeElement.dataset.action), commands.at(-1))
      await page.keyboard.press("Escape")
      assert.ok(await page.locator(menu).isHidden())
      assert.ok(await page.locator(button).evaluate(el => el === document.activeElement))
    }
    await press(page, "#new-flow")
    await press(page, "#play-options")
    assert.ok(await page.locator("#new-menu").isHidden())
    await press(page, '#top [data-action="play"]')
    assert.ok(await page.locator("#play-menu").isHidden())
    await page.locator("#playback[open]").waitFor()
  })
}
