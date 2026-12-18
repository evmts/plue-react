import { connectionError, outputKey, reference, sources } from "./flow.mjs"
import { esc, icon } from "./icons.mjs"

export function bindings(flow, step, nodes) {
  const prior = sources(flow, step)
  if (!prior.length) return ""
  return `<div class="bindings">
    <strong>Insert output</strong><small>Click or drag into the prompt</small>
    <div>${prior.map(source => {
      const index = nodes.findIndex(n => n.step === source)
      return `<button draggable="true" data-bind="${index}" title="${esc(source.name)}">${icon("flow", 15)}<span>${esc(source.name)}</span></button>`
    }).join("")}</div>
    <small role="alert"></small></div>`
}

export function highlight(flow, selected, nodes) {
  for (const port of document.querySelectorAll("[data-output], [data-bind]")) {
    const key = outputKey(nodes[port.dataset.output ?? port.dataset.bind].step)
    port.classList.toggle("connected", !!key && !!selected?.text.includes("{{" + key + "}}"))
  }
  const wireLayer = document.querySelector(".wires")
  wireLayer?.querySelectorAll(".connection").forEach(path => path.remove())
  const target = nodes.find(node => node.step === selected)
  if (target && wireLayer) {
    const offset = document.querySelector(".node").offsetWidth / 2
    for (const port of document.querySelectorAll(".port.connected")) {
      const start = nodes[port.dataset.output]
      const x = start.x + offset, end = target.x + offset
      const outer = Math.max(x, end) + 32
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
      path.setAttribute("class", "connection")
      path.setAttribute("d", `M${x} ${start.y+41} C${outer} ${start.y+41} ${outer} ${target.y+18} ${end} ${target.y+18}`)
      wireLayer.append(path)
    }
  }
  const error = document.querySelector(".bindings [role=alert]")
  if (error) error.textContent = connectionError(flow, selected) ?? ""
}

export function connect(current, checkpoint, update, notify) {
  let source, hover
  const field = "#inspector textarea[data-field=text]"
  function insert(index, node) {
    const { flow, selected, nodes } = current()
    const from = nodes[index].step
    const to = node ? nodes[node.dataset.node].step : selected
    if (!sources(flow, to).includes(from)) return notify("Choose a later block on the same path.")
    const input = document.querySelector(field)
    const start = node ? to.text.length : input.selectionStart
    const end = node ? start : input.selectionEnd
    const space = node && start && !/\s$/.test(to.text) ? " " : ""
    checkpoint()
    const token = space + reference(flow, from)
    to.text = to.text.slice(0, start) + token + to.text.slice(end)
    update(to)
    const editor = document.querySelector(field)
    editor.focus()
    editor.setSelectionRange(start + token.length, start + token.length)
  }
  document.addEventListener("click", e => {
    const bind = e.target.closest("[data-bind]")
    if (bind) insert(bind.dataset.bind)
    const port = e.target.closest("[data-output]")
    if (port) {
      if (current().selected) insert(port.dataset.output)
      else notify("Select a later block or drag this output onto it.")
    }
  })
  document.addEventListener("dragstart", e => {
    const el = e.target.closest("[data-output], [data-bind]")
    if (!el) return
    source = el.dataset.output ?? el.dataset.bind
    e.dataTransfer.setData("application/x-smithers-output", source)
    e.dataTransfer.effectAllowed = "copy"
  })
  function reset() {
    hover?.classList.remove("drop")
    hover = source = undefined
  }
  document.addEventListener("dragend", reset)
  document.addEventListener("dragover", e => {
    if (source === undefined) return
    hover?.classList.remove("drop")
    hover = e.target.closest(field + ",[data-node]")
    if (!hover) return
    e.preventDefault()
    hover.classList.add("drop")
    e.dataTransfer.dropEffect = "copy"
  })
  document.addEventListener("drop", e => {
    if (source === undefined) return
    e.preventDefault()
    const node = e.target.closest("[data-node]")
    if (node || e.target.matches(field)) insert(source, node)
    reset()
  })
}
