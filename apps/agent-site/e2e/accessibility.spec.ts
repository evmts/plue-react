import type { Locator, Page } from "@playwright/test"
import { expect, test } from "./fixtures.ts"
import { expectNames, expectNoSidewaysScroll, expectReadable } from "./layout.ts"
import type { Playground } from "./playground.ts"

/** Presses Tab until `target` has focus, as a visitor without a pointer does. */
const tabTo = async (page: Page, target: Locator): Promise<void> => {
  for (let presses = 0; presses < 40; presses++) {
    if (await target.evaluate((element) => element === document.activeElement || element.contains(document.activeElement))) return
    await page.keyboard.press("Tab")
  }
  throw new Error(`40 presses of Tab never reached ${target}`)
}

/** Focus the browser dropped onto the document is a visitor sent back to the top of the page. */
const expectFocusKept = async (page: Page): Promise<void> => {
  await expect.poll(() => page.evaluate(() => document.activeElement !== null && document.activeElement !== document.body), { message: "focus stays on something" }).toBe(true)
}

/** The focused control has to look focused. */
const expectFocusVisible = async (page: Page): Promise<void> => {
  const marked = await page.evaluate(() => {
    const style = document.activeElement === null ? undefined : getComputedStyle(document.activeElement)
    return style !== undefined && ((style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0) || style.boxShadow !== "none")
  })
  expect(marked, "the focused control is marked").toBe(true)
}

const expectSound = async (playground: Playground): Promise<void> => {
  await expectNoSidewaysScroll(playground.page)
  await expectNames(playground.page)
  await expectReadable(playground.page)
}

for (const colorScheme of ["light", "dark"] as const) {
  for (const width of [320, 768, 1280]) {
    test.describe(`${width} px, ${colorScheme}`, () => {
      test.use({ colorScheme, viewport: { width, height: 800 } })

      test("the demo from the keyboard alone", async ({ page, playground }) => {
        await expectSound(playground)
        const examples = playground.examples.getByRole("radio")
        await tabTo(page, playground.examples)
        await expectFocusVisible(page)
        await page.keyboard.press("ArrowDown")
        await expect(examples.nth(1)).toBeChecked()
        await tabTo(page, playground.button("Run"))
        await expectFocusVisible(page)
        await page.keyboard.press("Enter")
        await playground.expectState("done")
        await expectFocusKept(page)
        await expectSound(playground)
        await tabTo(page, playground.button("Run again"))
        await page.keyboard.press("Enter")
        await playground.expectState("done")
        await expectFocusKept(page)
      })

      test("a local agent from the keyboard alone", async ({ page, playground, startBridge }) => {
        const bridge = await startBridge()
        const { typed } = await bridge.offer()
        const open = playground.button("Connect your agent")
        await tabTo(page, open)
        await page.keyboard.press("Enter")
        await expect(playground.dialog).toBeVisible()
        await expect(playground.code).toBeFocused()
        await expectSound(playground)
        // Escape closes the dialog and puts the visitor back where they were.
        await page.keyboard.press("Escape")
        await expect(playground.dialog).toHaveCount(0)
        await expect(open).toBeFocused()

        await page.keyboard.press("Enter")
        await expect(playground.code).toBeFocused()
        // Tab stays inside the open dialog.
        for (let presses = 0; presses < 8; presses++) {
          await page.keyboard.press("Tab")
          expect(await playground.dialog.evaluate((dialog) => document.activeElement === document.body || dialog.contains(document.activeElement))).toBe(true)
        }
        await tabTo(page, playground.code)
        await page.keyboard.type(typed)
        await page.keyboard.press("Enter")
        await playground.expectConnected()
        await expectFocusKept(page)
        await expectSound(playground)

        await tabTo(page, playground.message)
        await expectFocusVisible(page)
        await page.keyboard.type("hello")
        await tabTo(page, playground.start)
        await page.keyboard.press("Enter")
        await playground.expectState("done")
        await expectFocusKept(page)
        await expectSound(playground)

        await tabTo(page, playground.button("Disconnect"))
        await page.keyboard.press("Enter")
        await expect(playground.button("Connect your agent")).toBeVisible()
        await expectFocusKept(page)
      })
    })
  }
}
