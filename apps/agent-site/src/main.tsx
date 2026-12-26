import * as Effect from "effect/Effect"
import { createRoot } from "react-dom/client"
import { connect } from "./bridge/LocalRunner.ts"
import * as DemoRunner from "./demo/DemoRunner.ts"
import { examples } from "./demo/examples.ts"
import "./styles/fonts.css"
import "./styles/page.css"
import { App } from "./ui/App.tsx"
import { takeLink } from "./ui/link.ts"
import { make } from "./ui/page.ts"

const program = Effect.gen(function*() {
  const page = yield* make({ demo: DemoRunner.make(), connect, examples })
  // A link fills the dialog in, on arrival and when it is pasted over an open page. The visitor still presses Connect.
  const follow = () => {
    const linked = takeLink(window)
    if (linked !== null) page.open(linked)
  }
  follow()
  window.addEventListener("hashchange", follow)
  createRoot(document.getElementById("root")!).render(<App page={page} />)
  yield* Effect.never
})

Effect.runFork(Effect.scoped(program))
