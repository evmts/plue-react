import { connectionError, outputKey, reference, sources, usedKeys, walk } from "./flow.mjs"
import { componentBindings, componentKey } from "./component-frame.mjs"
import { acceptsText } from "./controls.mjs"
import { esc, icon } from "./icons.mjs"

export function bindings(flow, step, nodes) {
  const prior = sources(flow, step)
  if (!prior.length || !acceptsText(step)) return ""
  return `<div class="bindings">
    <strong>Insert output</strong><small>Click or drag into the prompt</small>
    <div>${(flow.trigger.inputs ?? []).map(item =>
      `<button draggable="true" data-bind-key="${esc(item.key)}" title="{{${esc(item.key)}}}">${icon("manual", 15)}<span>${esc(item.label)}</span></button>`
    ).join("")}${prior.map(source => {
      const index = nodes.findIndex(n => n.step === source)
      return `<button draggable="true" data-bind="${index}" title="${esc(source.name)}">${icon("flow", 15)}<span>${esc(source.name)}</span></button>`
    }).join("")}${componentBindings(prior, nodes)}</div>
    <small role="alert"></small></div>`
}

export function highlight(flow, selected, nodes) {
  for (const el of document.querySelectorAll("[data-node]")) {
    const step = nodes[el.dataset.node]?.step
    const broken = !!step && !!connectionError(flow, step)
    el.classList.toggle("invalid", broken)
  }
  const referenced = key => !!key && !!selected?.text.includes("{{" + key + "}}")
  const named = flow.trigger.inputs?.some(item => referenced(item.key))
  for (const port of document.querySelectorAll("[data-output], [data-bind], [data-bind-key]")) {
    const step = nodes[port.dataset.output ?? port.dataset.bind]?.step
    const key = port.dataset.bindKey ?? (port.dataset.componentOut ? componentKey(step, port.dataset.componentOut) : outputKey(step))
    port.classList.toggle("connected", referenced(key) || (port.dataset.output === "0" && !!named))
  }
  const wireLayer = document.querySelector(".wires")
  wireLayer?.querySelectorAll(".connection").forEach(path => path.remove())
  const target = nodes.find(node => node.step === selected)
  if (target && wireLayer) {
    for (const port of document.querySelectorAll(".port.connected")) {
      const start = nodes[port.dataset.output]
      const x = start.x + start.width / 2, end = target.x + target.width / 2
      // A reference may pass an entire loop or several parallel lanes.
      // Follow the outside edge until the target row is clear.
      const via = nodes.filter(node => node.y > start.y && node.y < target.y)
      const outer = Math.max(x, end, ...via.map(node => node.x + node.width / 2)) + 20
      const y = start.y + 41, bottom = target.y + 18
      const path = document.createElementNS("http://www.w3.org/2000/svg", "path")
      path.setAttribute("class", "connection")
      path.setAttribute("d", `M${x} ${y} H${outer-12} q12 0 12 12 V${bottom-12} q0 12 -12 12 H${end}`)
      wireLayer.append(path)
    }
  }
  const error = document.querySelector(".bindings [role=alert]")
  if (error) error.textContent = connectionError(flow, selected) ?? ""
}

export function connect(current, checkpoint, update, notify) {
  let source, hover
  const field = "#inspector textarea[data-field=text]"
  function insert({ output, bind, bindKey, componentOut }, node) {
    const { flow, selected, nodes, publish } = current()
    const from = bindKey ? flow.trigger : nodes[output ?? bind].step
    const to = node ? nodes[node.dataset.node].step : selected
    if (to.kind === "tool" && to.role === "Subflow") return notify("Choose its inputs in the block settings.")
    if (!sources(flow, to).includes(from)) return notify("Choose a later block on the same path.")
    if (!acceptsText(to)) return notify(to.name + " already receives the previous result.")
    const input = document.querySelector(field)
    const start = node ? to.text.length : input.selectionStart
    const end = node ? start : input.selectionEnd
    const before = to.text.slice(0, start), afterText = to.text.slice(end)
    const lead = start > 0 && !/\s$/.test(before) ? " " : ""
    const trail = afterText.length > 0 && !/^\s/.test(afterText) ? " " : ""
    checkpoint()
    const ref = bindKey ? "{{" + bindKey + "}}" : componentOut ? "{{" + publish(from, componentOut) + "}}" : reference(flow, from)
    const token = lead + ref + trail
    to.text = before + token + afterText
    update(to, false)
    const editor = document.querySelector(field)
    editor.focus()
    const caret = start + lead.length + ref.length
    editor.setSelectionRange(caret, caret)
  }
  document.addEventListener("click", e => {
    const bind = e.target.closest("[data-bind], [data-bind-key]")
    if (bind) insert(bind.dataset)
    const port = e.target.closest("[data-output]")
    // A component pin offers its own list of compatible targets.
    if (port && !port.dataset.componentOut) {
      if (current().selected) insert(port.dataset)
      else current().choose(Number(port.dataset.output))
    }
  })
  document.addEventListener("dragstart", e => {
    const el = e.target.closest("[data-output], [data-bind], [data-bind-key]")
    if (!el) return
    source = el.dataset
    e.dataTransfer.setData("application/x-smithers-output", source.bindKey ?? source.output ?? source.bind)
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

// Keep the draft valid even while a key is being replaced in the inspector.
export function addInput(flow) {
  const inputs = flow.trigger.inputs ??= []
  const taken = usedKeys(flow)
  let n = 1
  while (taken.has("input-" + n)) n++
  inputs.push({ key: "input-" + n, label: "Input " + n })
}

export function editInput(flow, el, checkpoint) {
  const field = el.dataset.inputField
  const inputs = flow.trigger.inputs
  const item = inputs[el.closest("[data-input-index]").dataset.inputIndex]
  const value = el.value
  const duplicate = field === "key" && (value === "input" ||
    [...inputs, ...walk(flow.steps)].some(other => other !== item && other.key === value))
  const message = duplicate ? "Choose a unique key." :
    field === "key" && !/^[a-z0-9-]+$/.test(value) ? "Use a–z, 0–9 and hyphens." :
    !value.trim() ? "Enter a label." : ""
  document.querySelector(".named-inputs [role=alert]").textContent = message
  el.setAttribute("aria-invalid", String(!!message))
  if (message) return
  checkpoint(el)
  if (field === "key") {
    for (const step of walk(flow.steps)) {
      step.text = step.text.replaceAll("{{" + item.key + "}}", "{{" + value + "}}")
    }
  }
  item[field] = value
  return true
}
