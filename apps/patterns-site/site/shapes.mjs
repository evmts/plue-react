// Outlines that tell the control blocks apart at any zoom. Every block that
// joins the main path keeps the same top socket and lower tab.
import { isFramed } from "./controls.mjs"
import { esc, icon } from "./icons.mjs"

export const blockHeight = 82
const socket = "H27c6 0 6 7 12 7h17c6 0 6-7 12-7", tab = "H68c-6 0-6 7-12 7H39c-6 0-6-7-12-7"
const svg = (w, h, content, css = "") =>
  `<svg class="shape${css}" width="${w}" height="${h + 9}" aria-hidden="true">${content}</svg>`

const edges = {
  square: (w, b) => [`H${w - 12}Q${w - 1} 1 ${w - 1} 12V${b - 11}Q${w - 1} ${b} ${w - 12} ${b}`, `H12Q1 ${b} 1 ${b - 11}V12Q1 1 12 1Z`],
  round: (w, b) => [`H${w - 41}a40 40 0 0 1 0 ${b - 1}`, `H12Q1 ${b} 1 ${b - 11}V12Q1 1 12 1Z`],
  opposed: (w, b) => [`H${w - 20}L${w - 1} ${(b + 1) / 2}L${w - 20} ${b}`, `H22L1 ${(b + 1) / 2}L12 1Z`],
  pocket: (w, b) => [`H${w - 12}Q${w - 1} 1 ${w - 1} 12V${b - 32}q0 6-6 6h-8q-6 0-6 6V${b - 6}q0 6-6 6`, `H12Q1 ${b} 1 ${b - 11}V12Q1 1 12 1Z`]
}
const styles = { approve: "round", timeout: "round", debate: "opposed", catch: "pocket" }

// Fine marks inside the outline. They repeat a fact the caption also states.
const details = {
  approve: w => `<path class="shape-line" d="M${w - 41} 6a35 35 0 0 1 0 70"/>`,
  timeout: w => `<path class="shape-line" d="M${w - 41} 6v5m35 30h-5m-30 35v-5M${w - 41} 41V21m0 20 12 8"/>`,
  race: w => `<path class="shape-fill" d="${Array.from({ length: 16 }, (_, i) => i % 4 === 1 || i % 4 === 2 ? "" :
    `M${w - 14 + (i % 4 ? 6 : 0)} ${10 + Math.floor(i / 2) * 8}h6v8h-6z`).join("")}"/>`,
  quorum: (w, step) => `<path class="shape-line" d="${step.lists.map((_, i) => {
    const size = (w - 90) / step.lists.length
    return i < Number(step.need) ? `M${78 + i * size} 76h${size - 5}` : ""
  }).join("")}"/><path class="shape-line faint" d="${step.lists.map((_, i) => {
    const size = (w - 90) / step.lists.length
    return i >= Number(step.need) ? `M${78 + i * size} 76h${size - 5}` : ""
  }).join("")}"/>`
}

export function outline(step, w, h = blockHeight) {
  const b = h - 1
  if (step.kind === "memory") {
    const r = w - 1
    return svg(w, h, `<path d="M1 13C1-3 ${r}-3 ${r} 13V${b - 12}C${r} ${b + 4} 1 ${b + 4} 1 ${b - 12}Z"/><path class="shape-line" d="M1 13C1 27 ${r} 27 ${r} 13"/>`)
  }
  if (step.kind === "optimizer") {
    const c = w / 2
    return svg(w, h, `<path d="M12 1${socket}H${c - 9}l9 9 9-9H${w - 12}Q${w - 1} 1 ${w - 1} 12V${b - 11}Q${w - 1} ${b} ${w - 12} ${b}H${c + 9}l-9-9-9 9${tab}H12Q1 ${b} 1 ${b - 11}V12Q1 1 12 1Z"/>`)
  }
  const [right, left] = edges[styles[step.kind] ?? "square"](w, b)
  return svg(w, h, `<path d="M12 1${socket}${right}${tab}${left}"/>${details[step.kind]?.(w, step) ?? ""}`)
}

// One outline encloses a whole body. Map stacks it, Retry returns through it.
export function frame(step, w, h) {
  const r = w - 12, b = h - 1
  const path = `M12 1${socket}H${r}q11 0 11 11V70q0 11-11 11H33q-12 0-12 12V${b - 49}q0 11 12 11H${r}q11 0 11 11V${b - 11}q0 11-11 11${tab}H12q-11 0-11-11V12Q1 1 12 1Z`
  const extra = step.kind === "map" ? `<path class="shape-stack" d="M${r + 3}-5q14 0 14 14v52M${r + 9}-10q14 0 14 14v52"/>`
    : step.kind === "retry" ? `<path class="shape-line" d="M${w - 4} ${b - 38}V${Math.min(b - 60, 124)}q0-12-12-12h-18m7-7-7 7 7 7"/>` : ""
  return svg(w, h, extra + `<path d="${path}"/>`, " loop-shape")
}

const shownChecks = 4
export const bodyHeight = step => step.kind === "suite"
  ? blockHeight + 10 + 27 * (Math.min(step.checks.length, shownChecks) + (step.checks.length > shownChecks ? 1 : 0)) : blockHeight

// Rows are separate controls on top of the suite, so each one can be dragged.
export function suiteRows(step, id, left, top, w, creator) {
  const tag = creator ? "span" : "button"
  const rows = step.checks.slice(0, shownChecks).map((check, i) =>
    `<${tag} class="check-row rose" ${creator ? "" : `draggable="true" data-check="${i}" data-suite="${id}" title="${esc(check.name)} · Drag to reorder"`}
      style="left:${left + 12}px;top:${top + 78 + i * 27}px;width:${w - 24}px">${icon("check-" + check.kind, 14)}<span>${esc(check.name)}</span>${
      check.required ? "" : "<small>Optional</small>"}${creator ? "" : icon("grip", 12)}</${tag}>`)
  const more = step.checks.length - shownChecks
  if (more > 0) rows.push(`<${tag} class="check-row more rose" ${creator ? "" : `data-check="${shownChecks}" data-suite="${id}" title="Show all checks"`}
    style="left:${left + 12}px;top:${top + 78 + shownChecks * 27}px;width:${w - 24}px">+${more} more</${tag}>`)
  return rows.join("")
}

export const framed = step => isFramed(step.kind)
// The path a failure or a timeout takes is drawn as an exception.
export const exceptional = (step, lane) => lane === 1 && ["catch", "timeout"].includes(step.kind)
