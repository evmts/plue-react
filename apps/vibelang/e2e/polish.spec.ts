// Stays .ts: Playwright collects browser tests by JS/TS extension only.
// Layout that must hold between the phone and the desktop project's widths, and at 200% zoom (1440px halved to 720px).
import { expect, test, type Page } from "./coverage"

const WIDTHS = [320, 390, 640, 711, 720, 768, 900, 1440] as const

async function chat(page: Page, role = "maintainer") {
  await page.goto(`/?agent=mock&role=${role}`)
  await page.getByRole("button", { name: "Ask the agent", exact: true }).click()
  await page.getByRole("dialog").getByRole("textbox", { name: "Message" }).fill("Hello")
  await page.getByRole("dialog").getByRole("button", { name: "Send", exact: true }).click()
  await expect(page.locator('[data-role="assistant"][data-done="true"]')).toBeVisible()
}

for (const role of ["viewer", "maintainer"] as const) {
  test(`the header and splash fit every width (${role})`, async ({ page }) => {
    await page.goto(`/?agent=mock&role=${role}`)
    await expect(page.locator(".vl-identity-tools")).toBeVisible()
    for (const width of WIDTHS) {
      await page.setViewportSize({ width, height: 800 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth), `page at ${width}`).toBe(width)
      // Each control is on screen and a click at its center reaches it, not a neighbor drawn over it.
      const blocked = await page.locator(".vl-top button, .vl-top a, .vl-top select").evaluateAll((controls) => controls.filter((control) => {
        const box = control.getBoundingClientRect()
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)
        return box.left < 0 || box.right > innerWidth || hit === null || !(control === hit || control.contains(hit))
      }).map((control) => control.textContent))
      expect(blocked, `header at ${width}`).toEqual([])
    }
  })
}

test("a maximized pane starts below the header at every width", async ({ page }) => {
  await page.goto("/wiki/rulings?agent=mock")
  const wiki = page.getByRole("region", { name: "Wiki", exact: true })
  await wiki.getByRole("button", { name: "Maximize the wiki" }).click()
  await expect(wiki).toHaveAttribute("data-maximized", "true")
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 })
    const header = (await page.getByRole("banner").boundingBox())!
    expect((await wiki.boundingBox())!.y, `wiki at ${width}`).toBeGreaterThanOrEqual(header.y + header.height)
  }
})

test("the history's outline is no wider than its pane", async ({ page }) => {
  await page.goto("/history?agent=mock")
  await page.getByRole("button", { name: /The compiler/ }).click()
  await expect(page.getByRole("list", { name: "The compiler" })).toBeVisible()
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 })
    expect(await page.locator(".mh-pane-body").evaluate((pane) => pane.scrollWidth - pane.clientWidth), `history at ${width}`).toBe(0)
  }
})

test("commands are plain rows, and the highlight is the one filled row", async ({ page }) => {
  await chat(page)
  await page.locator('form[data-docked="true"]').getByRole("textbox", { name: "Message", exact: true }).fill("/")
  const options = page.getByRole("listbox", { name: "Commands", exact: true }).getByRole("option")
  await expect(options.first()).toHaveCSS("border-top-width", "0px")
  await expect(options.first()).toHaveAttribute("aria-selected", "true")
  await expect(options.first()).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await expect(options.nth(1)).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
})

test("a running dot pulses, and is still when motion is reduced", async ({ page }) => {
  await chat(page)
  await page.getByRole("button", { name: "Expand Actions", exact: true }).click()
  const pane = page.getByRole("region", { name: "Actions", exact: true })
  await pane.getByRole("button", { name: "Tour", exact: true }).click()
  await pane.getByRole("button", { name: "Run", exact: true }).click()
  await page.getByRole("button", { name: /Open Tour run/ }).click()
  const dot = pane.locator(".vl-docs-bar .vl-dot-run")
  await expect(dot).toBeVisible()
  // A name without its @keyframes computes the same but creates no animation.
  expect(await dot.evaluate((element) => element.getAnimations().length)).toBe(1)
  await page.emulateMedia({ reducedMotion: "reduce" })
  expect(await dot.evaluate((element) => element.getAnimations().length)).toBe(0)
})
