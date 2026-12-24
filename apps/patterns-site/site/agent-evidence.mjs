// Cache evidence a connected agent supplied, and where it points in it. This
// module never receives an imported file, so no answer or error can carry one.
import { readEvidence, withGraph } from "./cache-evidence.mjs"

export const maxShared = 256_000
const maxRuns = 10, maxSteps = 100, maxAnswer = 16_000, maxMessage = 120
const still = matchMedia("(prefers-reduced-motion: reduce)")

export function createAgentEvidence() {
  let runs = [], point = null

  function supplied(value, name) {
    if (typeof value !== "string") throw new Error(`Provide ${name} as JSON or JSONL text.`)
    return value
  }

  return {
    runs: () => runs,
    point: () => point,
    clearPoint() { point = null },
    /** Reads supplied text and returns the runs to add. Changes nothing. */
    read({ evidence, graph, title }) {
      supplied(evidence, "evidence")
      if (graph !== undefined) supplied(graph, "graph")
      if (new TextEncoder().encode(evidence + (graph ?? "")).length > maxShared) throw new Error("This evidence is larger than 256 KB. Show a smaller run.")
      if (title !== undefined && (typeof title !== "string" || !title.trim() || title.length > 60)) throw new Error("Use a title of 1 to 60 characters.")
      const found = readEvidence(evidence, title?.trim() ?? "Shared evidence")
      if (!found.runs.length) throw new Error("This evidence has no run. Send a build report or run log as evidence, and its graph as graph.")
      const graphs = graph === undefined ? found.graphs : readEvidence(graph).graphs
      if (graph !== undefined && !graphs.length) throw new Error("This graph lists no targets.")
      return found.runs.slice(-maxRuns).map(run => {
        const drawn = withGraph(run, graphs)
        if (graph !== undefined && !drawn.graph) throw new Error("This graph does not cover every target in the evidence.")
        // The same file imported by the person must stay a separate, private run.
        return { ...drawn, id: "agent-" + run.id, agent: true }
      })
    },
    add(next) {
      const ids = new Set(next.map(run => run.id))
      runs = [...runs.filter(run => !ids.has(run.id)), ...next].slice(-maxRuns)
      point = null
    },
    /** Finds the target in supplied evidence only. Changes nothing. */
    find({ evidenceId, stepId, message }) {
      if (stepId === null) return null
      const run = evidenceId === undefined ? runs.at(-1) : runs.find(item => item.id === evidenceId)
      if (!run) throw new Error("Show evidence first, then use an evidenceId it returned.")
      const node = run.nodes.find(item => item.id === stepId)
      if (!node) throw new Error("Choose a stepId from the evidence you showed.")
      if (message !== undefined && typeof message !== "string") throw new Error("Provide message as text.")
      return { run: run.id, kind: run.kind, step: node.id, label: node.label, message: (message ?? "").trim().slice(0, maxMessage) }
    },
    pointAt(next) { point = next },
    /** What the agent supplied, never what the person imported or selected. */
    state() {
      const run = runs.find(item => item.id === point?.run) ?? runs.at(-1)
      const steps = []
      let size = 0
      for (const { id, label, state } of run?.nodes.slice(0, maxSteps) ?? []) {
        const step = { stepId: id, label, state }
        size += JSON.stringify(step).length
        if (size > maxAnswer) break
        steps.push(step)
      }
      return {
        evidence: runs.map(({ id, title, name, kind, counts, nodes }) =>
          ({ evidenceId: id, title: title.slice(0, 120), name, kind, counts, stepCount: nodes.length })),
        ...(run ? { evidenceId: run.id, steps } : {}),
        pointingAt: point && { evidenceId: point.run, stepId: point.step }
      }
    }
  }
}

/** Draws the emerald pointer and its explanation inside the cache graph. */
export function evidencePointer(canvas, onRelease, mayPoint) {
  const layer = document.createElement("div")
  layer.className = "evidence-layer"
  layer.setAttribute("aria-hidden", "true")
  layer.innerHTML = `<div class="agent-ring"></div><div class="agent-pointer"><svg width="28" height="30" viewBox="0 0 20 22"><path d="M18 20 2.5 14.6 9 11.2 12.4 4.6Z"/></svg><b>Agent</b></div><p></p><i></i>`
  const [ring, pointer, label, area] = layer.children
  const spoken = document.createElement("span")
  spoken.className = "evidence-status"
  spoken.setAttribute("role", "status")
  canvas.append(spoken)
  let last = null

  // Takeover and a lost connection both redraw this bar. Either one ends the pointing.
  const bar = canvas.querySelector("#agent-activity")
  const activity = bar.querySelector("[role=status]")
  new MutationObserver(() => {
    if (bar.hidden || !mayPoint()) onRelease()
    // The bar names the tool. In this view, say what the agent is doing.
    if (document.body.dataset.workspace === "cache" && activity.textContent === "Agent · inspect workflow") activity.textContent = "Agent · Viewing cache"
  })
    .observe(bar, { attributes: true, childList: true, characterData: true, subtree: true })

  // Place the explanation where it hides the least of the graph.
  function place(node, nodes, room) {
    const x = node.offsetLeft, y = node.offsetTop, w = node.offsetWidth, h = node.offsetHeight
    const lw = label.offsetWidth, lh = label.offsetHeight
    const others = nodes.filter(el => el !== node).map(el => [el.offsetLeft, el.offsetTop, el.offsetLeft + el.offsetWidth, el.offsetTop + el.offsetHeight])
    const hidden = ([l, t]) => others.reduce((sum, [a, b, c, d]) =>
      sum + Math.max(0, Math.min(c, l + lw) - Math.max(a, l)) * Math.max(0, Math.min(d, t + lh) - Math.max(b, t)), 0)
    const spots = [[x, y + h + 12], [x + w + 14, y + (h - lh) / 2], [x + 74, y - 12 - lh]]
    // Beside or above only when the step and the explanation fit the view together.
    return spots.filter(([l], i) => !i || l + lw - x + 36 <= room).reduce((best, spot) => hidden(spot) < hidden(best) ? spot : best)
  }

  return {
    /** Called after each render, which replaces the graph. `arrived` marks a new target. */
    draw(surface, point, arrived) {
      const graph = surface.querySelector(".cache-graph > div")
      const node = point && surface.querySelector(`[data-key="${CSS.escape("step-" + point.step)}"]`)
      const words = point ? `Agent · ${point.label}${point.message ? " · " + point.message : ""}` : ""
      if (spoken.textContent !== words) spoken.textContent = words
      if (!graph || !node) {
        layer.remove()
        graph?.style.removeProperty("margin")
        last = null
        return
      }
      if (layer.parentElement !== graph) graph.append(layer)
      label.textContent = point.message
      label.hidden = !point.message
      const x = node.offsetLeft, y = node.offsetTop, w = node.offsetWidth, h = node.offsetHeight
      Object.assign(ring.style, { left: x + "px", top: y + "px", width: w + "px", height: h + "px" })
      const tip = `${x + 16}px ${y - 1}px`
      pointer.style.translate = tip
      let left = x - 12, top = y - 40, right = x + w + 10, bottom = y + h + 10
      if (point.message) {
        const [lx, ly] = place(node, [...graph.querySelectorAll(".cache-node")], graph.parentElement.clientWidth)
        Object.assign(label.style, { left: lx + "px", top: ly + "px" })
        left = Math.min(left, lx); top = Math.min(top, ly); right = Math.max(right, lx + label.offsetWidth); bottom = Math.max(bottom, ly + label.offsetHeight)
      }
      // The marks are out of flow. Reserve room past each edge, or the scroll area clips them.
      graph.style.margin = `${Math.max(0, -top)}px 0 ${Math.max(0, bottom - graph.offsetHeight)}px ${Math.max(0, -left)}px`
      if (!arrived) return
      Object.assign(area.style, { left: left + "px", top: top + "px", width: right - left + "px", height: bottom - top + "px" })
      area.scrollIntoView({ block: "nearest", inline: "nearest", behavior: still.matches ? "auto" : "smooth" })
      if (last?.run === point.run && last.tip !== tip && !still.matches) {
        pointer.animate([{ translate: last.tip }, { translate: tip }], { duration: 240, easing: "cubic-bezier(.2,.7,.2,1)" })
      }
      last = { run: point.run, tip }
    }
  }
}
