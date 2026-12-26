/** A small project an agent edits step by step: watch it live in every tab, reload in the middle, go back to any step. */
import { BrowserEngine, TabChannel } from "@smthrs/platform-browser"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Stream from "effect/Stream"
import { Task } from "../bench/app/flows.ts"
import * as Tabs from "../src/Tabs.ts"

const parameters = new URLSearchParams(location.search)
const name = `port-4414-${parameters.get("trial")}`
const steps = Number(parameters.get("steps"))
const runtime = ManagedRuntime.make(Layer.merge(
  BrowserEngine.layer({ name, worker: () => new Worker(`/worker-workspace.js${location.search}`, { type: "module" }) }),
  Tabs.layer({ name }).pipe(Layer.provide(TabChannel.layer))
))

const element = <K extends keyof HTMLElementTagNameMap>(tag: K, properties: Partial<HTMLElementTagNameMap[K]>, ...children: ReadonlyArray<Node>) => {
  const made = Object.assign(document.createElement(tag), properties)
  made.append(...children)
  return made
}
document.documentElement.lang = "en"
document.title = "Workspace demo"
document.head.append(element("style", {
  textContent: `:root { color-scheme: light dark; font: 1rem/1.5 system-ui, sans-serif }
body { margin: 0 auto; padding: 1.5rem; max-width: 70rem }
main { display: grid; grid-template-columns: minmax(16rem, 1fr) 2fr; gap: 1.5rem }
@media (max-width: 45rem) { main { grid-template-columns: minmax(0, 1fr) } }
h1 { font-size: 1.5rem } h2 { font-size: 1.1rem }
ol, ul { padding: 0; list-style: none; max-height: 24rem; overflow: auto }
li { display: flex; justify-content: space-between; gap: .5rem; padding: .15rem }
button { font: inherit; min-height: 1.75rem } button[aria-pressed=true] { font-weight: bold }
pre { overflow: auto; padding: 1rem; border: 1px solid; min-height: 20rem }`
}))
const status = element("p", { role: "status", textContent: "Opening the project…" })
const agent = element("button", { type: "button", textContent: `Let the agent make ${steps} edits`, disabled: true })
const list = element("ul", {})
const history = element("ol", {})
const heading = element("h2", { textContent: "No file chosen" })
const content = element("pre", { tabIndex: 0 })
content.setAttribute("aria-label", "File content")
document.body.append(
  element("h1", { textContent: "A project an agent is editing" }),
  element("p", {
    textContent: "Open this page in a second tab, or reload it in the middle: every edit lands once, and both tabs show it."
  }),
  agent,
  status,
  element(
    "main",
    {},
    element("div", {}, element("h2", { textContent: "Files" }), list, element("h2", { textContent: "History" }), history),
    element("section", {}, heading, content)
  )
)

const program = Effect.gen(function*() {
  const engine = yield* BrowserEngine.BrowserEngine
  const tab = yield* Tabs.WorkspaceTab
  let chosen = "/repo/CHANGELOG.md"
  const show = Effect.gen(function*() {
    const names = (yield* tab.files.readDirectory("/repo", { recursive: true })).toSorted()
    const buttons: Array<HTMLLIElement> = []
    for (const name of names) {
      if ((yield* tab.files.stat(`/repo/${name}`)).type !== "File") continue
      const button = element("button", { type: "button", textContent: name })
      button.ariaPressed = String(chosen === `/repo/${name}`)
      button.onclick = () => {
        chosen = `/repo/${name}`
        void runtime.runPromise(show)
      }
      buttons.push(element("li", {}, button))
    }
    const focused = document.activeElement?.textContent
    list.replaceChildren(...buttons)
    if (focused) for (const button of list.querySelectorAll("button")) if (button.textContent === focused) button.focus()
    heading.textContent = chosen
    content.textContent = yield* tab.files.readFileString(chosen).pipe(
      Effect.catch(() => Effect.succeed("This file is not in the project now."))
    )
    const commits = (yield* tab.log(0)).filter(({ label }) => label === "files" || label.startsWith("rewind"))
    history.replaceChildren(...commits.toReversed().map(({ changes, label, seq }) => {
      const back = element("button", { type: "button", textContent: "Go back to here" })
      back.setAttribute("aria-label", `Go back to change ${seq}`)
      back.onclick = () => void runtime.runPromise(tab.rewind(seq))
      return element("li", {}, element("span", { textContent: `${seq}: ${label === "files" ? "agent" : label}, ${changes.length} files` }), back)
    }))
  }).pipe(Effect.orDie)
  yield* Effect.forkScoped(Stream.runForEach(tab.commits, ({ changes, label }) => {
    status.textContent = `${label === "files" ? "The agent" : "A person"} changed ${changes.map(([, path]) => path).slice(0, 3).join(", ")}.`
    return show
  }))
  yield* show
  status.textContent = "Ready."
  agent.disabled = false
  agent.onclick = () => {
    agent.disabled = true
    void runtime.runPromise(engine.start(Task, { executionId: "run", payload: { steps } }))
  }
  return yield* Effect.never
})
runtime.runFork(Effect.scoped(program))
