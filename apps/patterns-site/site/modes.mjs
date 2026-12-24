// Build, Debug, Compare and Cache look at one flow through one canvas.
import { mountCache } from "./cache-view.mjs"
import { mountCompare } from "./compare-view.mjs"
import { mountDebug } from "./debug-view.mjs"
import { esc, icon } from "./icons.mjs"
import { createDebug } from "./run-trace.mjs"

const tabs = [["build", "Build", "blocks"], ["debug", "Debug", "play"], ["compare", "Compare", "parallel"], ["cache", "Cache", "box"]]

export const duration = ms => ms === undefined || ms === null ? "Not recorded" : ms < 1000 ? Math.round(ms) + " ms"
  : ms < 60000 ? (ms / 1000).toFixed(1) + " s" : Math.floor(ms / 60000) + " min " + Math.round(ms % 60000 / 1000) + " s"
export const count = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many)
export const row = (label, value) => `<div class="fact"><span>${esc(label)}</span><b>${esc(value)}</b></div>`

// Replaces a region only when it changed, and keeps the person's place in it.
const drawn = new WeakMap()
export function swap(el, html) {
  if (drawn.get(el) === html) return
  const key = el.contains(document.activeElement) ? document.activeElement.dataset.key : undefined
  const top = el.scrollTop
  el.innerHTML = html
  drawn.set(el, html)
  el.scrollTop = top
  if (key) (el.querySelector(`[data-key="${CSS.escape(key)}"]`) ?? el.querySelector("button"))?.focus({ preventScroll: true })
}

export function mountModes(ctx) {
  const { canvas, studio } = ctx
  const debug = createDebug(), narrow = matchMedia("(max-width: 850px)")
  const nav = document.createElement("nav")
  nav.id = "modes"
  nav.className = "modes"
  nav.setAttribute("aria-label", "Workspace")
  nav.innerHTML = tabs.map(([id, label, glyph]) =>
    `<button data-workspace="${id}" aria-pressed="${id === "build"}">${icon(glyph, 15)}<span>${label}</span></button>`).join("")
  document.querySelector("#top .history").before(nav)

  const surface = document.createElement("section")
  surface.id = "mode-view"
  surface.hidden = true
  const timeline = document.createElement("div")
  timeline.id = "timeline"
  timeline.hidden = true
  canvas.append(surface, timeline)
  const panel = document.createElement("aside")
  panel.id = "mode-panel"
  panel.hidden = true
  studio.append(panel)
  // The canvas pans, zooms and accepts drops. These surfaces scroll and select.
  for (const el of [surface, timeline]) {
    for (const type of ["wheel", "pointerdown", "contextmenu"]) el.addEventListener(type, event => event.stopPropagation())
  }

  let mode = "build", opener = null
  const shell = { ctx, debug, surface, timeline, panel, narrow, setMode, showPanel, closePanel, get mode() { return mode } }
  const views = { debug: mountDebug(shell), compare: mountCompare(shell), cache: mountCache(shell) }
  ctx.showRun = id => views.debug.show(id)

  function setMode(next) {
    if (!views[next] && next !== "build") throw new Error("Choose build, debug, compare or cache.")
    if (next === mode) return
    if (next !== "build" && ctx.blocked()) return ctx.notify("Finish this edit first.")
    // Leaving would hide a docked run, and closing it would stop the run.
    if (document.querySelector("#playback[open]")) return ctx.notify("Close the run first.")
    views[mode]?.leave()
    mode = next
    document.body.dataset.workspace = mode
    ctx.select(null)
    for (const button of nav.children) button.setAttribute("aria-pressed", String(button.dataset.workspace === mode))
    surface.hidden = mode !== "compare" && mode !== "cache"
    surface.setAttribute("aria-label", mode === "cache" ? "Cache activity" : "Compare versions")
    panel.hidden = mode === "build"
    panel.classList.remove("open")
    panel.setAttribute("aria-label", { debug: "Run details", compare: "Changed steps", cache: "Cache evidence" }[mode] ?? "Details")
    timeline.hidden = mode !== "debug"
    views[mode]?.enter()
    ctx.paint()
    ctx.fit()
  }
  nav.onclick = event => {
    const button = event.target.closest("[data-workspace]")
    if (button) setMode(button.dataset.workspace)
  }

  // On a narrow screen the details open as a sheet over the canvas.
  function showPanel() {
    if (!narrow.matches || panel.classList.contains("open")) return
    opener = document.activeElement
    panel.classList.add("open")
    panel.querySelector("[data-close-panel]")?.focus({ preventScroll: true })
  }
  function closePanel() {
    if (!panel.classList.contains("open")) return false
    panel.classList.remove("open")
    const key = opener?.dataset?.key
    const target = opener?.isConnected ? opener : key && document.querySelector(`[data-key="${CSS.escape(key)}"]`)
    target?.focus?.({ preventScroll: true })
    return true
  }
  panel.addEventListener("click", event => { if (event.target.closest("[data-close-panel]")) closePanel() })
  document.addEventListener("keydown", event => {
    if (mode === "build" || document.querySelector("dialog:modal")) return
    const playback = document.querySelector("#playback[open]")
    if (event.key === "Escape") {
      if (playback) playback.close()
      else if (!closePanel()) return
      event.preventDefault()
      event.stopImmediatePropagation()
    } else if (event.key === "Delete" || event.key === "Backspace") {
      // Nothing outside Build edits the flow.
      if (!event.target.matches("input,textarea,select")) event.stopImmediatePropagation()
    }
  }, true)

  return {
    debug, setMode, get mode() { return mode },
    // Called after the canvas is drawn again.
    painted: () => views[mode]?.painted?.(),
    summary: () => ({ mode, ...(mode === "debug" ? { debug: views.debug.state() } : mode === "compare" ? { compare: views.compare.state() }
      : mode === "cache" ? { cache: views.cache.state() } : {}) }),
    // The agent sees and drives what the person sees. It cannot promote a
    // version, read an imported file or open a run the person kept private.
    async command(args) {
      const { action } = args
      if (action === "set_mode") { setMode(args.mode); await views[mode]?.ready?.(); return }
      if (action === "state") return
      if (["set_baseline", "set_candidate", "review_promotion"].includes(action)) { setMode("compare"); return views.compare.command(args) }
      if (["show_evidence", "point_at_evidence"].includes(action)) return views.cache.command(args)
      setMode("debug")
      return views.debug.command(args)
    }
  }
}
