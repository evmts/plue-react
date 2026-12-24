// Component edits shared by the studio, the live session and the MCP server.
// Each takes a flow and a library, and returns a new flow. A library is
// { load(id), list(), save(id, child) }; a host without storage omits save.
import { loadStandard, standardComponents } from "./component-library.mjs"
import { ComponentError, checkValue, compatible, dataTypes, describeComponent, instantiate, isSlot, locate, readComponent, stepType } from "./components.mjs"
import { block, connectionError, outputKey, problem, readDraft, reference, skillName, sources, usedKeys, walk } from "./flow.mjs"
import { expandSubflows, extractSubflow, isSubflowRef, parseReference, referenceBlock } from "./subflows.mjs"
import { indexNodes, makeBlock, resolveSlot } from "./workflow-ops.mjs"

export const standardLibrary = { load: loadStandard, list: () => [] }
export const newId = () => crypto.randomUUID().replaceAll("-", "")
const fail = (message, field) => { throw new ComponentError(message, field) }
const copy = flow => readDraft(JSON.stringify(flow))

export function definitionOf(step, library) {
  const { id } = parseReference(step)
  const child = library.load(id)
  if (!child) fail("This component isn’t available on this device.")
  if (!child.component) fail("This is a plain subflow without component settings.")
  return child
}

// The latest version of each logical component, in the order people browse them.
export function listComponents(library) {
  const latest = new Map()
  for (const { id, child } of [...standardComponents, ...library.list()]) {
    if (!child.component) continue
    const { family, version } = child.component
    if (!latest.has(family) || latest.get(family).version < version) latest.set(family, describeComponent(id, child))
  }
  const order = item => (item.source === "smithers" ? 0 : 1)
  return [...latest.values()].sort((a, b) => order(a) - order(b))
}

export function matches(component, query) {
  const wanted = query.toLowerCase().trim()
  return [component.name, component.description, component.source === "mine" ? "mine" : "smithers",
    ...[...component.inputs, ...component.outputs, ...component.settings, ...component.slots].flatMap(item => [item.label, item.type ?? ""])
  ].join(" ").toLowerCase().includes(wanted)
}

// Every value a block can read, typed. A component contributes one per output.
export function values(flow, target, library) {
  const types = flow.component?.types ?? {}
  return sources(flow, target).flatMap(step => {
    if (step === flow.trigger) {
      const named = (step.inputs ?? []).map(({ key, label }) => ({ step, key, label, type: types[key] ?? "Any" }))
      return [...(flow.component ? [] : [{ step, key: "input", label: step.name, type: stepType(step) }]), ...named]
    }
    if (isSubflowRef(step)) {
      const child = library.load(parseReference(step).id)
      if (child?.component) return child.component.outputs.map(output => ({
        step, output: output.key, label: step.name + " · " + output.label, type: output.type, key: publishedKey(step, child, output.key)
      }))
    }
    return [{ step, key: outputKey(step), label: step.name, type: stepType(step) }]
  })
}

// The last step's output is the call's own result. Others get a line of their own.
export function publishedKey(step, child, name) {
  const named = parseReference(step).outputs.get(name)
  const output = child.component.outputs.find(item => item.key === name)
  return named ?? (output?.from === child.steps.at(-1).key ? step.key : undefined)
}

export function rewrite(step, changes) {
  const call = { ...parseReference(step), ...changes }
  step.text = referenceBlock({ ...call, name: step.name }).text
}

// Returns the key a later step quotes, creating it on first use.
export function publish(flow, step, name, library) {
  const child = definitionOf(step, library)
  if (!child.component.outputs.some(item => item.key === name)) fail(`“${step.name}” has no output named “${name}”.`)
  const existing = publishedKey(step, child, name)
  if (existing) return existing
  if (child.component.outputs.find(item => item.key === name).from === child.steps.at(-1).key) return reference(flow, step).slice(2, -2)
  const taken = usedKeys(flow), base = skillName(step.name + " " + name)
  let key = base, n = 2
  while (taken.has(key)) key = base + "-" + n++
  rewrite(step, { outputs: [...parseReference(step).outputs, [name, key]] })
  return key
}

const quote = (flow, value, library) => value.output ? publish(flow, value.step, value.output, library)
  : value.key ?? reference(flow, value.step).slice(2, -2)

export const typeError = (value, input) =>
  `${input.label} needs ${input.type}. ${value.label} provides ${value.type}.`

function finish(flow, step, library, meta = {}) {
  const next = copy(flow)
  // Surface a broken setting now, not at run time. Unrelated gaps elsewhere in
  // an unfinished draft stay editable.
  if (step) instantiate(definitionOf(step, library), parseReference(step))
  const index = step ? indexNodes(flow).find(entry => entry.step === step).nodeIndex : null
  if (![...walk(next.steps)].some(item => connectionError(next, item))) expandSubflows(next, library.load)
  return { flow: next, selectedNodeIndex: index, meta }
}

function call(flow, nodeIndex) {
  const step = indexNodes(flow)[nodeIndex]?.step
  if (!step || !isSubflowRef(step)) fail(`Block ${nodeIndex} isn’t a component.`)
  return step
}

function bindInputs(flow, step, child, chosen, library) {
  const available = values(flow, step, library), types = child.component.types
  for (const key of Object.keys(chosen)) if (!Object.hasOwn(types, key)) fail(`This component has no input named “${key}”.`, key)
  return (child.trigger.inputs ?? []).map(({ key, label }) => {
    const input = { key, label, type: types[key] }
    if (chosen[key] !== undefined) {
      const value = available.find(item => item.key === chosen[key])
      if (!value) fail(`${label}: choose an earlier output on the same path.`, key)
      if (!compatible(value.type, input.type)) fail(typeError(value, input), key)
      return [key, chosen[key]]
    }
    const usable = available.filter(value => compatible(value.type, input.type))
    // An exact type wins over a value that merely converts. The nearest wins ties.
    const value = usable.findLast(item => item.type === input.type) ??
      usable.find(item => item.step === flow.trigger) ?? usable.at(-1)
    if (!value) fail(available.length ? typeError(available.at(-1), input) : `${label} needs an earlier ${input.type} output.`, key)
    return [key, quote(flow, value, library)]
  })
}

const slotSteps = slots => Object.fromEntries(Object.entries(slots).map(([key, steps]) => {
  if (!Array.isArray(steps)) fail("Fill a slot with a list of blocks.", key)
  return [key, steps.map(step => makeBlock(step))]
}))

export function applyInsertComponent(flow, args, library) {
  const next = copy(flow)
  const child = library.load(args.componentId)
  if (!child?.component) fail("Choose a component from list_components.")
  const slot = resolveSlot(next, indexNodes(next), args)
  const step = referenceBlock({ id: args.componentId, name: args.name ?? child.name })
  slot.list.splice(slot.index, 0, step)
  const inputs = bindInputs(next, step, child, args.inputs ?? {}, library)
  rewrite(step, { inputs, settings: args.settings ?? {}, slots: slotSteps(args.slots ?? {}) })
  return finish(next, step, library, { componentId: args.componentId })
}

// Null resets one setting or slot to the definition's own value.
export function applyConfigureComponent(flow, args, library) {
  const next = copy(flow), step = call(next, args.nodeIndex)
  const current = parseReference(step), id = args.componentId ?? current.id
  const child = library.load(id)
  if (!child?.component) fail("This component isn’t available on this device.")
  const merge = (before, changes = {}) => Object.fromEntries(Object.entries({ ...before, ...changes }).filter(([, value]) => value !== null))
  if (args.name !== undefined) step.name = String(args.name)
  const inputs = args.inputs || id !== current.id
    ? bindInputs(next, step, child, { ...Object.fromEntries([...current.inputs].filter(([key]) => Object.hasOwn(child.component.types, key))), ...args.inputs }, library)
    : current.inputs
  rewrite(step, {
    id, inputs, settings: merge(current.settings, args.settings),
    slots: { ...merge(current.slots, Object.fromEntries(Object.entries(args.slots ?? {}).filter(([, value]) => value === null))),
      ...slotSteps(Object.fromEntries(Object.entries(args.slots ?? {}).filter(([, value]) => value !== null))) }
  })
  return finish(next, step, library)
}

// Connects one typed output to a later block. A component target names an input.
export function applyConnectComponent(flow, args, library) {
  const next = copy(flow), nodes = indexNodes(next)
  const target = nodes[args.targetNodeIndex]?.step, from = nodes[args.sourceNodeIndex]?.step
  if (!target || !args.targetNodeIndex) fail("Choose a later block.")
  const value = values(next, target, library).find(item => item.step === from && (item.output ?? undefined) === args.output)
  if (!value) fail("Choose an output from an earlier block on the same path.")
  if (isSubflowRef(target)) {
    const child = definitionOf(target, library)
    const inputs = describeComponent("", child).inputs
    const input = inputs.find(item => item.key === args.input) ?? (args.input === undefined && inputs.length === 1 ? inputs[0] : undefined)
    if (!input) fail("Choose an input on this component.")
    if (!compatible(value.type, input.type)) fail(typeError(value, input), input.key)
    const key = quote(next, value, library)
    rewrite(target, { inputs: new Map([...parseReference(target).inputs, [input.key, key]]) })
    return finish(next, target, library, { token: "{{" + key + "}}" })
  }
  const key = quote(next, value, library), token = "{{" + key + "}}"
  if (!target.text.includes(token)) target.text += (/\s$/.test(target.text) ? "" : " ") + token
  return finish(next, null, library, { token })
}

const mine = (name, description = "") => ({ family: newId(), version: 1, source: "mine", description })

// Fills in what the canvas leaves implicit, then validates the definition.
export function finalize(draft) {
  const child = copy(draft), meta = child.component
  const inputs = child.trigger.inputs ?? []
  // Inside a component the trigger is the interface, so a bare {{input}} means
  // its first input.
  if ([...walk(child.steps)].some(step => step.text.includes("{{input}}"))) {
    if (!inputs.length) {
      const taken = usedKeys(child)
      let key = "request", n = 2
      while (taken.has(key)) key = "request-" + n++
      child.trigger.inputs = [{ key, label: "Request" }]
      meta.types[key] = "Any"
    }
    const [{ key }] = child.trigger.inputs
    for (const step of walk(child.steps)) step.text = step.text.replaceAll("{{input}}", "{{" + key + "}}")
  }
  meta.types = Object.fromEntries((child.trigger.inputs ?? []).map(({ key }) => [key, meta.types[key] ?? "Any"]))
  if (!meta.outputs.length && child.steps.length) {
    const final = child.steps.at(-1)
    reference(child, final)
    meta.outputs = [{ key: "result", label: "Result", type: stepType(final), from: final.key }]
  }
  const ready = readComponent(child)
  const issue = problem(ready)
  if (issue) fail(issue)
  instantiate(ready)
  return ready
}

export const blankComponent = () => ({
  name: "New component",
  trigger: block("manual", "Inputs", { inputs: [{ key: "request", label: "Request" }] }),
  steps: [],
  component: { ...mine(), types: { request: "Any" }, outputs: [], settings: [], slots: [] }
})

export const forkOf = (child, name = child.name) => {
  const { description, types, outputs, settings, slots, family } = child.component
  return { ...structuredClone(child), name, component: structuredClone({ ...mine(name, description), types, outputs, settings, slots, forkedFrom: family }) }
}

export const nextVersion = (child, library) => ({
  ...child, component: { ...child.component, version: 1 + Math.max(child.component.version,
    ...library.list().filter(item => item.child.component?.family === child.component.family).map(item => item.child.component.version)) }
})

// Extraction keeps every crossing wire: values used later become typed outputs.
export function extractComponent(flow, { firstNodeIndex, lastNodeIndex, name, description = "" }, library, id = newId()) {
  return extractSubflow(flow, { firstNodeIndex, lastNodeIndex, name, id, component: mine(name, description) }, library.load)
}

export function applyCreateComponent(flow, args, library) {
  if (!library.save) fail("Open the studio to save a component on this device.")
  const id = newId()
  if (args.definition !== undefined) {
    const { inputs = [], steps, outputs = [], settings = [], slots = [] } = args.definition ?? {}
    if (!Array.isArray(steps) || ![inputs, outputs, settings, slots].every(Array.isArray)) fail("Provide inputs, steps, outputs, settings and slots as lists.")
    const child = finalize({
      name: args.name,
      trigger: block("manual", "Inputs", inputs.length ? { inputs: inputs.map(({ key, label }) => ({ key, label })) } : {}),
      steps: steps.map(step => makeBlock(step)),
      component: { ...mine(args.name, args.description), types: Object.fromEntries(inputs.map(({ key, type }) => [key, type ?? "Any"])), outputs, settings,
        slots: slots.map(slot => ({ ...slot, steps: (slot.steps ?? []).map(step => makeBlock(step)) })) }
    })
    library.save(id, child)
    return { flow: copy(flow), selectedNodeIndex: null, meta: { component: describeComponent(id, child) } }
  }
  const out = extractComponent(flow, args, library, id)
  const child = finalize(out.child)
  library.save(id, child)
  return { flow: out.flow, selectedNodeIndex: out.selectedNodeIndex, meta: { component: describeComponent(id, child) } }
}

export function applyForkComponent(flow, args, library) {
  if (!library.save) fail("Open the studio to save a component on this device.")
  const next = copy(flow), step = call(next, args.nodeIndex), id = newId()
  const child = forkOf(definitionOf(step, library), args.name)
  readComponent(child)
  library.save(id, child)
  rewrite(step, { id })
  return finish(next, step, library, { component: describeComponent(id, child) })
}

// Repoints other calls to a new version. A call the new interface can't satisfy
// stays on its current version.
export function upgradeUses(flow, from, to, library) {
  let next = copy(flow), updated = 0, kept = 0
  for (const { nodeIndex, step } of indexNodes(next)) {
    if (!nodeIndex || !isSubflowRef(step) || parseReference(step).id !== from) continue
    try {
      next = applyConfigureComponent(next, { nodeIndex, componentId: to }, library).flow
      updated++
    } catch { kept++ }
  }
  return { flow: next, updated, kept }
}

const mutators = {
  insert_component: applyInsertComponent, configure_component: applyConfigureComponent,
  connect_component: applyConnectComponent, create_component: applyCreateComponent, fork_component: applyForkComponent
}
// These change one instance on the canvas and never the library, so an agent can propose them.
export const instanceCommands = ["insert_component", "configure_component", "connect_component"]
export const isComponentCommand = name => Object.hasOwn(mutators, name)
export const applyComponentCommand = (flow, command, args, library = standardLibrary) => mutators[command](flow, args, library)

// A server has no access to the browser's saved components. It resolves the
// Smithers ones and reports the rest by name.
export function expandStandard(flow) {
  return [...walk(flow.steps)].some(isSubflowRef) ? expandSubflows(flow, loadStandard) : flow
}

export { checkValue, dataTypes, describeComponent, isSlot, locate }
