import { BrowserHost } from "@effect/ui/html"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Api from "./Api.ts"
import { App, CommandsLayer } from "./App.ts"
import "@smthrs/ui/design.css"
import "./styles.css"
import { themeCss } from "@smthrs/ui-styleguide"

const root = document.getElementById("root")
if (root === null) throw new Error("Missing #root")

// The Smithers theme tokens (light and dark); the debugger's own sheet only lays out.
const theme = document.createElement("style")
theme.textContent = themeCss()
document.head.prepend(theme)

const Main = BrowserHost.mount(App, {}, root).pipe(
  Layer.provide(CommandsLayer),
  Layer.provide(Api.layerHttp)
)

Layer.launch(Main).pipe(Effect.runFork)
