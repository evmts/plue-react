import * as Effect from "effect/Effect"
import { createRoot } from "react-dom/client"
import "../../src/styles/fonts.css"
import "../../src/styles/page.css"
import { App } from "../../src/ui/App.tsx"
import { takeLink } from "../../src/ui/link.ts"
import { make } from "../../src/ui/page.ts"
import { manualBridge, manualRunner } from "./runners.ts"

/** The page itself on runners that `page.browser.ts` drives, so a check can hold any state still. */
const fixture = { demo: manualRunner("demo"), bridge: manualBridge() }
export type Fixture = typeof fixture

const examples = [
  { id: "one", title: "Typed answer", prompt: "Read this order as data: two flat whites and a croissant, for Ana." },
  { id: "two", title: "Tool call", prompt: "Which day is the launch? The notes are in notes/launch.md." },
  { id: "three", title: "Failed call", prompt: "Which port does the server use? The settings are in config/server.json." }
] as const

Effect.runFork(Effect.scoped(Effect.gen(function*() {
  const page = yield* make({ demo: fixture.demo.runner, connect: fixture.bridge.connect, examples })
  const linked = takeLink(window)
  if (linked !== null) page.open(linked)
  Object.assign(window, { fixture })
  createRoot(document.getElementById("root")!).render(<App page={page} />)
  yield* Effect.never
})))
