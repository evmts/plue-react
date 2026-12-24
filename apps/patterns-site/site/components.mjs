// A component is an ordinary child draft with an interface. Settings, slots and
// output bindings resolve into that same draft before expansion, so a component
// runs and exports through the subflow mechanism and never through a second model.
import { block, isFork, isTrigger, problem, readDraft, types, walk } from "./flow.mjs"

export const SLOT_ROLE = "Component slot"
export const dataTypes = ["Any", "Text", "Number", "Boolean", "List", "JSON", "Verdict", "PullRequest"]
export const settingTypes = ["text", "long", "number", "choice", "toggle", "paths"]
const keyPattern = /^[a-z0-9-]{1,40}$/
const record = value => typeof value === "object" && value !== null && !Array.isArray(value)
const line = (value, max = 80) => typeof value === "string" && !!value.trim() && value.length <= max && !/[\r\n]/.test(value)

export class ComponentError extends Error {
  constructor(message, field) {
    super(message)
    this.name = "ComponentError"
    this.code = "invalid_component"
    this.field = field
  }
}
const fail = (message, field) => { throw new ComponentError(message, field) }

export const isSlot = step => step.kind === "tool" && step.role === SLOT_ROLE
export const slotBlock = (key, name) => block("tool", name, { role: SLOT_ROLE, text: key, key })

// Text accepts every value because a prompt can quote it. Nothing else converts.
export const compatible = (from, to) => from === to || from === "Any" || to === "Any" || to === "Text"

export function stepType(step) {
  if (step.kind === "pull") return "PullRequest"
  if (isTrigger(step.kind)) return "Any"
  if (step.kind === "eval" || step.kind === "suite") return "Verdict"
  return { checklist: "List", json: "JSON", verdict: "Verdict" }[step.format] ?? "Text"
}

export function locate(steps, key) {
  for (const [at, step] of steps.entries()) {
    if (step.key === key) return { list: steps, at, step }
    for (const list of step.lists) {
      const found = locate(list, key)
      if (found) return found
    }
  }
}

const unique = (items, what) => {
  if (new Set(items).size !== items.length) fail(`Give each ${what} a distinct name.`)
}

export function checkValue(setting, value) {
  const { type, label, key } = setting
  const no = message => fail(`${label}: ${message}`, key)
  if (type === "text" && !line(value)) no("enter one line of up to 80 characters.")
  if (type === "long" && (typeof value !== "string" || !value.trim() || value.length > 6000)) no("enter up to 6000 characters.")
  if (type === "number") {
    const { min = 0, max = 100 } = setting
    if (!/^\d{1,4}$/.test(String(value)) || Number(value) < min || Number(value) > max) no(`enter a whole number from ${min} to ${max}.`)
    return String(Number(value))
  }
  if (type === "choice" && !setting.options.some(option => option.value === value)) no("choose a listed option.")
  if (type === "toggle" && typeof value !== "boolean") no("choose on or off.")
  if (type === "paths") {
    if (!Array.isArray(value) || value.length < 1 || value.length > 6) no("keep 1 to 6 items.")
    for (const item of value) {
      if (!record(item) || !line(item.name, 48) || !line(item.role) || typeof item.text !== "string" ||
        !item.text.trim() || item.text.length > 6000) no("give each item a name, role and instructions.")
    }
    const names = value.map(item => item.name.trim().toLowerCase())
    if (new Set(names).size !== names.length) no("give each item a distinct name.")
    return value.map(({ name, role, text }) => ({ name, role, text }))
  }
  return value
}

// Bounds everything a stored, imported or agent-written definition can declare.
export function readComponent(child) {
  const draft = readDraft(JSON.stringify(child))
  const meta = draft.component
  if (!record(meta)) fail("This subflow has no component interface.")
  if (!line(draft.name)) fail("Give the component a name of up to 80 characters.", "name")
  if (!keyPattern.test(meta.family ?? "") || !Number.isInteger(meta.version) || meta.version < 1) fail("Invalid component version.")
  if (!["smithers", "mine"].includes(meta.source)) fail("Invalid component source.")
  if (typeof meta.description !== "string" || meta.description.length > 240) fail("Keep the description within 240 characters.", "description")
  const inputs = draft.trigger.inputs ?? []
  if (!record(meta.types) || inputs.some(({ key }) => !dataTypes.includes(meta.types[key]))) fail("Choose a type for each input.")
  for (const [name, max] of [["outputs", 8], ["settings", 16], ["slots", 6]]) {
    const items = meta[name]
    if (!Array.isArray(items) || items.length > max) fail(`Use up to ${max} ${name}.`)
    for (const item of items) {
      if (!record(item) || !keyPattern.test(item.key ?? "") || !line(item.label)) fail(`Give each of the ${name} a name.`)
    }
    unique(items.map(item => item.key), name.slice(0, -1))
    unique(items.map(item => item.label.trim().toLowerCase()), name.slice(0, -1))
  }
  if (!draft.steps.length) fail("Add a step to this component.")
  if (!meta.outputs.length) fail("Expose at least one output.", "outputs")
  for (const output of meta.outputs) {
    if (!dataTypes.includes(output.type)) fail(`${output.label}: choose a type.`, "outputs")
    // Steps inside a path are out of scope after its join.
    if (!draft.steps.some(step => step.key === output.from)) fail(`${output.label}: choose a step on the main path.`, "outputs")
  }
  for (const setting of meta.settings) {
    if (!settingTypes.includes(setting.type) || !Array.isArray(setting.binds) || !setting.binds.length) fail(`${setting.label}: connect this setting to a step.`, "settings")
    if (setting.type === "choice" && (!Array.isArray(setting.options) || setting.options.length < 2 ||
      setting.options.some(option => !line(option?.value) || !line(option?.label)))) fail(`${setting.label}: list at least two options.`, "settings")
    checkValue(setting, setting.default)
    for (const bind of setting.binds) checkBind(draft, setting, bind)
  }
  const sockets = [...walk(draft.steps)].filter(isSlot)
  if (sockets.length !== meta.slots.length || meta.slots.some(slot => sockets.filter(step => step.text === slot.key).length !== 1)) {
    fail("Place each slot once in the component.", "slots")
  }
  for (const slot of meta.slots) fillable(slot, slot.steps)
  return draft
}

function checkBind(draft, setting, bind) {
  const found = record(bind) && locate(draft.steps, bind.step)
  const no = () => fail(`${setting.label}: its step or field no longer exists.`, "settings")
  if (!found) no()
  const { step } = found
  if (bind.paths) {
    if (setting.type !== "paths" || !isFork(step.kind) || step.lists.some(list => list.length !== 1 || list[0].kind !== "agent")) {
      fail(`${setting.label}: use a fork with one agent on each path.`, "settings")
    }
  } else if (bind.when) {
    if (!record(bind.when)) no()
    for (const [value, act] of Object.entries(bind.when)) {
      if (act !== "keep" && act !== "drop" && !step.lists[act]) no()
      checkValue(setting, setting.type === "toggle" ? value === "true" : value)
    }
  } else if (!["name", "text", "role", "threshold", "limit", "fields"].includes(bind.field) || typeof step[bind.field] !== "string") no()
  if (bind.template !== undefined && (typeof bind.template !== "string" || !bind.template.includes("$value"))) no()
}

function fillable(slot, steps) {
  const max = slot.max ?? 6
  if (!Array.isArray(slot.accepts) || !slot.accepts.length || slot.accepts.some(kind => !Object.hasOwn(types, kind) || isTrigger(kind)) ||
    !Number.isInteger(max) || max < 1 || max > 6) fail(`${slot.label}: choose the blocks this slot accepts.`, "slots")
  if (!Array.isArray(steps) || steps.length > max) fail(`${slot.label}: use up to ${max} blocks.`, slot.key)
  for (const step of steps) {
    if (!record(step) || !slot.accepts.includes(step.kind) || isSlot(step)) {
      fail(`${slot.label} accepts ${slot.accepts.map(kind => types[kind].label).join(", ")}.`, slot.key)
    }
  }
  return steps
}

function freshKey(base, taken) {
  let key = base.slice(0, 80), n = 2
  while (taken.has(key)) key = base.slice(0, 74) + "-" + n++
  taken.add(key)
  return key
}

// A replaced step keeps its published key, so later references still resolve.
function replace({ list, at, step }, steps) {
  if (step.key && steps.length) steps.at(-1).key = step.key
  list.splice(at, 1, ...steps)
}

// Resolves one instance into a plain child draft without mutating the definition.
export function instantiate(child, { settings = {}, slots = {} } = {}) {
  const draft = readDraft(JSON.stringify(child))
  const meta = draft.component
  delete draft.component
  if (!meta) {
    if (Object.keys(settings).length || Object.keys(slots).length) fail("This subflow has no settings.")
    return draft
  }
  readComponent(child)
  for (const key of Object.keys(settings)) if (!meta.settings.some(item => item.key === key)) fail(`This version has no setting named “${key}”.`, key)
  for (const key of Object.keys(slots)) if (!meta.slots.some(item => item.key === key)) fail(`This version has no slot named “${key}”.`, key)

  const structure = []
  for (const setting of meta.settings) {
    const value = checkValue(setting, Object.hasOwn(settings, setting.key) ? settings[setting.key] : setting.default)
    for (const bind of setting.binds) {
      const { step } = locate(draft.steps, bind.step)
      if (bind.when) structure.push([bind, bind.when[String(value)] ?? "keep"])
      else if (bind.paths) {
        const template = step.lists[0][0]
        step.labels = value.map(item => item.name)
        step.lists = value.map(item => {
          const lane = { ...structuredClone(template), ...item }
          delete lane.key
          return [lane]
        })
        // One path needs no fork.
        if (value.length === 1) structure.push([bind, 0])
      } else step[bind.field] = bind.template ? bind.template.replace("$value", () => value) : value
    }
  }
  for (const [bind, act] of structure) {
    if (act === "keep") continue
    const found = locate(draft.steps, bind.step)
    if (found) replace(found, act === "drop" ? [] : found.step.lists[act])
  }

  const taken = new Set([...(draft.trigger.inputs ?? []), ...walk(draft.steps)].map(item => item.key).filter(Boolean))
  for (const slot of meta.slots) {
    const socket = [...walk(draft.steps)].find(step => isSlot(step) && step.text === slot.key)
    if (!socket) continue
    const found = locate(draft.steps, socket.key) ?? fail("Invalid slot.", slot.key)
    const steps = structuredClone(fillable(slot, Object.hasOwn(slots, slot.key) ? slots[slot.key] : slot.steps))
    for (const step of walk(steps)) if (step.key) step.key = freshKey(step.key, taken)
    // Checks that run together all reach the next step. A sequence would only
    // pass on its last result.
    if (slot.together && steps.length > 1) {
      const labels = []
      for (const step of steps) {
        let label = step.name.slice(0, 44), n = 2
        while (labels.some(item => item.toLowerCase() === label.toLowerCase())) label = step.name.slice(0, 44) + " " + n++
        labels.push(label)
      }
      replace(found, [block("parallel", slot.label, { labels, lists: steps.map(step => [step]), text: "Keep every result under its own name. Do not drop a failure." })])
    } else replace(found, steps)
  }
  const plain = readDraft(JSON.stringify(draft))
  const issue = problem(plain)
  if (issue) fail(issue)
  return plain
}

export function describeComponent(id, child) {
  const { component: meta } = child
  return {
    id, name: child.name, family: meta.family, version: meta.version, source: meta.source, description: meta.description,
    inputs: (child.trigger.inputs ?? []).map(({ key, label }) => ({ key, label, type: meta.types[key] })),
    outputs: meta.outputs.map(({ key, label, type }) => ({ key, label, type })),
    settings: meta.settings.map(({ binds, ...setting }) => setting),
    slots: meta.slots.map(({ key, label, accepts, max = 6, steps }) => ({ key, label, accepts, max, contents: steps }))
  }
}
