import type { Page } from "@playwright/test"
import { expect } from "@playwright/test"

/** The roles a visitor operates or is taken to, each of which has to say what it is. */
const NAMED = new Set(["button", "dialog", "link", "log", "radio", "radiogroup", "region", "textbox"])

/** Fails if the page moves sideways when pushed, or if anything visible reaches past either edge. */
export const expectNoSidewaysScroll = async (page: Page): Promise<void> => {
  const overflow = await page.evaluate(() => {
    const root = document.documentElement
    // Text inside its own scroller (a long command, say) may be wider than the page; the scroller may not.
    const contained = (element: Element): boolean => {
      for (let parent = element.parentElement; parent !== null && parent !== root && parent !== document.body; parent = parent.parentElement) {
        if (getComputedStyle(parent).overflowX !== "visible") return true
      }
      return false
    }
    const past = [...document.body.querySelectorAll("*")].filter((element) => {
      const box = element.getBoundingClientRect()
      return box.width > 1 && box.height > 1 && (box.right > root.clientWidth + 1 || box.left < -1) && !contained(element)
    })
    const { scrollX, scrollY } = window
    scrollTo(10_000, scrollY)
    const moved = window.scrollX
    scrollTo(scrollX, scrollY)
    return {
      moved,
      past: past.map((element) => `${element.tagName.toLowerCase()} ${element.textContent?.slice(0, 40) ?? ""}`),
    }
  })
  expect(overflow, "nothing scrolls sideways").toEqual({ moved: 0, past: [] })
}

/** Fails if anything a visitor operates or is taken to has no name, as assistive technology is told it. */
export const expectNames = async (page: Page): Promise<void> => {
  const session = await page.context().newCDPSession(page)
  const { nodes } = await session.send("Accessibility.getFullAXTree")
  await session.detach()
  const named = nodes.filter((node) => !node.ignored && NAMED.has(String(node.role?.value)))
  expect(named.length).toBeGreaterThan(0)
  expect(named.filter((node) => String(node.name?.value ?? "").trim() === "").map((node) => node.role?.value), "roles without a name").toEqual([])
}

/** Fails if text is too faint to read: below 4.5:1, or 3:1 when large, against what is painted behind it. */
export const expectReadable = async (page: Page): Promise<void> => {
  const faint = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 1
    const context = canvas.getContext("2d", { willReadFrequently: true })
    if (context === null) throw new Error("no canvas")
    /** Paints `layers` from the bottom up and gives the resulting colour's relative luminance. */
    const luminance = (layers: ReadonlyArray<string>): number => {
      context.fillStyle = "#fff"
      context.fillRect(0, 0, 1, 1)
      for (const layer of layers) {
        context.fillStyle = layer
        context.fillRect(0, 0, 1, 1)
      }
      const [r = 0, g = 0, b = 0] = [...context.getImageData(0, 0, 1, 1).data].slice(0, 3).map((value) => {
        const channel = value / 255
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const found: Array<string> = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const element = node.parentElement
      const text = node.textContent?.trim() ?? ""
      if (element === null || text === "" || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue
      const box = element.getBoundingClientRect()
      if (box.width <= 1 || box.height <= 1 || element.closest(":disabled, [aria-disabled=true]") !== null) continue
      const behind: Array<string> = []
      for (let parent: Element | null = element; parent !== null; parent = parent.parentElement) behind.unshift(getComputedStyle(parent).backgroundColor)
      const style = getComputedStyle(element)
      const back = luminance(behind)
      const front = luminance([...behind, style.color])
      const ratio = (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05)
      const size = Number.parseFloat(style.fontSize)
      const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700)
      if (ratio < (large ? 3 : 4.5)) found.push(`${ratio.toFixed(2)}:1 "${text.slice(0, 40)}"`)
    }
    return found
  })
  expect(faint, "text too faint to read").toEqual([])
}
