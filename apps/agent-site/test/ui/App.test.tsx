// @vitest-environment happy-dom
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FailureCode } from "../../src/contract.ts"
import { copy, DOCS_URL } from "../../src/copy.ts"
import { App } from "../../src/ui/App.tsx"
import { make, type Page } from "../../src/ui/page.ts"
import { manualBridge, manualRunner } from "./runners.ts"

const code = "abcdefghjkmn"
const examples = [
  { id: "one", title: "One", prompt: "First." },
  { id: "two", title: "Two", prompt: "Second." },
  { id: "three", title: "Three", prompt: "Third." }
] as const

let scope: Scope.Closeable
let root: Root
let page: Page
let demo: ReturnType<typeof manualRunner>
let bridge: ReturnType<typeof manualBridge>

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  document.body.innerHTML = "<div id=root></div>"
  demo = manualRunner("demo")
  bridge = manualBridge()
  scope = Effect.runSync(Scope.make())
  page = await Effect.runPromise(make({ demo: demo.runner, connect: bridge.connect, examples }).pipe(Scope.provide(scope)))
  root = createRoot(document.getElementById("root")!)
  act(() => root.render(<App page={page} />))
})

afterEach(async () => {
  act(() => root.unmount())
  await Effect.runPromise(Scope.close(scope, Exit.void))
})

const all = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
const one = (selector: string) => {
  const found = all(selector)
  expect(found, selector).toHaveLength(1)
  return found[0]!
}
const button = (name: string) => all("button").find((element) => element.textContent === name)
const press = (name: string) => act(() => button(name)!.click())
const region = () => one("section")
const alerts = () => all("[role=alert]").map((element) => [element.dataset.code, element.textContent])
/** Waits for the page to show what `check` expects. */
const shows = (check: () => void) => act(() => vi.waitFor(check))

const fill = (element: Element, value: string) =>
  act(() => {
    const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value)
    element.dispatchEvent(new Event("input", { bubbles: true }))
  })

const labelled = (label: string) => {
  const target = all("label").find((element) => element.textContent === label)
  return target === undefined ? null : document.getElementById(target.getAttribute("for")!)
}

const connect = async (name = "Fixture agent") => {
  press(copy.actions.connectOpen)
  fill(labelled(copy.pairing)!, `27001.${code}`)
  press(copy.actions.connect)
  await shows(() => expect(bridge.targets.length).toBeGreaterThan(0))
  bridge.accept(name)
  await shows(() => expect(labelled(copy.local.message)).not.toBeNull())
}

const start = async () => {
  press(copy.actions.run)
  await shows(() => expect(page.state().run.started).toBe(true))
}

describe("the page", () => {
  it("has one of each landmark the browser tests look for", () => {
    one("main")
    expect(one("h1").textContent).toBe(copy.title)
    expect(one("[role=radiogroup]").getAttribute("aria-label")).toBe(copy.demo.example)
    expect(all("[role=radio]").map((element) => element.textContent)).toEqual(["One", "Two", "Three"])
    expect(region().getAttribute("aria-label")).toBe("Run")
    expect(region().dataset.state).toBe("idle")
    expect(region().contains(one("[role=log]"))).toBe(true)
    expect(region().contains(one("[role=status]"))).toBe(true)
    expect(one("a").textContent).toBe("Docs")
    expect(one("a").getAttribute("href")).toBe(DOCS_URL)
    expect(all("button:not([role])").map((element) => element.textContent)).toEqual(["Run", "Connect your agent"])
    expect(labelled("Message")).toBeNull()
    expect(all("dialog, [role=alert]")).toEqual([])
  })

  it("says the model is scripted before, during and after a demo run", async () => {
    expect(region().textContent).toContain("scripted model")
    await start()
    expect(region().textContent).toContain("scripted model")
    demo.say({ type: "done", output: "42" })
    await shows(() => expect(region().dataset.state).toBe("done"))
    expect(region().textContent).toContain("scripted model")
  })

  it("shows the chosen example's prompt before it runs", () => {
    expect(one("blockquote").textContent).toBe("First.")
    act(() => all("[role=radio]")[1]!.click())
    expect(one("blockquote").textContent).toBe("Second.")
    expect(one("[aria-checked=true]").textContent).toBe("Two")
  })
})

describe("a run", () => {
  it("goes from Run to Stop to Run again on one button, which keeps focus", async () => {
    const pressed = button("Run")!
    pressed.focus()
    await start()
    expect(region().dataset.state).toBe("running")
    expect(one("[role=status]").textContent).toBe("Running")
    expect(pressed.textContent).toBe("Stop")
    expect(all("[role=radio]").every((element) => (element as HTMLButtonElement).disabled)).toBe(true)
    press("Stop")
    expect(region().dataset.state).toBe("cancelled")
    expect(one("[role=status]").textContent).toBe("Stopped")
    press("Run again")
    expect(region().dataset.state).toBe("running")
    expect(document.activeElement).toBe(pressed)
  })

  it("shows what the agent said, its programs, its calls and its answer", async () => {
    await start()
    demo.say(
      { type: "text", text: "Reading.\n\n```cell\nread()\n```" },
      { type: "call", call: "a", name: "read", input: "{\"path\":\"a.md\"}" }
    )
    await shows(() => expect(one("details").textContent).toContain("Running"))
    expect(one("[role=log] > p").textContent).toBe("Reading.")
    expect(one("[role=log] > pre").textContent).toBe("read()")
    demo.say(
      { type: "result", call: "a", ok: false, output: "No such file." },
      { type: "call", call: "b", name: "list", input: "" },
      { type: "result", call: "b", ok: true, output: "" },
      { type: "call", call: "c", name: "wait", input: "" },
      { type: "done", output: "{\"answer\":1}" }
    )
    await shows(() => expect(region().dataset.state).toBe("done"))
    expect(all("details").map((element) => [element.dataset.ok, element.querySelector("span")!.textContent])).toEqual([
      ["false", "Failed"],
      ["true", "Done"],
      [undefined, ""]
    ])
    expect(all("details:first-of-type pre").map((element) => element.textContent)).toEqual(["{\"path\":\"a.md\"}", "No such file."])
    expect(one(".output").textContent).toBe("{\"answer\":1}")
  })

  it("shows an agent's words as words: no markup, no link, no image", async () => {
    const hostile = "<img src=x onerror=alert(1)><script>alert(1)</script> [a](https://example.com) https://example.com"
    await start()
    demo.say(
      { type: "text", text: hostile },
      { type: "call", call: "a", name: hostile, input: hostile },
      { type: "result", call: "a", ok: true, output: hostile },
      { type: "done", output: `${hostile}!` }
    )
    await shows(() => expect(region().dataset.state).toBe("done"))
    expect(all("section a, section img, section script")).toEqual([])
    expect(one("[role=log] > p").textContent).toBe(hostile)
    expect(one("details .name").textContent).toBe(hostile)
    expect(one(".output").textContent).toBe(`${hostile}!`)
  })

  it.each(FailureCode.literals)("says %s once, in the run", async (failure) => {
    await start()
    demo.say({ type: "failed", code: failure, retryable: false })
    await shows(() => expect(region().dataset.state).toBe("failed"))
    expect(alerts()).toEqual([[failure, copy.failures[failure]]])
    expect(region().contains(one("[role=alert]"))).toBe(true)
    expect(one("[role=status]").textContent).toBe("Failed")
    press("Run again")
    expect(alerts()).toEqual([])
  })

  it("presses once on a double click and on a held key", async () => {
    const pressed = button("Run")!
    act(() => {
      pressed.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }))
    })
    expect(pressed.textContent).toBe("Stop")
    act(() => {
      pressed.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 2 }))
    })
    expect(region().dataset.state).toBe("running")
    const held = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat: true })
    const once = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    act(() => {
      pressed.dispatchEvent(held)
      pressed.dispatchEvent(once)
    })
    expect([held.defaultPrevented, once.defaultPrevented]).toEqual([true, false])
  })

  it("keeps the log quiet: only the status and the alert speak", async () => {
    await start()
    const live = all("[aria-live], [role=status], [role=alert], [role=log]")
    expect(live.map((element) => [element.getAttribute("role"), element.getAttribute("aria-live")])).toEqual([["status", null], ["log", "off"]])
  })
})

describe("the dialog", () => {
  it("opens empty with the steps, and gives focus back when it closes", () => {
    const opener = button(copy.actions.connectOpen)!
    press(copy.actions.connectOpen)
    const dialog = one("dialog")
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)!.textContent).toBe("Connect your agent")
    expect(document.activeElement).toBe(labelled("Pairing code"))
    expect(dialog.textContent).toContain(copy.connect.command)
    expect(button("Connect")).toHaveProperty("disabled", true)
    press("Close")
    expect(all("dialog")).toEqual([])
    expect(document.activeElement).toBe(opener)
  })

  it("closes on Escape", () => {
    press(copy.actions.connectOpen)
    const cancel = new Event("cancel", { cancelable: true })
    act(() => {
      one("dialog").dispatchEvent(cancel)
    })
    expect(cancel.defaultPrevented).toBe(true)
    expect(all("dialog")).toEqual([])
  })

  it("is filled in by a link, without the steps, and connects only when pressed", async () => {
    act(() => page.open(`27001.${code}`))
    expect(labelled("Pairing code")).toHaveProperty("value", `27001.${code}`)
    expect(one("dialog").textContent).not.toContain(copy.connect.command)
    expect(bridge.targets).toEqual([])
    press("Connect")
    await shows(() => expect(bridge.targets).toEqual([{ port: 27_001, code }]))
    press("Close")
    expect(document.activeElement).toBe(button(copy.actions.connectOpen))
  })

  it("says it is connecting, then why it couldn't", async () => {
    press(copy.actions.connectOpen)
    fill(labelled("Pairing code")!, code)
    press("Connect")
    expect(one("dialog [aria-live=polite]").textContent).toBe(copy.connect.connecting)
    expect(button("Connect")!.getAttribute("aria-disabled")).toBe("true")
    expect(labelled("Pairing code")).toHaveProperty("readOnly", true)
    await shows(() => expect(bridge.targets).toHaveLength(1))
    bridge.refuse("bridge_unreachable")
    await shows(() => expect(alerts()).toEqual([["bridge_unreachable", copy.failures.bridge_unreachable]]))
    expect(one("dialog").contains(one("[role=alert]"))).toBe(true)
    expect(one("dialog [aria-live=polite]").textContent).toBe("")
    fill(labelled("Pairing code")!, "nonsense")
    expect(alerts()).toEqual([])
    press("Connect")
    expect(alerts()).toEqual([["bridge_refused", copy.failures.bridge_refused]])
    expect(labelled("Pairing code")!.getAttribute("aria-invalid")).toBe("true")
  })
})

describe("a connected agent", () => {
  it("swaps the examples for a message, and focus goes there", async () => {
    await connect("My <b>agent</b>")
    expect(all("dialog, [role=radiogroup]")).toEqual([])
    expect(document.activeElement).toBe(labelled("Message"))
    expect(region().querySelector(".source")!.textContent).toBe("Your agent · My <b>agent</b>")
    expect(region().textContent).not.toContain("scripted")
    expect(all("blockquote")).toEqual([])
    expect(button("Run")).toHaveProperty("disabled", true)
    fill(labelled("Message")!, "Fix the test.")
    press("Run")
    await shows(() => expect(bridge.local.requests).toMatchObject([{ prompt: "Fix the test." }]))
    expect(one("blockquote").textContent).toBe("Fix the test.")
    fill(labelled("Message")!, "And the next one.")
    expect(one("blockquote").textContent).toBe("Fix the test.")
  })

  it("goes back to the demo on Disconnect, with nothing of the agent left", async () => {
    await connect()
    fill(labelled("Message")!, "Go.")
    press("Run")
    press("Disconnect")
    expect(region().dataset.state).toBe("idle")
    expect(region().textContent).toContain(copy.demo.label)
    expect(one("blockquote").textContent).toBe("First.")
    expect(button("Connect your agent")).toBeDefined()
    expect(alerts()).toEqual([])
  })

  it("says once that a run lost its connection, and still shows whose run it was", async () => {
    await connect()
    fill(labelled("Message")!, "Go.")
    press("Run")
    await shows(() => expect(page.state().run.started).toBe(true))
    bridge.local.say({ type: "failed", code: "bridge_lost", retryable: false })
    bridge.lose()
    await shows(() => expect(one("[role=radiogroup]")).toBeDefined())
    expect(region().dataset.state).toBe("failed")
    expect(alerts()).toEqual([["bridge_lost", copy.failures.bridge_lost]])
    expect(region().querySelector(".source")!.textContent).toBe("Your agent")
    // The next run is the demo's, so it is not that run again.
    expect(button("Run")).toBeDefined()
    expect(button("Run again")).toBeUndefined()
  })

  it("says once that an idle connection closed, and focus goes to the way back", async () => {
    await connect()
    bridge.lose()
    await shows(() => expect(alerts()).toEqual([["bridge_lost", copy.failures.bridge_lost]]))
    expect(region().dataset.state).toBe("idle")
    expect(document.activeElement).toBe(button(copy.actions.connectOpen))
    press("Run")
    expect(alerts()).toEqual([])
  })
})
