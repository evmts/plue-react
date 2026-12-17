import { Router } from "@effect/ui"
import { BrowserHost, BrowserRouter } from "@effect/ui/html"
import { Effect, Layer } from "effect"
import { HubClientLive } from "../client/HubClient.ts"
import { ClipboardBrowser } from "../client/PairingCredential.ts"
import { App, AppCommandsLayer } from "./App.ts"
import { tryLoadGhosttySurfaceFactory } from "./GhosttySurface.ts"
import { AppRoute } from "./routes.ts"
import { registerTerminalSurfaceFactory } from "./TerminalMount.ts"
import "./styles.css"

const root = document.getElementById("root")
if (!root) throw new Error("Missing #root mount element")
// index.html ships the landing page as static HTML for crawlers and link previews; the app replaces it.
root.replaceChildren()

// Unregister any lingering legacy PWA service workers so clients never get stuck on old precaches.
if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  void navigator.serviceWorker
    .getRegistrations()
    .then((regs) => Promise.all(regs.map((r) => r.unregister())))
    .catch(() => {})
}

void tryLoadGhosttySurfaceFactory().then((factory) => {
  if (factory) registerTerminalSurfaceFactory(factory)
})

const Main = BrowserHost.mount(App, Router.props(AppRoute), root).pipe(
  Layer.provide(AppCommandsLayer),
  Layer.provide(BrowserRouter.layer({ routes: AppRoute })),
  Layer.provide(Layer.merge(HubClientLive(), ClipboardBrowser)),
)

if (location.pathname === "/ci" || location.pathname === "/ci/") {
  void import("./CiPage.ts").then(({ mountCi }) => mountCi(root))
} else if (location.pathname === "/cloud" || location.pathname === "/cloud/") {
  void import("./CloudPage.ts").then(({ mountCloud }) => mountCloud(root))
} else {
  Layer.launch(Main).pipe(Effect.runFork)
}
