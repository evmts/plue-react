// A one-level summary of a component's resolved body. It is read-only and
// reports its own height, because the canvas places the next block below it.
import { caption, lanes, types } from "./flow.mjs"
import { esc, icon } from "./icons.mjs"
import { isSubflowRef } from "./subflows.mjs"

const ROW = 44, BAR = 32, LANE = 44, GAP = 9
export const summaryWidth = compact => compact ? 364 : 520

const look = step => isSubflowRef(step)
  ? { color: "green", glyph: "box", detail: "Component" }
  : { color: types[step.kind].color, glyph: step.kind, detail: caption(step) }
const badge = (glyph, size) => `<span class="glyph">${icon(glyph, size)}</span>`

function laneCard(label, steps) {
  if (!steps.length) return `<li class="summary-lane empty"><span><b>${esc(label)}</b><small>No steps</small></span></li>`
  const [first] = steps, { color, glyph } = look(first)
  const rest = steps.length > 1 ? ` + ${steps.length - 1}` : ""
  // Reviewers usually name both the path and its only step. Say it once.
  const small = first.name === label ? (rest ? `${steps.length} steps` : types[first.kind].label) : first.name + rest
  return `<li class="summary-lane ${color}" title="${esc(`${label}: ${steps.map(step => step.name).join(", ")}`)}">
    ${badge(glyph, 16)}<span><b>${esc(label)}</b><small>${esc(small)}</small></span></li>`
}

function row(step, compact) {
  const { color, glyph, detail } = look(step), { join, close } = types[step.kind]
  if (!step.lists.length) {
    const checks = step.checks ?? [], shown = checks.slice(0, compact ? 1 : 2)
    const chips = shown.map(check => `<i>${esc(check.name)}</i>`).join("") +
      (checks.length > shown.length ? `<i>+${checks.length - shown.length}</i>` : "")
    return { height: ROW, html: `<li class="summary-row ${color}" style="height:${ROW}px" title="${esc(step.name)}">
      ${badge(glyph, 18)}<b>${esc(step.name)}</b>${chips && `<span class="summary-checks">${chips}</span>`}<small>${esc(detail)}</small></li>` }
  }
  const columns = Math.min(step.lists.length, compact ? 2 : 3), lines = Math.ceil(step.lists.length / columns)
  const foot = join ?? close
  // A two-way condition fits on one line beside its paths.
  const inline = step.kind === "branch" && step.lists.length === 2 && !compact
  const height = inline ? LANE : BAR + GAP + lines * LANE + (lines - 1) * GAP + (foot ? GAP + BAR : 0)
  const bar = (glyph, name, text) => `<div class="summary-bar" style="height:${inline ? LANE : BAR}px" title="${esc(name)}">${icon(glyph, 17)}<b>${esc(name)}</b><small>${esc(text)}</small></div>`
  return { height, html: `<li class="summary-fork ${color}${inline ? " inline" : ""}" style="height:${height}px">
    ${bar(glyph, step.name, detail)}
    <ul style="grid-template-columns:repeat(${columns},minmax(0,1fr));grid-auto-rows:${LANE}px">${
      step.lists.map((list, i) => laneCard(lanes(step)[i] ?? `Path ${i + 1}`, list)).join("")}</ul>
    ${foot ? bar(step.kind === "fanout" ? "fanin" : step.kind === "gather" ? "synthesis" : "check", foot,
      step.lists.length > 1 ? `${step.lists.length} inputs` : "") : ""}</li>` }
}

export function summarize(plain, compact = false) {
  const rows = plain.steps.map(step => row(step, compact))
  return {
    height: rows.reduce((sum, item) => sum + item.height, 0) + GAP * Math.max(0, rows.length - 1),
    html: rows.map(item => item.html).join("")
  }
}
