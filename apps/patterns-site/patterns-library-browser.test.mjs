// Patterns is the only library: starters, catalog patterns and personal flows.
// Run with: node --test apps/patterns-site/patterns-library-browser.test.mjs
import { toolbarAction as act } from "./tour/toolbar-actions.mjs"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { after, before, test } from "node:test"
import { chromium } from "playwright"
import { readDraft, templates } from "./site/flow.mjs"
import { callTool, startStudioWithMcp } from "./tour/studio-host.mjs"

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

async function open(t, width = 1366, height = 768, url = host.url) {
  const page = await browser.newPage({ viewport: { width, height } })
  const errors = []
  page.setDefaultTimeout(8000)
  page.on("pageerror", error => errors.push(error.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  await page.addInitScript(() => localStorage.setItem("smithers.flows.welcome.v1", "seen"))
  await page.goto(url)
  await page.waitForSelector("#world .node")
  return page
}

const stored = page => page.evaluate(() => localStorage.getItem("smithers.patterns.draft.v1"))
const openStarter = (page, id) => page.locator(`[data-starter="${id}"] [data-pattern=open]`).click()

test("Patterns is the only library entry and no visible text says Templates", async t => {
  const page = await open(t)
  assert.equal(await page.locator('.tools [data-action="guide"]').count(), 1)
  assert.equal(await page.locator('[data-action="templates"], [data-action^="template-"]').count(), 0)
  assert.equal(await page.locator("#total").textContent(), "219")
  const words = () => page.evaluate(() => document.body.innerText + [...document.querySelectorAll("[title],[aria-label]")]
    .map(el => el.title + " " + el.getAttribute("aria-label")).join(" "))
  assert.doesNotMatch(await words(), /templates/i)
  await act(page, "guide")
  await act(page, "my-flows")
  assert.doesNotMatch(await words(), /templates/i)
})

test("every starter opens unchanged from Patterns and the blank flow stays under New flow", async t => {
  const page = await open(t)
  for (const id of ["research", "digest", "review"]) {
    await act(page, "guide")
    await openStarter(page, id)
    assert.ok(await page.locator("#guide").isHidden())
    assert.deepEqual(readDraft(await stored(page)), readDraft(JSON.stringify(templates[id]())))
  }
  await act(page, "new")
  assert.equal(await page.inputValue("#name"), "Untitled flow")
  assert.equal(await page.locator("#world .node").count(), 1)
})

test("starters share search, filters and insertion with the catalog", async t => {
  const page = await open(t)
  const shown = () => page.locator("#guide .card:visible h3").allInnerTexts()
  await act(page, "guide")
  assert.deepEqual((await shown()).slice(0, 3), ["Pull request review", "Research brief", "Weekly digest"])
  await page.fill("#search", "weekly digest")
  assert.equal((await shown())[0], "Weekly digest")
  await page.fill("#search", "")
  await page.click("[data-trigger=approval]")
  assert.ok((await shown()).includes("Weekly digest"))
  assert.ok(!(await shown()).includes("Research brief"))
  await page.click("[data-filter=recipe]")
  assert.equal(await page.locator(".card[data-starter]:visible").count(), 0)
  await page.keyboard.press("Escape")

  const before = await page.locator("#world .node").count()
  await page.locator(".slot:visible").first().click()
  await page.locator("#popup [data-action=patterns]").click()
  assert.ok(await page.locator("#guide [data-action=my-flows]").isHidden(), "inserting offers steps only")
  assert.ok(await page.locator('[data-starter="digest"] [data-pattern=open]').isHidden())
  await page.locator('[data-starter="digest"] [data-pattern=insert]').click()
  assert.equal(await page.locator("#world .node").count(), before + templates.digest().steps.length)
})

for (const [width, height] of [[1366, 768], [844, 390], [390, 844], [320, 568]]) {
  test(`My flows saves, forks, reopens and imports inside Patterns at ${width}x${height}`, async t => {
    const page = await open(t, width, height)
    const alone = async selector => assert.deepEqual(
      await page.locator("dialog[open]").evaluateAll(all => all.map(el => "#" + el.id)), [selector])
    const mine = async () => { await act(page, "guide"); await act(page, "my-flows") }
    await page.keyboard.press("Escape")
    await page.fill("#name", "Team review")

    // Reach the control from search by keyboard. Focus stays on it both ways.
    await act(page, "guide")
    const toggle = page.locator("#guide [data-action=my-flows]")
    await page.keyboard.press("Shift+Tab")
    await page.keyboard.press("Shift+Tab")
    assert.ok(await toggle.evaluate(el => el === document.activeElement))
    await page.keyboard.press("Enter")
    assert.equal((await toggle.innerText()).trim(), "All patterns")
    assert.ok(await page.locator("#search").isHidden())
    await alone("#guide")
    assert.deepEqual(await page.locator("#guide").evaluate(guide => {
      const box = guide.getBoundingClientRect()
      return [guide.scrollWidth - guide.clientWidth, document.documentElement.scrollWidth - innerWidth,
        ...[...guide.querySelectorAll("button, input, select")].filter(el => el.getClientRects().length).filter(el => {
          const { left, right } = el.getBoundingClientRect()
          return left < box.left || right > box.right
        }).map(el => el.textContent)]
    }), [0, 0])
    await page.keyboard.press("Enter")
    assert.ok(await page.locator("#search").isVisible())
    assert.ok(await toggle.evaluate(el => el === document.activeElement))
    await page.keyboard.press("Enter")

    await page.fill("#variant-name", "Rules")
    await act(page, "save-current")
    assert.ok(await page.locator("#guide").isHidden())
    await page.fill("#name", "Stricter review")
    await mine()
    await page.fill("#variant-name", "Rules")
    await act(page, "fork-variant")
    assert.match(await page.locator("#my-flows [role=alert]").textContent(), /different name/)
    await page.fill("#variant-name", "Stricter")
    await act(page, "fork-variant")

    await page.reload()
    await page.waitForSelector("#world .node")
    await mine()
    await page.locator("#variant-list").selectOption({ label: "Rules" })
    await act(page, "open-variant")
    assert.ok(await page.locator("#guide").isHidden())
    assert.equal(await page.inputValue("#name"), "Team review")

    await mine()
    const [file] = await Promise.all([page.waitForEvent("download"), act(page, "save")])
    const contents = readFileSync(await file.path(), "utf8")
    assert.equal(readDraft(contents).name, "Team review")
    await act(page, "import-skill")
    await alone("#popup")
    await page.keyboard.press("Escape")
    assert.ok(await page.locator("#new-flow").evaluate(el => el === document.activeElement))

    await act(page, "new")
    await mine()
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), act(page, "load")])
    await chooser.setFiles({ name: file.suggestedFilename(), mimeType: "application/json", buffer: Buffer.from(contents) })
    await page.waitForSelector("#guide", { state: "hidden" })
    assert.equal(await page.inputValue("#name"), "Team review")
  })
}

test("agents keep template ids, land in Patterns and see which view is open", async t => {
  const { studioUrl, mcpToken: token } = (await callTool(host.url, "create_studio_session", { template: "digest" })).payload
  const page = await open(t, 1366, 768, studioUrl)
  await page.locator('[data-action="connect"].connected').waitFor()
  assert.equal(await page.inputValue("#name"), "Weekly digest")
  const tool = async (name, args = {}) => {
    const result = await callTool(host.url, name, args, { token })
    assert.equal(result.isError, false, JSON.stringify(result.payload))
    return result.payload
  }
  assert.deepEqual((await tool("list_templates")).templates.map(item => item.id), ["review", "research", "digest", "blank"])

  const { ui } = await tool("ui_control", { action: "open_dialog", dialog: "templates" })
  assert.equal(ui.dialog, "guide")
  assert.equal(ui.guide.view, "patterns")
  assert.deepEqual(ui.guide.starters, ["review", "research", "digest"])
  assert.equal(ui.guide.count, 216)
  assert.ok(await page.locator('[data-starter="review"]').isVisible())

  await act(page, "my-flows")
  const mine = (await tool("get_studio_state")).ui.guide
  assert.deepEqual([mine.view, mine.count, mine.matches, mine.starters], ["my-flows", 0, [], []])
  await tool("ui_control", { action: "save_variant", variantName: "Agent copy" })
  assert.ok(await page.locator("#guide").isHidden())
  await tool("create_workflow", { template: "research" })
  assert.equal(await page.inputValue("#name"), "Research brief")
})
