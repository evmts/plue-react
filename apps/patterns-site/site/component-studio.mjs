// Connects components to the studio: instance settings, typed pins, selections
// and the scoped editor. The editor swaps the definition onto the same canvas,
// so blocks, connections, undo and zoom behave as they do in a flow.
import {
  applyConfigureComponent, applyConnectComponent, applyForkComponent, applyInsertComponent, blankComponent, definitionOf, extractComponent,
  finalize, listComponents, newId, nextVersion, publish, upgradeUses, values
} from "./component-ops.mjs"
import { ComponentError, compatible, isSlot, slotBlock, stepType } from "./components.mjs"
import { isOpen, mark, shelf, toggle } from "./component-frame.mjs"
import { boundTo, exposable, exposePanel, instancePanel, interfacePanel, presets } from "./component-panel.mjs"
import { block, isTrigger, readDraft, reference, usedKeys, walk } from "./flow.mjs"
import { esc, icon } from "./icons.mjs"
import { children } from "./subflow-editor.mjs"
import { expandSubflows, isSubflowRef, parseReference, referenceBlock } from "./subflows.mjs"
import { indexNodes } from "./workflow-ops.mjs"

const draftKey = "smithers.flows.component-draft.v1"
// Everything else would act on the whole flow while its component is open.
const editing = new Set(["undo", "redo", "in", "out", "reset", "fit", "after", "wrap", "move", "delete", "duplicate", "extend", "deselect",
  "library", "close-library", "close", "rename"])
const viewing = new Set(["in", "out", "reset", "fit", "deselect", "close"])

export function componentStudio(host) {
  const { canvas, world, inspector, popup, modal, notify, state, checkpoint, sheet } = host
  let scope = null, range = null, picking = null, panelOpen = false

  const bar = document.createElement("div")
  bar.id = "component-bar"
  bar.hidden = true
  const selection = document.createElement("div")
  selection.id = "component-selection"
  selection.hidden = true
  canvas.append(bar, selection)

  const indexOf = step => state().nodes.findIndex(node => node.step === step)
  const alertIn = (root, message, key) => {
    const el = root.querySelector(".component-panel > [role=alert], .component-interface > [role=alert]")
    if (el) el.textContent = message
    for (const input of root.querySelectorAll("[data-set]")) input.setAttribute("aria-invalid", String(!!message && input.dataset.set === key))
  }

  // Instances

  function position(slot) {
    const { flow } = state()
    const owner = indexNodes(flow).find(entry => entry.step.lists.includes(slot.list))
    return owner ? { parentNodeIndex: owner.nodeIndex, laneIndex: owner.step.lists.indexOf(slot.list), index: slot.index } : { index: slot.index }
  }
  function insert(componentId, slot) {
    try {
      const out = applyInsertComponent(state().flow, { componentId, ...position(slot) }, children)
      host.commit(out.flow, out.selectedNodeIndex)
    } catch (error) { report(error) }
  }
  function report(error) {
    if (!["ComponentError", "SubflowError"].includes(error.name) && error.constructor !== Error) throw error
    notify(error.message)
  }

  // Text edits keep the focused field. Structural edits redraw the panel.
  function configure(args, field, focus) {
    const { flow, selected } = state(), index = indexOf(selected)
    let next
    try {
      next = applyConfigureComponent(flow, { nodeIndex: index, ...args }, children).flow
    } catch (error) {
      alertIn(inspector, error.message.replace(/^.* · /, ""), error.field)
      return false
    }
    checkpoint(field)
    selected.text = indexNodes(next)[index].step.text
    alertIn(inspector, "")
    if (focus === undefined) host.touch()
    else {
      const openItems = [...inspector.querySelectorAll("details")].map(el => el.open)
      host.refresh(selected)
      inspector.querySelectorAll("details").forEach((el, i) => { el.open = openItems[i] ?? false })
      inspector.querySelector(focus)?.focus({ preventScroll: true })
    }
    return true
  }
  function current() {
    const { selected } = state(), call = parseReference(selected), { component: meta } = definitionOf(selected, children)
    const setting = key => meta.settings.find(item => item.key === key)
    const slot = key => meta.slots.find(item => item.key === key)
    return {
      call, setting,
      value: key => structuredClone(Object.hasOwn(call.settings, key) ? call.settings[key] : setting(key).default),
      contents: key => structuredClone(call.slots[key] ?? slot(key).steps)
    }
  }
  // A value equal to the default is not an override, so later versions can change it.
  function set(key, value, field, focus) {
    const { setting } = current()
    return configure({ settings: { [key]: JSON.stringify(value) === JSON.stringify(setting(key).default) ? null : value } }, field, focus)
  }

  inspector.addEventListener("input", event => {
    const el = event.target, { set: key, path, slotField, i, part } = el.dataset
    if (key && el.tagName !== "SELECT" && el.type !== "checkbox") set(key, el.value, el)
    if (path) {
      const value = current().value(path)
      value[i][part] = el.value
      if (set(path, value, el) && part === "name") el.closest("details").querySelector("summary span").textContent = el.value
    }
    if (slotField) {
      const steps = current().contents(slotField)
      steps[i][part] = el.value
      if (configure({ slots: { [slotField]: steps } }, el) && part === "name") el.closest("details").querySelector("summary span").textContent = el.value
    }
    if (el.dataset.interface) editInterface(el)
  })
  inspector.addEventListener("change", event => {
    const el = event.target, { set: key, slotAdd, componentInput, expose } = el.dataset
    if (key && (el.tagName === "SELECT" || el.type === "checkbox")) set(key, el.type === "checkbox" ? el.checked : el.value, undefined, `[data-set="${key}"]`)
    if (slotAdd && el.value) {
      const steps = current().contents(slotAdd)
      const item = el.value.startsWith("component:") ? nested(el.value.slice(10)) : presets[el.value]
      if (item) configure({ slots: { [slotAdd]: [...steps, item] } }, undefined, `[data-slot-add="${slotAdd}"]`)
      el.value = ""
    }
    if (componentInput && el.value) bind(componentInput, Number(el.value))
    if (expose) toggleExpose(expose, el)
  })

  // A component in a slot reads the first compatible input of the one around it.
  function nested(id) {
    const { selected } = state(), child = children.load(id), outer = definitionOf(selected, children)
    try {
      const inputs = (child.trigger.inputs ?? []).map(({ key, label }) => {
        const type = child.component.types[key]
        const source = (outer.trigger.inputs ?? []).find(item => compatible(outer.component.types[item.key], type))
        if (!source) throw new ComponentError(`${label} needs ${type}, which this component doesn’t provide.`)
        return [key, source.key]
      })
      return referenceBlock({ id, name: child.name, inputs })
    } catch (error) { alertIn(inspector, error.message) }
  }
  function bind(key, i) {
    const { flow, selected } = state(), target = indexOf(selected)
    const value = values(flow, selected, children)[i]
    if (value.step === flow.trigger && value.key !== "input") {
      const next = readDraft(JSON.stringify(flow)), step = indexNodes(next)[target].step, call = parseReference(step)
      step.text = referenceBlock({ ...call, name: step.name, inputs: new Map([...call.inputs, [key, value.key]]) }).text
      return host.commit(next, target)
    }
    connect(indexOf(value.step), value.output, target, key)
  }
  function connect(sourceNodeIndex, output, targetNodeIndex, input) {
    try {
      const out = applyConnectComponent(state().flow, { sourceNodeIndex, output, targetNodeIndex, input }, children)
      host.commit(out.flow, targetNodeIndex)
    } catch (error) { report(error) }
  }

  // Later blocks that can read this output, with the reason others can't.
  function chooseTarget(source, name) {
    const { flow, nodes } = state(), child = definitionOf(nodes[source].step, children)
    const output = child.component.outputs.find(item => item.key === name)
    const rows = nodes.flatMap(({ step }, index) => {
      if (!index || !values(flow, step, children).some(value => value.step === nodes[source].step)) return []
      if (!isSubflowRef(step)) return [{ index, label: step.name, note: "Instructions", ok: true }]
      const target = children.load(parseReference(step).id)
      return (target?.component ? target.trigger.inputs ?? [] : []).map(({ key, label }) => {
        const type = target.component.types[key]
        return { index, input: key, label: step.name + " · " + label, note: type, ok: compatible(output.type, type) }
      })
    })
    modal(`<div class="heading"><h2>${mark(output.type)}${esc(output.label)}</h2><button data-action="close" title="Close" aria-label="Close">${icon("close")}</button></div>
      <div class="options component-targets">${rows.map((row, i) => `<button class="btn" data-target="${i}" ${row.ok ? "" : "disabled"}>
        <span>${esc(row.label)}</span><small>${row.ok ? esc(row.note) : `Needs ${esc(row.note)}`}</small></button>`).join("")}
        <button class="btn" data-target="new">${icon("plus")}<span>New step with this result</span></button></div>`, "component-picker")
    popup.querySelector(".component-targets").onclick = event => {
      const button = event.target.closest("[data-target]")
      if (!button) return
      popup.close()
      const row = rows[button.dataset.target]
      if (row) return connect(source, name, row.index, row.input)
      const next = readDraft(JSON.stringify(flow)), entry = indexNodes(next)[source]
      const step = block("agent", "Use " + output.label.toLowerCase(), { text: "Use this result." })
      entry.list.splice(entry.indexInList + 1, 0, step)
      const target = indexNodes(next).findIndex(item => item.step === step)
      const out = applyConnectComponent(next, { sourceNodeIndex: source, output: name, targetNodeIndex: target }, children)
      host.commit(out.flow, target)
    }
  }

  // Selection

  function extend(first, last) {
    const { nodes } = state()
    if (nodes[first].list !== nodes[last].list) return notify("Choose adjacent steps on the same path.")
    range = [Math.min(first, last), Math.max(first, last)].map(i => nodes[i].step)
    picking = null
    paint()
  }
  function ends() {
    const { selected } = state()
    if (range) return range.map(indexOf)
    const index = indexOf(selected)
    return index > 0 ? [index, index] : null
  }
  function clearRange() {
    range = null
    paint()
  }

  // Scoped editor

  function enter(child, origin) {
    clearRange()
    scope = { origin, parent: host.snapshot(), readonly: origin.kind === "inspect" }
    document.body.classList.add("component-scope")
    document.body.classList.toggle("component-readonly", scope.readonly)
    panelOpen = false
    renderBar(child.name)
    host.swap(child)
  }
  function leave() {
    if (!scope) return
    const { parent } = scope
    scope = null
    document.body.classList.remove("component-scope", "component-readonly")
    bar.hidden = true
    try { localStorage.removeItem(draftKey) } catch { /* Nothing was kept. */ }
    host.swap(parent.flow, parent)
  }
  // An unsaved definition survives a reload while its flow is unchanged.
  function keep() {
    if (scope.readonly) return
    try {
      localStorage.setItem(draftKey, JSON.stringify({ child: state().flow, origin: scope.origin, parent: JSON.stringify(scope.parent.flow), selected: scope.parent.selected }))
    } catch { notify("Local storage unavailable. Save this component before you leave.") }
  }
  function restore() {
    let saved
    try { saved = JSON.parse(localStorage.getItem(draftKey)) } catch { return }
    if (!saved || saved.parent !== JSON.stringify(state().flow)) return
    try { enter(readDraft(JSON.stringify(saved.child)), saved.origin) } catch { localStorage.removeItem(draftKey) }
  }
  function renderBar(name) {
    const { origin, parent, readonly } = scope
    const uses = origin.kind === "edit" ? [...walk(parent.flow.steps)].filter(step => isSubflowRef(step) && parseReference(step).id === origin.from).length - 1 : 0
    bar.innerHTML = `<nav aria-label="Breadcrumb"><button data-component-action="cancel" title="Back to ${esc(parent.flow.name)}">${icon("undo", 15)}<span>${esc(parent.flow.name)}</span></button>
      <span aria-hidden="true">/</span><strong>${readonly ? esc(name) + " · read-only" : origin.kind === "edit" ? "Edit component" : "New component"}</strong></nav>
      <span role="alert"></span>
      ${uses > 0 ? `<label class="check"><input type="checkbox" data-update-uses>Update ${uses} other ${uses === 1 ? "use" : "uses"}</label>` : ""}
      <button class="btn component-interface-button" data-component-action="interface">Interface</button>
      ${readonly ? '<button class="btn primary" data-component-action="fork-open">Fork to Mine</button>' : `
        <button class="btn" data-component-action="cancel">Cancel</button>
        ${origin.kind === "scratch" ? '<button class="btn" data-component-action="save">Save</button><button class="btn primary" data-component-action="save-insert">Save and insert</button>'
          : '<button class="btn primary" data-component-action="save">Save</button>'}`}`
    bar.hidden = false
  }

  function open(kind, child, extra = {}) { enter(readDraft(JSON.stringify(child)), { kind, ...extra }) }
  function make() {
    if (scope) return notify("Save this component before making another.")
    const at = ends()
    if (!at) return notify("Select one or more steps first.")
    const { flow, nodes } = state()
    try {
      const id = newId(), name = nodes[at[0]].step.name.slice(0, 80)
      const out = extractComponent(flow, { firstNodeIndex: at[0], lastNodeIndex: at[1], name }, children, id)
      open("range", out.child, { id, next: out.flow, index: at[0] })
      document.querySelector("#name").select()
    } catch (error) { report(error) }
  }
  function create(slot) {
    if (scope) return notify("Save this component before making another.")
    open("scratch", blankComponent(), { at: position(slot) })
  }
  function edit(readonly) {
    if (scope) return notify("Save this component before opening another.")
    const { selected } = state(), child = definitionOf(selected, children)
    open(readonly ? "inspect" : "edit", child, { index: indexOf(selected), from: parseReference(selected).id })
  }
  function fork(thenEdit) {
    if (scope && !scope.readonly) return
    const index = scope ? scope.origin.index : indexOf(state().selected)
    leave()
    try {
      const out = applyForkComponent(state().flow, { nodeIndex: index }, children)
      host.commit(out.flow, index)
      host.shelve()
      if (thenEdit) edit(false)
      else notify("Forked to Mine. This block now uses your copy.")
    } catch (error) { report(error) }
  }

  // Everything is checked against the parent before the version is written, so a
  // failure leaves both the editor and the flow as they were.
  function save(insertNow) {
    const { origin, parent } = scope, id = origin.id ?? newId()
    const updateAll = bar.querySelector("[data-update-uses]")?.checked
    let child, next = parent.flow, index = null, note = "Saved to Mine."
    try {
      child = finalize(state().flow)
      if (origin.kind === "edit") child = nextVersion(child, children)
      const library = { ...children, load: key => key === id ? child : children.load(key) }
      if (origin.kind === "range") {
        index = origin.index
        const draft = readDraft(JSON.stringify(origin.next))
        indexNodes(draft)[index].step.name = child.name
        next = applyConfigureComponent(draft, { nodeIndex: index, componentId: id }, library).flow
        expandSubflows(next, library.load)
      } else if (origin.kind === "edit") {
        index = origin.index
        next = applyConfigureComponent(next, { nodeIndex: index, componentId: id }, library).flow
        if (updateAll) {
          const out = upgradeUses(next, origin.from, id, library)
          next = out.flow
          note = out.kept ? `Updated ${out.updated}. ${out.kept} stayed on the earlier version.` : `Updated ${out.updated + 1} uses.`
        } else note = `Saved v${child.component.version}.`
      } else if (insertNow) {
        const out = applyInsertComponent(next, { componentId: id, ...origin.at }, library)
        next = out.flow
        index = out.selectedNodeIndex
      }
      children.save(id, child)
    } catch (error) {
      bar.querySelector("[role=alert]").textContent = error.message
      return
    }
    leave()
    if (next !== parent.flow) host.commit(next, index)
    host.shelve()
    notify(note)
  }

  // Definition interface

  function change(edit, focus) {
    checkpoint()
    edit(state().flow)
    host.touch()
    if (!state().selected || isTrigger(state().selected.kind)) showInterface()
    if (focus) inspector.querySelector(focus)?.focus({ preventScroll: true })
  }
  function editInterface(el) {
    const { interface: list, i, part } = el.dataset, { flow } = state(), meta = flow.component
    checkpoint(el)
    if (list === "description") meta.description = el.value
    else {
      const item = (list === "inputs" ? flow.trigger.inputs : meta[list])[i]
      if (part === "type" && list === "inputs") meta.types[item.key] = el.value
      else if (part === "type") item.type = el.value
      else item.label = el.value
      if (list === "slots") for (const step of walk(flow.steps)) if (isSlot(step) && step.text === item.key) step.name = el.value || "Slot"
    }
    host.touch()
  }
  const free = (items, base) => {
    let key = base, n = 2
    while (items.some(item => item.key === key)) key = base + "-" + n++
    return key
  }
  const title = (items, base) => {
    let label = base, n = 2
    while (items.some(item => item.label.toLowerCase() === label.toLowerCase())) label = base + " " + n++
    return label
  }
  function toggleExpose(name, el) {
    const { flow, selected } = state(), meta = flow.component
    const focus = `[data-expose="${name}"]`
    change(() => {
      reference(flow, selected)
      if (name === "output") {
        const at = meta.outputs.findIndex(item => item.from === selected.key)
        if (!el.checked) meta.outputs.splice(at, 1)
        else meta.outputs.push({ key: free(meta.outputs, selected.key.slice(0, 36)), label: title(meta.outputs, selected.name.slice(0, 72)), type: stepType(selected), from: selected.key })
        return
      }
      const { bind, ...item } = exposable(selected, flow.steps.includes(selected))[name]
      const existing = boundTo(meta, selected, bind)
      if (!el.checked) return meta.settings.splice(meta.settings.indexOf(existing), 1)
      const label = title(meta.settings, item.type === "toggle" ? "Include " + selected.name.toLowerCase().slice(0, 60) : item.label)
      meta.settings.push({ ...item, label, key: free(meta.settings, selected.key.slice(0, 24) + "-" + (bind.field ?? (bind.paths ? "paths" : "include"))), binds: [{ step: selected.key, ...bind }] })
    }, focus)
  }
  function interfaceAdd(list) {
    change(flow => {
      const meta = flow.component
      if (list === "inputs") {
        const inputs = flow.trigger.inputs ??= [], taken = [...usedKeys(flow)].map(key => ({ key }))
        const key = free(taken, "input-" + (inputs.length + 1))
        inputs.push({ key, label: title(inputs, "Input " + (inputs.length + 1)) })
        meta.types[key] = "Any"
      } else {
        const key = free([...usedKeys(flow)].map(key => ({ key })), "slot-" + (meta.slots.length + 1)), label = title(meta.slots, "Slot " + (meta.slots.length + 1))
        meta.slots.push({ key, label, accepts: ["agent", "eval", "suite", "tool"], max: 6, together: true, steps: [] })
        flow.steps.push(slotBlock(key, label))
      }
    }, `[data-interface="${list}"][data-part=label]:last-of-type`)
    const rows = inspector.querySelectorAll(`[data-interface="${list}"][data-part=label]`)
    rows[rows.length - 1]?.select()
  }
  function interfaceRemove(list, i) {
    change(flow => {
      const meta = flow.component
      if (list === "inputs") {
        const [{ key }] = flow.trigger.inputs.splice(i, 1)
        delete meta.types[key]
        if (!flow.trigger.inputs.length) delete flow.trigger.inputs
      } else {
        const [item] = meta[list].splice(i, 1)
        if (list === "slots") removeSocket(flow.steps, item.key)
      }
    })
  }
  function removeSocket(steps, key) {
    for (let i = steps.length - 1; i >= 0; i--) {
      if (isSlot(steps[i]) && steps[i].text === key) steps.splice(i, 1)
      else for (const list of steps[i].lists) removeSocket(list, key)
    }
  }
  function showInterface() {
    inspector.hidden = false
    inspector.innerHTML = interfacePanel(state().flow, scope.readonly)
  }

  // Runs after the studio fills the inspector for a selection.
  function inspect(step) {
    if (step && range && !range.includes(step)) range = null
    const name = step && (isSlot(step) ? "Slot" : inspector.querySelector(".component-panel") ? "Component" : "")
    if (name) {
      const label = inspector.querySelector(".type-label")
      label.className = "type-label green"
      label.innerHTML = `<span class="glyph">${icon(isSlot(step) ? "blocks" : "box", 20)}</span>${name}`
    }
    if (step && isSlot(step)) for (const el of [...inspector.querySelector(".config").children].slice(2)) el.remove()
    if (!scope) return
    if (!step || isTrigger(step.kind)) {
      if (step || !sheet.matches || panelOpen) showInterface()
      panelOpen = false
      return
    }
    inspector.querySelector(".config")?.insertAdjacentHTML("beforeend", exposePanel(state().flow, step))
    inspector.toggleAttribute("data-readonly", scope.readonly)
    for (const part of inspector.querySelectorAll(".config, .config-actions")) part.inert = scope.readonly
  }

  function paint() {
    const { nodes, flow } = state()
    const describe = (i, text) => {
      const [first, ...others] = world.querySelectorAll(`[data-node="${i}"] .lines small`)
      if (first) first.textContent = text
      for (const el of others) el.remove()
    }
    nodes.forEach(({ step }, i) => {
      if (!isSlot(step)) return
      world.querySelector(`[data-node="${i}"]`)?.classList.add("component-slot")
      describe(i, "Slot · Filled by each use")
    })
    if (scope) {
      describe(0, (flow.trigger.inputs ?? []).map(({ key, label }) => `${label} · ${flow.component.types[key]}`).join(", ") || "Previous result")
      // Deleting a socket on the canvas removes its slot.
      const sockets = new Set([...walk(flow.steps)].filter(isSlot).map(step => step.text))
      flow.component.slots = flow.component.slots.filter(slot => sockets.has(slot.key))
    }
    const at = range?.map(indexOf)
    if (at?.some(i => i < 0)) range = null
    world.querySelectorAll(".component-selected").forEach(el => el.classList.remove("component-selected"))
    selection.hidden = !range
    if (!range) return
    const { list } = nodes[at[0]], first = list.indexOf(range[0]), last = list.indexOf(range[1])
    const members = new Set(walk(list.slice(first, last + 1)))
    nodes.forEach(({ step }, i) => { if (members.has(step)) world.querySelector(`[data-node="${i}"]`)?.classList.add("component-selected") })
    selection.innerHTML = `<strong role="status">${members.size} selected</strong>
      <button class="btn primary" data-component-action="make">Make component</button>
      <button class="btn" data-action="convert-child">Subflow</button>
      <button class="btn" data-action="ask-agent">Ask about ${members.size} ${members.size === 1 ? "block" : "blocks"}</button>
      <button data-component-action="clear" title="Clear selection" aria-label="Clear selection">${icon("close", 16)}</button>`
  }

  const actions = {
    make, clear: clearRange, cancel: leave, save: () => save(false), "save-insert": () => save(true),
    inspect: () => edit(true), edit: () => edit(false), fork: () => fork(false), "fork-open": () => fork(true),
    connect: el => chooseTarget(indexOf(state().selected), el.dataset.key),
    update: el => configure({ componentId: el.dataset.id }, undefined, "[data-field=name]"),
    "reset-setting": el => configure({ settings: { [el.dataset.key]: null } }, undefined, `[data-set="${el.dataset.key}"], [data-setting="${el.dataset.key}"] button`),
    "reset-slot": el => configure({ slots: { [el.dataset.key]: null } }, undefined, `[data-slot-add="${el.dataset.key}"]`),
    "add-path"(el) {
      const { key } = el.dataset, value = current().value(key), last = value.at(-1)
      const label = title(value.map(item => ({ label: item.name })), "Reviewer " + (value.length + 1))
      if (!set(key, [...value, { ...last, name: label }], undefined, `[data-setting="${key}"] button`)) return
      const items = inspector.querySelectorAll(`[data-setting="${key}"] details`)
      items[items.length - 1].open = true
      items[items.length - 1].querySelector("input").select()
    },
    "remove-path"(el) {
      const { key, i } = el.dataset
      set(key, current().value(key).filter((_, at) => at !== Number(i)), undefined, `[data-setting="${key}"] button`)
    },
    "slot-remove"(el) {
      const { key, i } = el.dataset
      configure({ slots: { [key]: current().contents(key).filter((_, at) => at !== Number(i)) } }, undefined, `[data-slot-add="${key}"]`)
    },
    "slot-up"(el) {
      const { key, i } = el.dataset, steps = current().contents(key)
      steps.splice(i - 1, 0, ...steps.splice(i, 1))
      configure({ slots: { [key]: steps } }, undefined, `[data-slot-key="${key}"] summary button`)
    },
    interface() { panelOpen = true; host.select(null); inspector.querySelector("input, button")?.focus({ preventScroll: true }) },
    "interface-close"() { inspector.hidden = true; host.select(null) },
    "interface-add": el => interfaceAdd(el.dataset.list),
    "interface-remove": el => interfaceRemove(el.dataset.list, Number(el.dataset.i))
  }
  document.addEventListener("click", event => {
    const el = event.target.closest("[data-component-action], [data-component-toggle], [data-component-out]")
    if (!el || el.disabled) return
    if (el.dataset.componentToggle !== undefined) {
      const index = el.dataset.componentToggle, { step } = state().nodes[index]
      toggle(step)
      host.paint()
      host.fit()
      world.querySelector(`[data-component-toggle="${index}"]`)?.focus({ preventScroll: true })
      return
    }
    if (el.dataset.componentOut && el.dataset.output === undefined) return
    if (el.dataset.componentOut) return scope?.readonly ? undefined : chooseTarget(Number(el.dataset.output), el.dataset.componentOut)
    // A button in a summary acts on the item without opening it.
    event.preventDefault()
    try { actions[el.dataset.componentAction](el) } catch (error) { report(error) }
  })

  return {
    insert, create, make, extend, inspect, paint, leave, restore, keep, shelf,
    range: ends,
    scoped: () => !!scope,
    readonly: () => !!scope?.readonly,
    host: () => scope?.parent.flow ?? state().flow,
    blocks: action => !!scope && !(scope.readonly ? viewing : editing).has(action),
    panel: step => { try { return instancePanel(step, state()) } catch { /* The subflow panel explains a missing version. */ } },
    publish: (step, name) => publish(state().flow, step, name, children),
    pick() {
      picking = state().selected
      if (sheet.matches) host.select(null)
      notify("Choose the last step to include.", true)
    },
    picked(index) {
      if (!picking) return false
      const first = indexOf(picking)
      picking = null
      if (first > 0 && index > 0) extend(first, index)
      return true
    },
    summary: () => ({
      components: listComponents(children),
      componentEditor: scope ? { name: state().flow.name, mode: scope.origin.kind } : null,
      expandedBlocks: state().nodes.flatMap(({ step }, i) => isOpen(step) ? [i] : [])
    })
  }
}
