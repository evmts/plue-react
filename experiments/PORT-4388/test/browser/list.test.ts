/**
 * The drawn list in a real browser, beside the first-party Fleet it ports.
 * Needs `CHROME` or Playwright's own browser.
 */
import assert from "node:assert/strict"
import { after, before, test } from "node:test"
import { browser } from "../../bench/base.ts"
import { type ArmName, openPage } from "../../bench/run.ts"

let chrome: Awaited<ReturnType<typeof browser>>
before(async () => {
  chrome = await browser()
})
after(() => chrome.close())

const opened = async (count: number, name: ArmName = "live", options: Parameters<typeof openPage>[2] = {}) => {
  const side = await openPage(chrome, name, options)
  const { ms } = await side.page.evaluate((rows) => bench.open(rows), count)
  assert.notEqual(ms, undefined, `${name} drew nothing: ${side.errors.join()}`)
  return side
}
type Page = Awaited<ReturnType<typeof openPage>>["page"]

/** The row with the focus: its name, its place, and where it is on screen. */
const focus = (page: Page) =>
  page.evaluate(() => {
    const row = document.activeElement
    if (row === null || !row.matches(".live-body > .live-row")) return undefined
    const { bottom, top } = row.getBoundingClientRect()
    const area = document.querySelector(".live-scroll")!.getBoundingClientRect()
    return {
      name: row.firstElementChild!.textContent,
      place: Number(row.getAttribute("aria-rowindex")),
      top: Math.round(top),
      seen: top >= area.top + 30 && bottom <= area.bottom + 1
    }
  })

/** Every row, read by scrolling from the top to the bottom. */
const everyRow = (page: Page) =>
  page.evaluate(async () => {
    const scroll = document.querySelector(".live-scroll")!
    const rows = new Map<number, ReadonlyArray<string>>()
    for (let top = 0; top <= scroll.scrollHeight; top += 400) {
      scroll.scrollTop = top
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      for (const row of document.querySelectorAll(".live-body > .live-row")) {
        rows.set(
          Number(row.getAttribute("aria-rowindex")),
          Array.from(row.children, (cell) => cell.textContent!)
        )
      }
    }
    return [...rows].sort(([a], [b]) => a - b).map(([, cells]) => cells)
  })

test("it shows every row of the first-party Fleet, in its words and order, before and after changes", async () => {
  const [mine, theirs] = [await opened(600), await opened(600, "component")]
  for (const changes of [0, 60]) {
    for (const { page } of changes === 0 ? [] : [mine, theirs]) {
      const { ms } = await page.evaluate((count) => {
        document.querySelector(".live-scroll")?.scrollTo(0, 0)
        return bench.change(count)
      }, changes)
      assert.notEqual(ms, undefined)
    }
    const original = await theirs.page.evaluate(() =>
      Array.from(document.querySelectorAll("tbody tr"), (row) => Array.from(row.children, (cell) => cell.textContent!))
    )
    const rows = await everyRow(mine.page)
    assert.equal(rows.length, original.length)
    // Time is compared in `original.test.ts`, with its one known difference.
    const but = (cells: ReadonlyArray<string>) => cells.filter((_, index) => index !== 4)
    assert.deepEqual(rows.map(but), original.map(but))
  }
  assert.deepEqual([...mine.errors, ...theirs.errors], [])
  await mine.close()
  await theirs.close()
})

test("assistive technology gets a named grid with sizes, places and sort state", async () => {
  const { close, page } = await opened(5000)
  const devtools = await page.context().newCDPSession(page)
  const { nodes } = await devtools.send("Accessibility.getFullAXTree")
  const named = (role: string) => nodes.filter((node) => node.role?.value === role).map((node) => node.name?.value)
  assert.deepEqual(named("grid"), ["Agent runs"])
  assert.deepEqual(named("columnheader"), ["Run", "Agent", "Runner", "Account", "Time", "Last event", "Usage", "State"])
  assert.deepEqual(named("searchbox"), ["Search"])
  assert.deepEqual(named("combobox"), ["State", "Agent", "Group"])
  assert.equal(await page.getAttribute("[role=grid]", "aria-rowcount"), "5001")
  assert.equal(await page.locator(".live-body [tabindex='0']").count(), 1)

  await page.getByRole("button", { name: "Agent" }).click()
  assert.equal(await page.getByRole("columnheader", { name: "Agent" }).getAttribute("aria-sort"), "ascending")
  await page.getByRole("searchbox").fill("zebra")
  await page.waitForFunction(() => document.querySelector("[role=status]")!.textContent === "1 of 5,000")
  await page.getByRole("searchbox").fill("")
  await page.getByRole("combobox", { name: "Group" }).selectOption("state")
  const heading = page.locator(".live-body > .live-row").first()
  assert.equal(await heading.getAttribute("aria-expanded"), "true")
  assert.match((await heading.textContent())!, /^Stalled/)
  await heading.click()
  assert.equal(await heading.getAttribute("aria-expanded"), "false")
  await page.keyboard.press("ArrowRight")
  assert.equal(await heading.getAttribute("aria-expanded"), "true")
  await close()
})

test("the keyboard reaches every row of 100,000 while few exist, and Enter runs the plugin's event", async () => {
  const { close, errors, page } = await opened(100_000)
  await page.locator(".live-body [tabindex='0']").focus()
  await page.keyboard.press("ArrowDown")
  assert.equal((await focus(page))!.place, 3)
  for (let press = 0; press < 5; press++) await page.keyboard.press("PageDown")
  const paged = (await focus(page))!
  assert.ok(paged.place > 60 && paged.seen, JSON.stringify(paged))
  await page.keyboard.press("End")
  const last = (await focus(page))!
  assert.ok(last.place === 100_001 && last.seen, JSON.stringify(last))
  await page.keyboard.press("Home")
  assert.deepEqual([(await focus(page))!.place, (await focus(page))!.seen], [2, true])
  assert.ok((await page.evaluate(() => document.getElementsByTagName("*").length)) < 600)

  // The marked run is number 0, and the manifest's `when` asks for one that is not.
  await page.keyboard.press("Enter")
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter")
  const sent = await page.evaluate(() => (globalThis as unknown as { dispatched: ReadonlyArray<object> }).dispatched)
  assert.equal(sent.length, 1)
  assert.match(JSON.stringify(sent[0]), /^\{"flow":"app\/navigate","args":\{"to":"run-\d+"\}\}$/)
  assert.deepEqual(errors, [])
  await close()
})

test("past the tallest area a browser lays out, the first and last rows are still reached", async () => {
  const { close, page } = await opened(500_000)
  await page.locator(".live-body [tabindex='0']").focus()
  await page.keyboard.press("End")
  const last = (await focus(page))!
  assert.ok(last.place === 500_001 && last.seen, JSON.stringify(last))
  await page.keyboard.press("ArrowUp")
  const previous = (await focus(page))!
  assert.ok(previous.place === 500_000 && previous.seen, JSON.stringify(previous))
  await page.evaluate(() => (document.querySelector(".live-scroll")!.scrollTop = 1e9))
  await page.waitForFunction(() => document.querySelector("[aria-rowindex='500001']") !== null)
  await close()
})

test("the row a person is on stays under them while 200 snapshots move the list", async () => {
  const { close, page } = await opened(20_000)
  await page.locator(".live-body [tabindex='0']").focus()
  for (let press = 0; press < 12; press++) await page.keyboard.press("PageDown")
  const start = (await focus(page))!
  let moved = 0
  let place = start.place
  for (let turn = 0; turn < 200; turn++) {
    // Runs arrive at the top and leave anywhere, but the person's own row does not change.
    await page.evaluate((name) => {
      const [marked, zebra, ...rest] = bench.rows()
      const mine = rest.findIndex(
        (run) => `T${run.number} ${run.title}` === name || (run.agent === name && run.number === null)
      )
      bench.publish([marked!, zebra!, rest[mine]!, ...bench.changed(rest.toSpliced(mine, 1), 20)])
      return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    }, start.name!)
    const at = (await focus(page))!
    assert.equal(at?.name, start.name, `turn ${turn}`)
    assert.ok(Math.abs(at.top - start.top) <= 1, `turn ${turn}: from ${start.top} to ${at.top}`)
    if (at.place !== place) moved += 1
    place = at.place
  }
  assert.ok(moved > 50, `the row's place changed only ${moved} times`)
  await close()
})

test("when the person's row leaves, the focus is on the row that took its place", async () => {
  const { close, page } = await opened(50)
  await page.locator(".live-body [tabindex='0']").focus()
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("ArrowDown")
  const names = await page
    .locator(".live-body > .live-row")
    .evaluateAll((rows) => rows.map((row) => row.firstElementChild!.textContent))
  const here = (await focus(page))!
  assert.equal(here.name, names[2])
  await page.evaluate(
    (key) => bench.publish(bench.rows().filter((run) => run.key !== key)),
    await page.evaluate(() => (globalThis as unknown as { selected: ReadonlyArray<string> }).selected.at(-1)!)
  )
  await page.waitForFunction((name) => document.activeElement?.firstElementChild?.textContent === name, names[3]!)
  assert.equal((await focus(page))!.place, here.place)
  // Emptied, the list says so and the page keeps the focus inside it.
  await page.evaluate(() => bench.publish([]))
  await page.getByText("No agent runs").waitFor()
  assert.equal(await page.evaluate(() => document.activeElement!.className), "live-scroll")
  await close()
})

test("a closed list leaves nothing behind and no longer listens", async () => {
  const { close, errors, page } = await opened(50)
  await page.evaluate(() => (globalThis as unknown as { close: () => void }).close())
  await page.evaluate(() => bench.tick(5))
  assert.equal(await page.evaluate(() => document.getElementById("app")!.childElementCount), 0)
  assert.deepEqual(errors, [])
  await close()
})
