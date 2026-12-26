import type { Locator, Page } from "@playwright/test"
import { expect } from "@playwright/test"
import type { FailureCode } from "../src/contract.ts"
import { copy } from "../src/copy.ts"

export type RunState = "idle" | "running" | "done" | "failed" | "cancelled"

/** The page as a visitor meets it: by role and name only. */
export class Playground {
  readonly page: Page
  readonly heading: Locator
  readonly examples: Locator
  readonly region: Locator
  readonly log: Locator
  readonly status: Locator
  readonly alert: Locator
  readonly dialog: Locator
  readonly code: Locator
  readonly message: Locator

  constructor(page: Page) {
    this.page = page
    this.heading = page.getByRole("heading", { level: 1 })
    this.examples = page.getByRole("radiogroup", { name: "Example" })
    this.region = page.getByRole("region", { name: "Run", exact: true })
    this.log = this.region.getByRole("log")
    this.status = this.region.getByRole("status")
    this.alert = page.getByRole("alert")
    this.dialog = page.getByRole("dialog", { name: "Connect your agent" })
    this.code = this.dialog.getByRole("textbox", { name: "Pairing code" })
    this.message = page.getByRole("textbox", { name: "Message" })
  }

  button(name: "Run" | "Stop" | "Run again" | "Connect your agent" | "Disconnect"): Locator {
    return this.page.getByRole("button", { name, exact: true })
  }

  /** The dialog's own button, which is the only one that opens a connection. */
  get connect(): Locator {
    return this.dialog.getByRole("button", { name: "Connect", exact: true })
  }

  /** Whichever of "Run" and "Run again" the page offers now. */
  get start(): Locator {
    return this.page.getByRole("button", { name: /^Run( again)?$/ })
  }

  async expectState(state: RunState, timeout?: number): Promise<void> {
    await expect(this.region).toHaveAttribute("data-state", state, timeout === undefined ? {} : { timeout })
  }

  /** One alert, with this code and this code's words. */
  async expectFailure(code: FailureCode, timeout?: number): Promise<void> {
    await expect(this.alert).toHaveCount(1, timeout === undefined ? {} : { timeout })
    await expect(this.alert).toHaveAttribute("data-code", code)
    await expect(this.alert).toContainText(copy.failures[code])
  }

  /** Starts a run and waits for its real end. */
  async complete(timeout?: number): Promise<void> {
    await this.start.click()
    await this.expectState("done", timeout)
    await expect(this.alert).toHaveCount(0)
  }

  /** Opens the dialog, types the code and presses "Connect". */
  async pair(code: string): Promise<void> {
    await this.button("Connect your agent").click()
    await this.code.fill(code)
    await this.connect.click()
  }

  async expectConnected(): Promise<void> {
    await expect(this.button("Disconnect")).toBeVisible()
    await expect(this.message).toBeVisible()
    await expect(this.dialog).toHaveCount(0)
  }
}
