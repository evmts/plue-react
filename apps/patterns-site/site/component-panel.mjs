// Inspector markup for components: one instance's settings, and the interface
// of the definition being edited. component-studio.mjs handles the events.
import { listComponents, publishedKey, values } from "./component-ops.mjs"
import { compatible, dataTypes, isSlot } from "./components.mjs"
import { mark } from "./component-frame.mjs"
import { isFork, types, walk } from "./flow.mjs"
import { esc, icon } from "./icons.mjs"
import { children } from "./subflow-editor.mjs"
import { parseReference } from "./subflows.mjs"

const act = (name, glyph, label, extra = "") =>
  `<button data-component-action="${name}" ${extra} title="${esc(label)}" aria-label="${esc(label)}">${icon(glyph, 16)}</button>`
const wide = (name, glyph, label, extra = "") =>
  `<button class="btn" data-component-action="${name}" ${extra}>${icon(glyph)}${esc(label)}</button>`
const options = (items, active) => items.map(([value, label]) =>
  `<option value="${esc(value)}"${value === active ? " selected" : ""}>${esc(label)}</option>`).join("")
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const heading = (label, extra = "") => `<div class="component-heading"><strong>${esc(label)}</strong>${extra}</div>`

export const presets = {
  agent: { kind: "agent", name: "Agent check", role: "Reviewer", text: "Check the supplied result and list every problem with evidence." },
  schema: { kind: "tool", name: "Schema check", role: "Schema", text: "Validate the supplied result against the project schema and return every violation." },
  tests: { kind: "tool", name: "Test check", role: "Tests", text: "Run the affected tests and return every failure." },
  judge: { kind: "eval", name: "Rubric check", text: "Require accurate claims backed by the supplied evidence.", threshold: "80" }
}

function field(setting, value, changed) {
  const { key, label, type } = setting
  const reset = changed ? act("reset-setting", "undo", `Restore the default for ${label}`, `data-key="${key}"`) : ""
  const control = `data-set="${key}" aria-label="${esc(label)}"`
  if (type === "paths") return `<section class="component-group" data-setting="${key}">
    ${heading(label, reset + act("add-path", "plus", `Add to ${label}`, `data-key="${key}" ${value.length > 5 ? "disabled" : ""}`))}
    ${value.map((item, i) => `<details class="component-item"><summary><span>${esc(item.name)}</span>
      ${act("remove-path", "close", `Remove ${item.name}`, `data-key="${key}" data-i="${i}" ${value.length < 2 ? "disabled" : ""}`)}</summary>
      ${[["name", "Name", 48], ["role", "Role", 80]].map(([part, title, max]) =>
        `<label>${title}<input data-path="${key}" data-i="${i}" data-part="${part}" maxlength="${max}" value="${esc(item[part])}"></label>`).join("")}
      <label>Instructions<textarea rows="4" data-path="${key}" data-i="${i}" data-part="text" maxlength="6000">${esc(item.text)}</textarea></label>
    </details>`).join("")}</section>`
  const input = type === "long" ? `<textarea rows="3" ${control} maxlength="6000">${esc(value)}</textarea>`
    : type === "choice" ? `<select ${control}>${options(setting.options.map(option => [option.value, option.label]), value)}</select>`
    : type === "toggle" ? `<input type="checkbox" ${control} ${value ? "checked" : ""}>`
    : `<input ${control} value="${esc(value)}" ${type === "number" ? `type="number" min="${setting.min ?? 0}" max="${setting.max ?? 100}"` : 'maxlength="80"'}>`
  return `<div class="component-field${type === "toggle" ? " component-toggle-field" : ""}">${heading(label, reset)}${input}</div>`
}

function slotField(slot, steps, changed) {
  const full = steps.length >= (slot.max ?? 6)
  return `<section class="component-group" data-slot-key="${slot.key}">
    ${heading(slot.label, changed ? act("reset-slot", "undo", `Restore the default for ${slot.label}`, `data-key="${slot.key}"`) : "")}
    ${steps.map((step, i) => `<details class="component-item ${types[step.kind].color}"><summary>${icon(step.kind, 15)}<span>${esc(step.name)}</span>
      ${act("slot-up", "down", `Move ${step.name} up`, `class="component-up" data-key="${slot.key}" data-i="${i}" ${i ? "" : "disabled"}`)}
      ${act("slot-remove", "close", `Remove ${step.name}`, `data-key="${slot.key}" data-i="${i}"`)}</summary>
      <label>Name<input data-slot-field="${slot.key}" data-i="${i}" data-part="name" maxlength="48" value="${esc(step.name)}"></label>
      ${step.role === undefined || step.role === "Subflow" ? "" : `<label>${step.kind === "tool" ? "Tool" : "Role"}<input data-slot-field="${slot.key}" data-i="${i}" data-part="role" maxlength="80" value="${esc(step.role)}"></label>`}
      ${step.role === "Subflow" ? "" : `<label>${esc(types[step.kind].field)}<textarea rows="3" data-slot-field="${slot.key}" data-i="${i}" data-part="text" maxlength="6000">${esc(step.text)}</textarea></label>`}
    </details>`).join("") || '<p class="component-empty">Empty</p>'}
    <select data-slot-add="${slot.key}" aria-label="Add to ${esc(slot.label)}" ${full ? "disabled" : ""}><option value="">${full ? "Slot is full" : "Add a block…"}</option>${
      options(Object.entries(presets).filter(([, item]) => slot.accepts.includes(item.kind)).map(([key, item]) => [key, item.name]))}${
      slot.accepts.includes("tool") ? `<optgroup label="Components">${options(listComponents(children).map(item => ["component:" + item.id, item.name]))}</optgroup>` : ""}</select>
  </section>`
}

export function instancePanel(step, { flow, nodes }) {
  const call = parseReference(step), child = children.load(call.id)
  if (!child?.component) return
  const { component: meta } = child
  const latest = listComponents(children).find(item => item.family === meta.family)
  const available = values(flow, step, children)
  const inputs = (child.trigger.inputs ?? []).map(({ key, label }) => {
    const type = meta.types[key], bound = call.inputs.get(key)
    const rows = available.map((value, i) => ({ value, i })).filter(({ value }) => compatible(value.type, type))
    const active = rows.find(({ value }) => value.key && value.key === bound)
    return `<label class="component-input"><span>${mark(type)}${esc(label)} · ${type}</span><select data-component-input="${esc(key)}">${
      active ? "" : '<option value="">Choose a source</option>'}${options(rows.map(({ value, i }) => [String(i), value.label]), active && String(active.i))}</select></label>`
  }).join("")
  const settings = meta.settings.map(setting => {
    const own = Object.hasOwn(call.settings, setting.key)
    return field(setting, own ? call.settings[setting.key] : setting.default, own)
  }).join("")
  const outputs = meta.outputs.map(output => {
    const key = publishedKey(step, child, output.key)
    const uses = key ? nodes.filter(node => node.step.text.includes("{{" + key + "}}")).map(node => node.step.name) : []
    return `<button class="component-output" data-component-action="connect" data-key="${esc(output.key)}">${mark(output.type)}<span>${esc(output.label)}<small>${output.type}</small></span><small>${esc(uses.join(", ")) || "Connect"}</small></button>`
  }).join("")
  return `<div class="component-panel">
    <p class="component-source">${meta.source === "smithers" ? "Smithers" : "Mine"} · v${meta.version}${latest && latest.id !== call.id
      ? `<button data-component-action="update" data-id="${latest.id}">Use v${latest.version}</button>` : ""}</p>
    ${settings}
    ${meta.slots.map(slot => slotField(slot, call.slots[slot.key] ?? slot.steps, Object.hasOwn(call.slots, slot.key))).join("")}
    ${inputs ? `<section class="component-group">${heading("Inputs")}${inputs}</section>` : ""}
    <section class="component-group">${heading("Outputs")}${outputs}</section>
    <p role="alert"></p>
    <div class="component-actions">
      ${meta.source === "smithers" ? wide("inspect", "search", "Inspect") : wide("edit", "pen", "Edit definition")}
      ${wide("fork", "copy", meta.source === "smithers" ? "Fork to Mine" : "Duplicate definition")}
    </div>
  </div>`
}

// What a block in the editor can expose, with the binding each choice makes.
export function exposable(step, main) {
  const items = []
  const add = (label, type, value, bind, extra = {}) => items.push({ label, type, default: value, bind, ...extra })
  if (isSlot(step) || step.role === "Subflow") return items
  if (isFork(step.kind) && step.lists.every(list => list.length === 1 && list[0].kind === "agent")) {
    add("Paths", "paths", step.lists.map(([lane], i) => ({ name: step.labels?.[i] ?? lane.name, role: lane.role, text: lane.text })), { paths: true })
  }
  add(types[step.kind].field, "long", step.text, { field: "text" })
  if (step.role !== undefined) add(step.kind === "tool" ? "Tool" : "Role", "text", step.role, { field: "role" })
  if (typeof step.threshold === "string") add("Passing score", "number", step.threshold, { field: "threshold" }, { min: 0, max: 100 })
  if (step.kind === "repeat") add("Maximum iterations", "number", step.limit, { field: "limit" }, { min: 1, max: 20 })
  if (main) add("Include this step", "toggle", true, { when: { false: "drop" } })
  return items
}

const bindName = bind => bind.paths ? "paths" : bind.when ? "when" : bind.field
export const boundTo = (meta, step, bind) => step.key && meta.settings.find(setting =>
  setting.binds.some(item => item.step === step.key && bindName(item) === bindName(bind)))

export function exposePanel(draft, step) {
  const { component: meta } = draft
  const main = draft.steps.includes(step)
  const choice = (key, on, label) => `<label class="check"><input type="checkbox" data-expose="${key}" ${on ? "checked" : ""}>${esc(label)}</label>`
  const fields = exposable(step, main)
  return `<fieldset class="component-expose"><legend>Expose</legend>
    ${fields.map((item, i) => choice(i, boundTo(meta, step, item.bind), item.label)).join("")}
    ${main && !isSlot(step) ? choice("output", step.key && meta.outputs.some(output => output.from === step.key), "Result as an output") : ""}
  </fieldset>`
}

export function interfacePanel(draft, readonly) {
  const { component: meta } = draft, inputs = draft.trigger.inputs ?? []
  const names = new Map([...walk(draft.steps)].filter(step => step.key).map(step => [step.key, step.name]))
  const row = (list, item, i, body = "") => `<div class="component-row">
    <input data-interface="${list}" data-i="${i}" data-part="label" maxlength="80" aria-label="${list} ${i + 1} name" value="${esc(item.label)}">${body}
    ${act("interface-remove", "close", `Remove ${item.label}`, `data-list="${list}" data-i="${i}"`)}</div>`
  const typed = (list, i, type) => `<select data-interface="${list}" data-i="${i}" data-part="type" aria-label="${list} ${i + 1} type">${options(dataTypes.map(item => [item, item]), type)}</select>`
  const group = (title, list, rows, add) => `<section class="component-group" data-interface-group="${list}">${heading(title, add)}${rows || '<p class="component-empty">None</p>'}</section>`
  return `<div class="heading"><h2>Interface</h2><button data-component-action="interface-close" class="narrow" title="Close interface">${icon("close")}</button></div>
  <div class="config component-interface" ${readonly ? "inert" : ""}>
    <label>Purpose<input data-interface="description" maxlength="240" value="${esc(meta.description)}"></label>
    ${group("Inputs", "inputs", inputs.map((item, i) => row("inputs", item, i, typed("inputs", i, meta.types[item.key]))).join(""),
      act("interface-add", "plus", "Add input", `data-list="inputs" ${inputs.length > 7 ? "disabled" : ""}`))}
    ${group("Settings", "settings", meta.settings.map((item, i) => row("settings", item, i, `<small>${esc(names.get(item.binds[0].step) ?? "Missing step")}</small>`)).join(""), "")}
    ${meta.settings.length ? "" : '<p class="muted">Select a block to expose its fields.</p>'}
    ${group("Slots", "slots", meta.slots.map((item, i) => row("slots", item, i)).join(""), act("interface-add", "plus", "Add slot", 'data-list="slots"'))}
    ${group("Outputs", "outputs", meta.outputs.map((item, i) => row("outputs", item, i, typed("outputs", i, item.type))).join(""), "")}
    <p role="alert"></p>
  </div>`
}