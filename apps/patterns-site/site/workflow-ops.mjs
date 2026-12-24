// Shared workflow inspection and mutation engine for both the browser studio
// and the Patterns MCP server / Durable Object session bridge.
import {
  block,
  caption,
  cloneStep,
  connectionError,
  days,
  events,
  conditionSources,
  exportSkill,
  hasPaths,
  insert,
  isTrigger,
  lanes,
  outputKey,
  problem,
  readDraft,
  reference,
  sources,
  templates,
  types,
  walk
} from "./flow.mjs"
import { applySettings, describeSettings, pinText, serializeSettings } from "./control-ops.mjs"
import { isControl } from "./controls.mjs"
import { describe } from "./generate.mjs"
import { patternFlow } from "./patterns.mjs"

const isRecord = value => typeof value === "object" && value !== null && !Array.isArray(value)

export function makeBlock(spec, expectTrigger = false) {
  if (!isRecord(spec) || typeof spec.kind !== "string" || !Object.hasOwn(types, spec.kind)) {
    throw new Error("Choose a valid block kind: " + Object.keys(types).join(", ") + ".")
  }
  if (expectTrigger !== isTrigger(spec.kind)) {
    throw new Error(expectTrigger ? "Trigger must use a trigger kind (manual, schedule, pull, push)." : "Step cannot use a trigger kind.")
  }
  const fields = {}
  const sample = block(spec.kind)
  for (const field of ["name", "text", "role", "time", "days", "event", "limit", "threshold"]) {
    if (spec[field] !== undefined && sample[field] !== undefined) {
      fields[field] = field === "threshold" || field === "limit" || field === "days" ? String(spec[field]) : spec[field]
    }
  }
  if (spec.key !== undefined) fields.key = spec.key
  if (expectTrigger && spec.inputs !== undefined) fields.inputs = spec.inputs
  if (spec.labels !== undefined) fields.labels = spec.labels
  const created = block(spec.kind, fields.name ?? types[spec.kind].label, fields)
  applySettings(created, spec)
  const expectedLanes = lanes(created).length
  if (spec.lists !== undefined) {
    if (!Array.isArray(spec.lists) || spec.lists.length !== expectedLanes) {
      throw new Error(`Expected ${expectedLanes} lane list(s) for ${spec.kind}.`)
    }
    created.lists = spec.lists.map(list => {
      if (!Array.isArray(list)) throw new Error("Each lane in lists must be an array of steps.")
      return list.map(child => makeBlock(child, false))
    })
  } else {
    created.lists = Array.from({ length: expectedLanes }, () => [])
  }
  return created
}

export function normalizeFlow(input) {
  if (!isRecord(input)) throw new Error("Flow must be an object with name, trigger and steps.")
  const name = typeof input.name === "string" ? input.name : "Untitled flow"
  const trigger = input.trigger ? makeBlock(input.trigger, true) : block("manual")
  if (!Array.isArray(input.steps)) throw new Error("Flow steps must be an array.")
  const steps = input.steps.map(step => makeBlock(step, false))
  return readDraft(JSON.stringify({ name, trigger, steps }))
}

export function indexNodes(flow) {
  const entries = [{
    nodeIndex: 0,
    step: flow.trigger,
    list: null,
    indexInList: 0,
    parentNodeIndex: null,
    laneIndex: null
  }]
  function visit(list, parentNodeIndex, laneIndex) {
    list.forEach((step, indexInList) => {
      const nodeIndex = entries.length
      entries.push({ nodeIndex, step, list, indexInList, parentNodeIndex, laneIndex })
      step.lists.forEach((sub, subLane) => visit(sub, nodeIndex, subLane))
    })
  }
  visit(flow.steps, null, null)
  return entries
}

export function serializeNodes(flow) {
  const entries = indexNodes(flow)
  const indexByStep = new Map(entries.map(entry => [entry.step, entry.nodeIndex]))
  return entries.map(entry => {
    const { step } = entry
    const item = {
      nodeIndex: entry.nodeIndex,
      kind: step.kind,
      group: types[step.kind].group,
      name: step.name,
      caption: caption(step),
      text: step.text,
      parentNodeIndex: entry.parentNodeIndex,
      laneIndex: entry.laneIndex,
      indexInList: entry.indexInList
    }
    if (step.role !== undefined) item.role = step.role
    if (step.time !== undefined) item.time = step.time
    if (step.days !== undefined) item.days = step.days
    if (step.event !== undefined) item.event = step.event
    if (step.threshold !== undefined) item.threshold = step.threshold
    if (step.limit !== undefined) item.limit = step.limit
    if (step.key !== undefined) item.key = step.key
    Object.assign(item, serializeSettings(step))
    if (step.lists.length) {
      item.lanes = lanes(step).map((label, i) => ({
        laneIndex: i,
        label,
        stepCount: step.lists[i].length
      }))
    }
    if (entry.nodeIndex > 0) {
      const available = sources(flow, step).map(src => ({
        nodeIndex: indexByStep.get(src),
        name: src.name,
        key: outputKey(src) ?? null
      }))
      item.availableOutputs = available
      const err = connectionError(flow, step)
      if (err) item.connectionError = err
    }
    return item
  })
}

export function summarizeFlow(flow, selectedNodeIndex = null) {
  const nodes = serializeNodes(flow)
  const issue = problem(flow) ?? null
  return {
    name: flow.name,
    valid: issue === null,
    problem: issue,
    nodeCount: nodes.length,
    selectedNodeIndex: selectedNodeIndex !== null && nodes[selectedNodeIndex] ? selectedNodeIndex : null,
    nodes,
    flow
  }
}

export function findPatternCard(cards, name) {
  if (typeof name !== "string" || !name.trim()) throw new Error("Provide a pattern name.")
  const target = name.trim().toLowerCase()
  const exact = cards.find(card => card.name.toLowerCase() === target)
  if (exact) return exact
  const partial = cards.filter(card => card.name.toLowerCase().includes(target))
  if (partial.length === 1) return partial[0]
  if (partial.length > 1) {
    throw new Error(`Ambiguous pattern "${name}". Did you mean: ${partial.slice(0, 5).map(c => c.name).join(", ")}?`)
  }
  throw new Error(`Unknown pattern "${name}". Use list_patterns to browse available patterns.`)
}

export function buildWorkflow(args, cards) {
  if (!isRecord(args)) throw new Error("Provide a description, pattern, template, or flow.")
  const modes = ["description", "pattern", "template", "flow"].filter(k => args[k] !== undefined)
  if (modes.length === 0) throw new Error("Provide one of: description, pattern, template, or flow.")
  if (modes.length > 1) throw new Error("Provide only one of: description, pattern, template, or flow.")
  if (args.description !== undefined) {
    if (typeof args.description !== "string") throw new Error("description must be a string.")
    return describe(args.description, cards)
  }
  if (args.pattern !== undefined) {
    const card = findPatternCard(cards, args.pattern)
    return readDraft(JSON.stringify(patternFlow(card)))
  }
  if (args.template !== undefined) {
    if (typeof args.template !== "string" || !Object.hasOwn(templates, args.template)) {
      throw new Error("Unknown template. Choose one of: " + Object.keys(templates).join(", ") + ".")
    }
    return readDraft(JSON.stringify(templates[args.template]()))
  }
  return normalizeFlow(args.flow)
}

function getEntry(entries, nodeIndex, label = "nodeIndex") {
  if (!Number.isInteger(nodeIndex) || nodeIndex < 0 || nodeIndex >= entries.length) {
    throw new Error(`Invalid ${label}: ${nodeIndex}. Valid indices are 0..${entries.length - 1}.`)
  }
  return entries[nodeIndex]
}

export function resolveSlot(flow, entries, position = {}) {
  const { afterNodeIndex, parentNodeIndex, laneIndex, index } = position
  if (afterNodeIndex !== undefined && parentNodeIndex !== undefined) {
    throw new Error("Specify either afterNodeIndex or parentNodeIndex, not both.")
  }
  if (afterNodeIndex !== undefined) {
    const entry = getEntry(entries, afterNodeIndex, "afterNodeIndex")
    if (entry.nodeIndex === 0) return { list: flow.steps, index: 0 }
    return { list: entry.list, index: entry.indexInList + 1 }
  }
  if (parentNodeIndex !== undefined) {
    const parent = getEntry(entries, parentNodeIndex, "parentNodeIndex")
    if (!parent.step.lists.length) {
      throw new Error(`Block "${parent.step.name}" (${parent.step.kind}) does not contain nested lanes.`)
    }
    const lane = laneIndex ?? 0
    if (!Number.isInteger(lane) || lane < 0 || lane >= parent.step.lists.length) {
      throw new Error(`Invalid laneIndex ${lane} for "${parent.step.name}". Valid range: 0..${parent.step.lists.length - 1}.`)
    }
    const list = parent.step.lists[lane]
    const pos = index === undefined ? list.length : Math.max(0, Math.min(list.length, index))
    return { list, index: pos }
  }
  const pos = index === undefined ? flow.steps.length : Math.max(0, Math.min(flow.steps.length, index))
  return { list: flow.steps, index: pos }
}

function cloneAndValidate(flow, mutate) {
  const next = readDraft(JSON.stringify(flow))
  const outcome = mutate(next)
  const validated = readDraft(JSON.stringify(next))
  const entries = indexNodes(validated)
  let selectedNodeIndex = outcome?.selectedNodeIndex ?? null
  if (outcome?.selectedStep) {
    const rawEntries = indexNodes(next)
    const found = rawEntries.find(e => e.step === outcome.selectedStep)
    selectedNodeIndex = found ? found.nodeIndex : null
  }
  if (selectedNodeIndex !== null && !entries[selectedNodeIndex]) selectedNodeIndex = null
  return { flow: validated, selectedNodeIndex, meta: outcome?.meta ?? {} }
}

export function applyRenameWorkflow(flow, { name }) {
  if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\r\n]/.test(name)) {
    throw new Error("Give the flow a single-line name of 1 to 80 characters.")
  }
  return cloneAndValidate(flow, next => {
    next.name = name.trim()
    return { selectedNodeIndex: null }
  })
}

export function applySetTrigger(flow, args) {
  if (!isRecord(args)) throw new Error("Provide trigger fields.")
  return cloneAndValidate(flow, next => {
    const kind = args.kind ?? next.trigger.kind
    if (!Object.hasOwn(types, kind) || !isTrigger(kind)) {
      throw new Error("Trigger kind must be one of: manual, schedule, pull, push.")
    }
    const base = kind === next.trigger.kind ? next.trigger : block(kind)
    if (args.name !== undefined) base.name = String(args.name)
    if (args.text !== undefined) base.text = String(args.text)
    if (kind === "schedule") {
      if (args.time !== undefined) base.time = String(args.time)
      if (args.days !== undefined) base.days = String(args.days)
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(base.time) || !Object.hasOwn(days, base.days)) {
        throw new Error("Schedule trigger requires HH:MM UTC time and days in: " + Object.keys(days).join(", ") + ".")
      }
    }
    if (kind === "pull" && args.event !== undefined) {
      base.event = String(args.event)
      if (!Object.hasOwn(events, base.event)) {
        throw new Error("Pull request event must be one of: " + Object.keys(events).join(", ") + ".")
      }
    }
    if ((kind === "pull" || kind === "push") && (base.text.length > 255 || /\s/.test(base.text))) {
      throw new Error("Enter one branch or glob without spaces.")
    }
    next.trigger = base
    return { selectedStep: next.trigger }
  })
}

export function applyAddBlock(flow, args) {
  if (!isRecord(args)) throw new Error("Provide block parameters.")
  return cloneAndValidate(flow, next => {
    const step = makeBlock(args, false)
    const entries = indexNodes(next)
    const slot = resolveSlot(next, entries, args)
    if (!insert(step, slot)) throw new Error("Could not insert block at the requested position.")
    return { selectedStep: step }
  })
}

export function applyInsertPattern(flow, cards, args) {
  if (!isRecord(args)) throw new Error("Provide pattern parameters.")
  const card = findPatternCard(cards, args.pattern)
  const draft = patternFlow(card)
  return cloneAndValidate(flow, next => {
    const entries = indexNodes(next)
    const slot = resolveSlot(next, entries, args)
    slot.list.splice(slot.index, 0, ...draft.steps)
    return { selectedStep: draft.steps[0] ?? null, meta: { insertedPattern: card.name, insertedCount: draft.steps.length } }
  })
}

export function applyUpdateBlock(flow, args) {
  if (!isRecord(args)) throw new Error("Provide update parameters.")
  return cloneAndValidate(flow, next => {
    const entries = indexNodes(next)
    const entry = getEntry(entries, args.nodeIndex)
    const step = entry.step
    if (args.name !== undefined) step.name = String(args.name)
    if (args.text !== undefined) step.text = String(args.text)
    if (args.role !== undefined) {
      if (step.role === undefined) throw new Error(`Block kind "${step.kind}" does not have a role field.`)
      step.role = String(args.role)
    }
    if (args.threshold !== undefined) {
      if (!["eval", "suite", "optimizer"].includes(step.kind) || !/^(?:100|[1-9]?\d)$/.test(String(args.threshold))) throw new Error("Set an eval score from 0 to 100.")
      step.threshold = String(args.threshold)
    }
    applySettings(step, args)
    if (args.limit !== undefined && !isControl(step.kind)) {
      if (step.kind !== "repeat") throw new Error("Only repeat blocks have a limit field.")
      step.limit = String(args.limit)
      if (!/^([1-9]|1\d|20)$/.test(step.limit)) throw new Error("Set a repeat limit between 1 and 20.")
    }
    if (args.time !== undefined) {
      if (step.kind !== "schedule") throw new Error("Only schedule triggers have a time field.")
      step.time = String(args.time)
    }
    if (args.days !== undefined) {
      if (step.kind !== "schedule") throw new Error("Only schedule triggers have a days field.")
      step.days = String(args.days)
    }
    if (args.event !== undefined) {
      if (step.kind !== "pull") throw new Error("Only pull triggers have an event field.")
      step.event = String(args.event)
    }
    if (args.laneLabels !== undefined) {
      if (!hasPaths(step.kind)) {
        throw new Error("Only multi-path blocks support laneLabels.")
      }
      if (!Array.isArray(args.laneLabels) || args.laneLabels.length !== step.lists.length) {
        throw new Error(`Provide exactly ${step.lists.length} lane labels.`)
      }
      step.labels = args.laneLabels.map(String)
    }
    return { selectedStep: step }
  })
}

export function applyMoveBlock(flow, args) {
  if (!isRecord(args)) throw new Error("Provide move parameters.")
  return cloneAndValidate(flow, next => {
    const entries = indexNodes(next)
    const entry = getEntry(entries, args.nodeIndex)
    if (entry.nodeIndex === 0) throw new Error("The trigger block cannot be moved.")
    const slot = resolveSlot(next, entries, args)
    if (!insert(entry.step, slot, entry.list)) {
      throw new Error("A block cannot be moved inside itself.")
    }
    return { selectedStep: entry.step }
  })
}

export function applyDuplicateBlock(flow, args) {
  if (!isRecord(args)) throw new Error("Provide duplicate parameters.")
  return cloneAndValidate(flow, next => {
    const entries = indexNodes(next)
    const entry = getEntry(entries, args.nodeIndex)
    if (entry.nodeIndex === 0) throw new Error("The trigger block cannot be duplicated.")
    const copy = cloneStep(next, entry.step)
    const slot = { list: entry.list, index: entry.indexInList + 1 }
    if (!insert(copy, slot)) throw new Error("Could not duplicate block.")
    return { selectedStep: copy }
  })
}

export function applyDeleteBlock(flow, args) {
  if (!isRecord(args)) throw new Error("Provide delete parameters.")
  return cloneAndValidate(flow, next => {
    const entries = indexNodes(next)
    const entry = getEntry(entries, args.nodeIndex)
    if (entry.nodeIndex === 0) throw new Error("The trigger block cannot be deleted; use set_trigger to change it.")
    entry.list.splice(entry.indexInList, 1)
    return { selectedNodeIndex: null, meta: { deletedName: entry.step.name } }
  })
}

export function applyManageLanes(flow, args) {
  if (!isRecord(args)) throw new Error("Provide lane parameters.")
  return cloneAndValidate(flow, next => {
    const entries = indexNodes(next)
    const entry = getEntry(entries, args.nodeIndex)
    const step = entry.step
    if (!hasPaths(step.kind)) {
      throw new Error(`Block "${step.name}" (${step.kind}) does not support adding or removing lanes.`)
    }
    const labels = [...lanes(step)]
    if (args.action === "add") {
      if (step.lists.length >= 6) throw new Error("A block can have at most 6 paths.")
      let label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : ""
      if (!label) {
        let n = 3
        while (labels.some(item => item.trim().toLowerCase() === "path " + n)) n++
        label = "Path " + n
      }
      step.labels = [...labels, label]
      step.lists.push([])
      return { selectedStep: step }
    }
    if (args.action === "rename") {
      const i = args.laneIndex
      if (!Number.isInteger(i) || i < 0 || i >= labels.length) {
        throw new Error(`Invalid laneIndex ${i}. Valid range: 0..${labels.length - 1}.`)
      }
      if (typeof args.label !== "string" || !args.label.trim()) throw new Error("Provide a non-empty lane label.")
      labels[i] = args.label.trim()
      step.labels = labels
      return { selectedStep: step }
    }
    if (args.action === "remove") {
      const i = args.laneIndex
      if (!Number.isInteger(i) || i < 0 || i >= labels.length) {
        throw new Error(`Invalid laneIndex ${i}. Valid range: 0..${labels.length - 1}.`)
      }
      if (step.lists.length <= 2) throw new Error("Keep at least 2 paths.")
      if (step.lists[i].length > 0 && !args.force) {
        throw new Error(`Path "${labels[i]}" is not empty. Delete its blocks first or pass force: true.`)
      }
      labels.splice(i, 1)
      step.labels = labels
      step.lists.splice(i, 1)
      return { selectedStep: step }
    }
    throw new Error('action must be one of: "add", "rename", "remove".')
  })
}

export function applyConnectOutput(flow, args) {
  if (!isRecord(args)) throw new Error("Provide connection parameters.")
  return cloneAndValidate(flow, next => {
    const entries = indexNodes(next)
    const source = getEntry(entries, args.sourceNodeIndex, "sourceNodeIndex")
    const target = getEntry(entries, args.targetNodeIndex, "targetNodeIndex")
    if (target.nodeIndex === 0) throw new Error("Cannot connect an output into the trigger block.")
    if (!(args.pin === undefined ? sources : conditionSources)(next, target.step).includes(source.step)) {
      throw new Error(`Output from "${source.step.name}" is not in scope for "${target.step.name}". Choose an earlier block on the same path.`)
    }
    const token = reference(next, source.step)
    if (args.pin !== undefined) {
      target.step.text = pinText(source.step, target.step, outputKey(source.step), args)
      return { selectedStep: target.step, meta: { token, sourceKey: outputKey(source.step), targetText: target.step.text } }
    }
    const position = args.position ?? "append"
    if (position === "prepend") {
      target.step.text = token + (target.step.text && !/^\s/.test(target.step.text) ? " " : "") + target.step.text
    } else if (position === "append") {
      target.step.text = target.step.text + (target.step.text && !/\s$/.test(target.step.text) ? " " : "") + token
    } else if (position === "replace") {
      target.step.text = token
    } else {
      throw new Error('position must be one of: "append", "prepend", "replace".')
    }
    return {
      selectedStep: target.step,
      meta: { token, sourceKey: outputKey(source.step), targetText: target.step.text }
    }
  })
}

export function exportWorkflowSkill(flow) {
  return exportSkill(flow)
}

export function validateWorkflow(flow) {
  const issue = problem(flow) ?? null
  return {
    valid: issue === null,
    error: issue,
    nodeCount: 1 + [...walk(flow.steps)].length
  }
}

export function listBlockTypes() {
  return Object.entries(types).map(([kind, def]) => ({
    kind,
    label: def.label,
    group: def.group,
    color: def.color,
    textFieldLabel: def.field,
    defaultText: def.text,
    ...(def.role !== undefined ? { defaultRole: def.role } : {}),
    ...(def.time !== undefined ? { defaultTime: def.time } : {}),
    ...(def.days !== undefined ? { defaultDays: def.days, allowedDays: days } : {}),
    ...(def.event !== undefined ? { defaultEvent: def.event, allowedEvents: events } : {}),
    ...(def.threshold !== undefined ? { defaultThreshold: def.threshold } : {}),
    ...(def.limit !== undefined ? { defaultLimit: def.limit } : {}),
    ...(def.lanes !== undefined ? { defaultLanes: def.lanes } : {}),
    ...describeSettings(kind)
  }))
}

export function listTemplates() {
  return Object.entries(templates).map(([id, make]) => {
    const draft = make()
    return {
      id,
      name: draft.name,
      triggerKind: draft.trigger.kind,
      nodeCount: 1 + [...walk(draft.steps)].length
    }
  })
}
