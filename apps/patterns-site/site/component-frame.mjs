// The folded frame a component uses on the canvas, and its library tiles.
// Expansion is view state: it never enters the draft or the history.
import { listComponents, matches, publishedKey } from "./component-ops.mjs"
import { instantiate, isSlot } from "./components.mjs"
import { esc, icon } from "./icons.mjs"
import { summarize, summaryWidth } from "./component-summary.mjs"
import { children } from "./subflow-editor.mjs"
import { isSubflowRef, parseReference } from "./subflows.mjs"

const open = new WeakSet()
export const isOpen = step => open.has(step)
export const toggle = step => open.has(step) ? open.delete(step) : open.add(step)

// Shape and label carry the type together, so color is never the only cue.
const marks = {
  Number: '<path d="M2 2h8v8H2z"/>', Boolean: '<path d="m6 1 5 5-5 5-5-5z"/>', Verdict: '<path d="m6 1 5 5-5 5-5-5z"/>',
  List: '<path d="M1 2h10M1 6h10M1 10h10"/>', JSON: '<path d="M4 1Q2 1 2 4T1 6q1 0 1 2t2 3M8 1q2 0 2 3t1 2q-1 0-1 2t-2 3"/>',
  PullRequest: '<path d="M3 1v10M9 11V5q0-2-3-2"/>'
}
export const mark = type => `<svg class="type-mark" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">${marks[type] ?? '<circle cx="6" cy="6" r="4"/>'}</svg>`

function shape(w, h) {
  const r = w - 12, b = h - 1
  const top = "H27c6 0 6 7 12 7h17c6 0 6-7 12-7H84c6 0 6 7 12 7h17c6 0 6-7 12-7"
  return `<svg class="shape component-shape" width="${w}" height="${h + 9}" aria-hidden="true">
    <path class="component-back" d="M18 -4H${r - 4}L${w + 4} 13V${b - 16}q0 11-11 11"/>
    <path d="M12 1${top}H${r - 7}L${w - 1} 19V${b - 11}q0 11-11 11H68c-6 0-6 7-12 7H39c-6 0-6-7-12-7H12Q1 ${b} 1 ${b - 11}V12Q1 1 12 1Z"/>
    <path class="component-fold" d="M${r - 7} 1v11q0 7 7 7H${w - 1}M8 14V${b - 14}"/>
  </svg>`
}

export function facts(child, { settings, slots }) {
  const { component: meta } = child
  const values = meta.settings.flatMap(setting => {
    const value = Object.hasOwn(settings, setting.key) ? settings[setting.key] : setting.default
    if (setting.type === "paths") return `${value.length} ${setting.label.toLowerCase()}`
    if (setting.type === "number") return `${setting.label} ${value}`
    if (setting.type === "choice") return `${setting.label}: ${setting.options.find(option => option.value === value)?.label ?? value}`
    return []
  })
  const filled = meta.slots.flatMap(slot => {
    const count = (slots[slot.key] ?? slot.steps).length
    return count ? `${count} ${slot.label.toLowerCase()}` : []
  })
  return [...values, ...filled]
}

export function outputs(child) {
  return child.component.outputs.map(({ key, label, type }) =>
    `<button class="port component-pin" draggable="true" data-component-out="${esc(key)}" title="${esc(label)} · ${type}. Choose where this result goes.">${mark(type)}<span>${esc(label)}</span></button>`).join("")
}

// Returns nothing for other blocks and for plain subflows, which keep the
// standard outline.
export function face(step, width) {
  if (!isSubflowRef(step)) return
  let call, child, plain
  try {
    call = parseReference(step)
    child = children.load(call.id)
    if (!child?.component) return
  } catch { return }
  let problem = ""
  try { plain = instantiate(child, call) } catch (error) { problem = error.message }
  const { source, version } = child.component
  const summary = problem || facts(child, call).join(" · ")
  const expanded = open.has(step) && !!plain, compact = width < 200
  let height = 122, w = width, body = "", inputs = ""
  if (expanded) {
    const steps = summarize(plain, compact), named = child.trigger.inputs ?? [], { types } = child.component
    w = summaryWidth(compact)
    height = 76 + steps.height + 52
    body = `<ol class="component-body" aria-label="Steps in ${esc(step.name)}">${steps.html}</ol>`
    if (named.length) inputs = `<span class="component-in" title="${esc(named.map(item => `${item.label} · ${types[item.key]}`).join(", "))}">${
      named.length === 1 ? `<span>${esc(named[0].label)}</span>${mark(types[named[0].key])}` : `${named.length} inputs`}</span>`
  }
  return {
    width: w, height,
    render: ({ id, x, y, attributes }) => `<button class="node green component${compact ? " small" : ""}${expanded ? " expanded" : ""}${problem ? " invalid" : ""}" ${attributes}
        style="left:${x - w / 2}px;top:${y}px;width:${w}px;height:${height}px" aria-label="Edit ${esc(step.name)}. ${esc(summary)}" title="${esc(step.name)}">
        ${shape(w, height)}<span class="glyph">${icon("box", 23)}</span>
        <span class="lines"><b>${esc(step.name)}</b><small>${source === "smithers" ? "Smithers" : "Mine"} · v${version}</small><small class="component-facts">${esc(summary)}</small></span>
      </button>
      <div class="component-frame green${expanded ? " expanded" : ""}" style="left:${x - w / 2}px;top:${y}px;width:${w}px;height:${height}px">
        <button class="component-toggle" data-component-toggle="${id}" aria-expanded="${open.has(step)}" title="${open.has(step) ? "Collapse" : "Expand"} ${esc(step.name)}">${icon("down", 16)}</button>
        ${inputs}${body}<div class="component-pins" data-component-node="${id}">${expanded ? "<b>Outputs</b>" : ""}${outputs(child).replaceAll('draggable="true"', `draggable="true" data-output="${id}"`)}</div>
      </div>`
  }
}

// The inspector heading names the definition. The block's own name is a field.
export function componentLabel(step) {
  if (!isSubflowRef(step)) return ""
  try {
    const child = children.load(parseReference(step).id)
    if (!child?.component) return ""
    const { source, version } = child.component
    return `<div class="component-label green"><span class="glyph">${icon("box", 20)}</span><span>${esc(child.name)}<small>${
      source === "smithers" ? "Smithers" : "Mine"} · v${version}</small></span></div>`
  } catch { return "" }
}

export function shelf(query = "") {
  const items = listComponents(children).filter(item => matches(item, query))
  return ["smithers", "mine"].map(source => {
    const tiles = items.filter(item => item.source === source).map(item =>
      `<button class="tile green component-tile" data-kind="component" data-component="${item.id}" title="${esc(item.description || item.name)}">${icon("box", 19)}<span>${esc(item.name)}</span>${icon("grip", 15)}</button>`)
    return tiles.length ? `<section><h3>${source === "smithers" ? "Smithers components" : "Mine"}</h3>${tiles.join("")}</section>` : ""
  }).join("")
}

// The connections panel lists each output of an earlier component by name.
export function componentKey(step, name) {
  const child = children.load(parseReference(step).id)
  return child?.component ? publishedKey(step, child, name) : undefined
}
export function componentBindings(prior, nodes) {
  return prior.filter(isSubflowRef).flatMap(step => {
    const child = children.load(parseReference(step).id), index = nodes.findIndex(node => node.step === step)
    return (child?.component?.outputs ?? []).map(({ key, label, type }) =>
      `<button draggable="true" data-bind="${index}" data-component-out="${esc(key)}" title="${esc(step.name)} · ${esc(label)}">${mark(type)}<span>${esc(label)}</span></button>`)
  }).join("")
}
