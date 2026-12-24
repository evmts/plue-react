// Sub-workflow extraction and expansion. A child is an ordinary flow draft and
// a reference is an ordinary tool step, so every existing editor operation,
// validator and codec handles both unchanged. Expansion inlines children back
// into a plain draft before a run or export. Nothing here schedules anything.
import { block, connectionError, publishedKeys, readDraft, skillName, usedKeys, walk } from "./flow.mjs"
import { instantiate, stepType } from "./components.mjs"
import { indexNodes } from "./workflow-ops.mjs"

export const SUBFLOW_ROLE = "Subflow"
const MAX_STEPS = 200
const token = /{{([a-zA-Z0-9_-]+)}}/g
const idPattern = /^[a-z0-9-]{1,64}$/
const bindingPattern = /^([a-z0-9-]{1,40})={{([a-zA-Z0-9_-]+)}}$/
const outputPattern = /^>([a-z0-9-]{1,40})=([a-z0-9-]{1,80})$/
const valuePattern = /^([@#])([a-z0-9-]{1,40})=(.+)$/
// Tokens inside a setting or slot belong to the child. Escaping them keeps the
// parent's scope checks from reading them as its own.
const encode = value => JSON.stringify(value).replaceAll("{{", "{\\u007b")

export class SubflowError extends Error {
  constructor(code, message, detail = {}) {
    super(message)
    this.name = "SubflowError"
    this.code = code
    Object.assign(this, detail)
  }
}
const fail = (code, message, detail) => { throw new SubflowError(code, message, detail) }

const copy = flow => readDraft(JSON.stringify(flow))
const tokens = steps => new Set([...walk(steps)].flatMap(step => Array.from(step.text.matchAll(token), match => match[1])))
const keysOf = steps => new Set([...walk(steps)].flatMap(step => [step.key, ...publishedKeys(step)]).filter(Boolean))

function fresh(base, taken, max) {
  let key = base.slice(0, max), suffix = 2
  while (taken.has(key)) {
    const tail = "-" + suffix++
    key = base.slice(0, max - tail.length) + tail
  }
  taken.add(key)
  return key
}

export const isSubflowRef = step => step.kind === "tool" && step.role === SUBFLOW_ROLE

// The reference text is the whole call: the child id, then one
// `parameter={{parentKey}}` line per input. Keeping the parent keys as
// ordinary tokens lets scope checks, duplication and key reservation apply.
// A component adds `>output=parentKey`, `@setting=JSON` and `#slot=JSON` lines.
export function referenceBlock({ id, name, inputs = [], outputs = [], settings = {}, slots = {}, key }) {
  if (!idPattern.test(id ?? "")) fail("invalid-id", "A sub-workflow id uses 1 to 64 lowercase letters, digits or hyphens.")
  const text = [id, ...Array.from(inputs, ([param, source]) => param + "={{" + source + "}}"),
    ...Array.from(outputs, ([output, target]) => ">" + output + "=" + target),
    ...Object.entries(settings).map(([setting, value]) => "@" + setting + "=" + encode(value)),
    ...Object.entries(slots).map(([slot, steps]) => "#" + slot + "=" + encode(steps))].join("\n")
  const step = block("tool", name, { role: SUBFLOW_ROLE, text, ...(key ? { key } : {}) })
  parseReference(step)
  return step
}

export function parseReference(step) {
  const invalid = () => fail("invalid-reference", `“${step.name}” is not a valid sub-workflow reference.`, { step })
  if (!isSubflowRef(step)) invalid()
  const [id, ...lines] = step.text.split("\n")
  if (!idPattern.test(id)) invalid()
  const inputs = new Map(), outputs = new Map(), settings = {}, slots = {}
  for (const line of lines) {
    const output = outputPattern.exec(line), value = valuePattern.exec(line)
    if (output) {
      if (outputs.has(output[1])) invalid()
      outputs.set(output[1], output[2])
      continue
    }
    if (value) {
      const target = value[1] === "@" ? settings : slots
      if (Object.hasOwn(target, value[2])) invalid()
      try { target[value[2]] = JSON.parse(value[3]) } catch { invalid() }
      continue
    }
    const match = bindingPattern.exec(line)
    if (!match || inputs.has(match[1])) invalid()
    inputs.set(match[1], match[2])
  }
  return { id, inputs, outputs, settings, slots }
}

// Replaces one contiguous run of siblings with a reference to a new child.
// `load(id)` returns an existing child draft or undefined.
export function extractSubflow(flow, { firstNodeIndex, lastNodeIndex = firstNodeIndex, name, id, component } = {}, load = () => undefined) {
  if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\r\n]/.test(name)) {
    fail("invalid-name", "Give the sub-workflow a single-line name of 1 to 80 characters.")
  }
  id ??= skillName(name)
  if (typeof id !== "string" || !idPattern.test(id)) fail("invalid-id", "A sub-workflow id uses 1 to 64 lowercase letters, digits or hyphens.")
  if (load(id)) fail("id-taken", `A sub-workflow with the id “${id}” already exists.`)

  const parent = copy(flow)
  const entries = indexNodes(parent)
  const first = entries[firstNodeIndex], last = entries[lastNodeIndex]
  if (!Number.isInteger(firstNodeIndex) || !Number.isInteger(lastNodeIndex) || !first?.list || first.list !== last?.list ||
    first.indexInList > last.indexInList) {
    fail("not-contiguous", "Choose one or more adjacent steps on the same path.")
  }
  for (const step of walk(parent.steps)) {
    const message = connectionError(parent, step)
    if (message) fail("unsound", message, { step })
  }

  const list = first.list, at = first.indexInList
  const group = list.slice(at, last.indexInList + 1)
  const inner = keysOf(group), members = new Set(walk(group))
  const result = group.at(-1).key

  // A plain reference publishes one result. Only the final step's result may
  // leave. A component also exposes other results from its main path.
  const exposed = new Set()
  for (const step of walk(parent.steps)) {
    if (members.has(step)) continue
    for (const [, key] of step.text.matchAll(token)) {
      if (component && inner.has(key) && key !== result && group.some(item => item.key === key)) {
        exposed.add(key)
        continue
      }
      if (inner.has(key) && key !== result) {
        fail("output-escapes", `“${step.name}” uses {{${key}}}, which is not the final result of the selected steps.`, { step, key })
      }
    }
  }

  const outside = [...tokens(group)].filter(key => !inner.has(key))
  if (outside.length > 8) fail("too-many-inputs", "The selected steps use more than 8 outside outputs.")
  const taken = new Set([...inner, ...outside, "input"])
  const params = new Map(outside.map(key => [key, key !== "input" && key.length <= 40 ? key : fresh(key, taken, 40)]))
  const labels = new Map([["input", parent.trigger.name]])
  for (const item of parent.trigger.inputs ?? []) labels.set(item.key, item.label)
  const kinds = new Map([["input", stepType(parent.trigger)]])
  for (const step of walk(parent.steps)) if (step.key) {
    labels.set(step.key, step.name)
    kinds.set(step.key, stepType(step))
  }
  for (const step of members) step.text = step.text.replace(token, (match, key) => params.has(key) ? "{{" + params.get(key) + "}}" : match)

  const inputs = outside.map(key => ({
    key: params.get(key),
    label: ((labels.get(key) ?? "").replace(/[\r\n]+/g, " ").trim() || key).slice(0, 80).trim()
  }))
  const child = copy({
    name: name.trim(),
    trigger: block("manual", undefined, inputs.length ? { inputs } : {}),
    steps: group
  })
  const bindings = outside.map(key => [params.get(key), key])
  const outputs = []
  if (component) {
    const final = child.steps.at(-1)
    final.key ??= fresh("result", taken, 40)
    const names = new Set(), titles = new Set()
    child.component = {
      ...component,
      types: Object.fromEntries(outside.map(key => [params.get(key), kinds.get(key) ?? "Any"])),
      settings: [], slots: [],
      outputs: child.steps.filter(step => step === final || exposed.has(step.key)).reverse().map(step => {
        const base = step.name.trim().slice(0, 74)
        const output = { key: fresh(step.key, names, 40), label: base, type: stepType(step), from: step.key }
        for (let n = 2; titles.has(output.label.toLowerCase()); n++) output.label = base + " " + n
        titles.add(output.label.toLowerCase())
        if (step !== final) outputs.push([output.key, step.key])
        return output
      })
    }
  }
  const reference = referenceBlock({ id, name: child.name, inputs: bindings, outputs, key: result })
  list.splice(at, group.length, reference)

  const next = copy(parent)
  return {
    flow: next,
    child,
    id,
    selectedNodeIndex: firstNodeIndex,
    meta: { inputs: bindings, outputKey: result ?? null, extractedCount: members.size }
  }
}

// Inlines every reference, recursively, into a plain draft that the existing
// runtime and exporters accept. Throws instead of guessing a missing binding.
export function expandSubflows(flow, load, origins) {
  const parent = copy(flow)
  // Pair the detached parent nodes before inlining changes outline positions.
  // Child internals have no corresponding step on the parent canvas.
  if (origins) {
    origins.set(parent.trigger, flow.trigger)
    const originals = walk(flow.steps)
    for (const step of walk(parent.steps)) origins.set(step, originals.next().value)
  }
  const taken = usedKeys(parent), aliases = new Map()
  const owned = [...walk(parent.steps)].flatMap(step => [step.key, ...publishedKeys(step)]).filter(Boolean)
  if (new Set(owned).size !== owned.length) fail("invalid-reference", "Two component outputs use the same key.")
  let size = [...walk(parent.steps)].length

  function inline(reference, stack) {
    const { id, inputs, outputs, settings, slots } = parseReference(reference)
    if (stack.includes(id)) fail("cycle", `Sub-workflow “${id}” contains itself.`, { id })
    const stored = load(id)
    if (!stored) fail("missing", `Sub-workflow “${id}” is not available.`, { id })
    let child
    try { child = instantiate(stored, { settings, slots }) } catch (error) {
      if (error.name === "ComponentError") fail("invalid-component", `${reference.name} · ${error.message}`, { id, field: error.field })
      fail("invalid-child", `Sub-workflow “${id}” is not a valid draft.`, { id })
    }
    const steps = child.steps
    if (!steps.length) fail("invalid-child", `Sub-workflow “${id}” has no steps.`, { id })
    for (const step of walk(steps)) {
      if (connectionError(child, step)) fail("invalid-child", `Sub-workflow “${id}” uses an unavailable output.`, { id })
    }
    size += [...walk(steps)].length - 1
    if (size > MAX_STEPS) fail("too-large", `Expanding sub-workflows produces more than ${MAX_STEPS} steps.`)

    const required = new Set((child.trigger.inputs ?? []).map(item => item.key))
    if (tokens(steps).has("input")) required.add("input")
    for (const param of required) {
      if (!inputs.has(param)) fail("unbound-input", `“${reference.name}” does not supply “${param}” to “${id}”.`, { id, param })
    }
    for (const param of inputs.keys()) {
      if (!required.has(param)) fail("unknown-input", `“${id}” has no input named “${param}”.`, { id, param })
    }

    const rename = new Map(), final = steps.at(-1), published = new Set()
    const targets = [...outputs].map(([name, key]) => {
      const output = stored.component?.outputs.find(item => item.key === name)
      if (!output) fail("unknown-output", `“${id}” has no output named “${name}”.`, { id })
      const target = steps.find(step => step.key === output.from)
      if (!target && [...walk(parent.steps)].some(step => step.text.includes("{{" + key + "}}"))) {
        fail("output-missing", `${reference.name} · “${output.label}” is unavailable with these settings.`, { id })
      }
      return [target, key]
    })
    if (reference.key) {
      if (final.key) rename.set(final.key, reference.key)
      final.key = reference.key
      published.add(final)
    }
    for (const [target, key] of targets) {
      if (!target) continue
      if (published.has(target)) {
        aliases.set(key, target.key)
        continue
      }
      rename.set(target.key, key)
      target.key = key
      published.add(target)
    }
    for (const step of walk(steps)) {
      for (const old of publishedKeys(step)) {
        const key = taken.has(old) ? fresh(old, taken, 80) : old
        taken.add(key)
        rename.set(old, key)
        step.text = step.text.replace(new RegExp("^(>[a-z0-9-]+=)" + old + "$", "m"), "$1" + key)
      }
      if (!step.key || published.has(step)) continue
      const key = taken.has(step.key) ? fresh(step.key, taken, 80) : step.key
      taken.add(key)
      rename.set(step.key, key)
      step.key = key
    }
    for (const step of walk(steps)) {
      step.text = step.text.replace(token, (match, key) => {
        const target = rename.get(key) ?? inputs.get(key)
        return target ? "{{" + target + "}}" : match
      })
    }
    expand(steps, [...stack, id])
    return steps
  }

  function expand(list, stack) {
    for (let i = 0; i < list.length; i++) {
      const step = list[i]
      if (isSubflowRef(step)) {
        const steps = inline(step, stack)
        list.splice(i, 1, ...steps)
        i += steps.length - 1
      } else for (const lane of step.lists) expand(lane, stack)
    }
  }

  expand(parent.steps, [])
  // Two names for one step resolve to the key that step kept.
  if (aliases.size) {
    for (const step of walk(parent.steps)) {
      step.text = step.text.replace(token, (match, key) => {
        while (aliases.has(key)) key = aliases.get(key)
        return "{{" + key + "}}"
      })
    }
  }
  try { copy(parent) } catch { fail("too-large", "Expanding sub-workflows produces a draft that is too large or too deep.") }
  return parent
}

export function listSubflowRefs(flow) {
  return indexNodes(flow).filter(entry => entry.nodeIndex > 0 && isSubflowRef(entry.step)).map(entry => {
    try {
      const { id, inputs } = parseReference(entry.step)
      return { nodeIndex: entry.nodeIndex, id, inputs: [...inputs] }
    } catch (error) {
      return { nodeIndex: entry.nodeIndex, id: null, inputs: [], error: error.code }
    }
  })
}
