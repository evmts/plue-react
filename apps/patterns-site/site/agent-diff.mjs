// Tab-local block identity and exact change lists. IDs never enter the saved flow,
// so drafts, exports and revisions stay byte-for-byte what they were.
import { componentChanges } from "./component-diff.mjs"
import { loadStandard } from "./component-library.mjs"
import { lanes } from "./flow.mjs"
import { indexNodes } from "./workflow-ops.mjs"

const TAG = "agentBlockId"
const FIELD_NAMES = {
  name: "name", text: "instructions", role: "role", threshold: "score", limit: "limit", labels: "paths",
  time: "time", days: "days", event: "event", format: "format", fields: "fields", inputs: "inputs", kind: "type"
}

// Run one mutation while every block carries its ID, so moves, copies and
// deletions are traced exactly instead of guessed from names.
export function trace(flow, ids, change, nextId) {
  const tagged = JSON.parse(JSON.stringify(flow))
  indexNodes(tagged).forEach(({ step }, i) => { step[TAG] = ids[i] })
  const outcome = change(tagged)
  const seen = new Set()
  const next = indexNodes(outcome.flow).map(({ step }, i) => {
    let id = i ? step[TAG] : ids[0]
    delete step[TAG]
    if (!id || seen.has(id)) id = nextId()
    seen.add(id)
    return id
  })
  return { ...outcome, ids: next }
}

const signature = step => JSON.stringify({ ...step, lists: undefined, key: undefined })

// Undo and sync replace every step object. Carry an ID to an identical block, or to
// the only block that differs when it kept its place. A same-named newcomer gets a new ID.
export function blockIds() {
  const ids = new WeakMap()
  let count = 0, known = []
  const nextId = () => "b" + ++count
  const place = e => [e.step.kind, e.parentNodeIndex, e.laneIndex, e.indexInList].join()
  function adopt(flow, list) {
    known = indexNodes(flow).map((entry, i) => {
      ids.set(entry.step, list[i])
      return { ...entry, id: list[i] }
    })
  }
  return {
    nextId,
    adopt,
    of: step => ids.get(step) ?? null,
    list: flow => indexNodes(flow).map(({ step }) => ids.get(step)),
    sync(flow) {
      const entries = indexNodes(flow)
      const live = new Set(entries.map(e => e.step))
      const lost = known.filter(k => !live.has(k.step) && k.nodeIndex)
      let fresh = entries.filter(e => e.nodeIndex && !ids.has(e.step))
      fresh = fresh.filter(entry => {
        const i = lost.findIndex(k => signature(k.step) === signature(entry.step))
        if (i >= 0) ids.set(entry.step, lost.splice(i, 1)[0].id)
        return i < 0
      })
      if (fresh.length === 1 && lost.length === 1 && place(fresh[0]) === place(lost[0])) {
        ids.set(fresh.pop().step, lost[0].id)
      }
      for (const { step } of fresh) ids.set(step, nextId())
      ids.set(flow.trigger, "trigger")
      known = entries.map(e => ({ ...e, id: ids.get(e.step) }))
    }
  }
}

function rows({ flow, ids }) {
  const entries = indexNodes(flow)
  return new Map(entries.map((e, i) => [ids[i], {
    ...e, id: ids[i], parentId: e.parentNodeIndex === null ? null : ids[e.parentNodeIndex],
    siblings: e.list?.map(step => ids[entries.findIndex(x => x.step === step)]) ?? []
  }]))
}

// The fewest siblings that must move to turn one order into the other. Swapping two
// neighbors reads both ways, so prefer the blocks the edit named.
function displaced(before, after, named) {
  const rest = after.filter(id => !named.has(id)).map(id => before.indexOf(id))
  if (after.length === before.length && after.some((id, i) => id !== before[i]) && rest.every((n, i) => !i || rest[i - 1] < n)) {
    const kept = after.filter(id => named.has(id))
    if (kept.length === 1) return kept
  }
  const order = after.map(id => before.indexOf(id))
  const best = order.map(() => 1), from = order.map(() => -1)
  let end = -1
  order.forEach((value, i) => {
    for (let j = 0; j < i; j++) {
      if (order[j] < value && best[j] + 1 > best[i]) { best[i] = best[j] + 1; from[i] = j }
    }
    if (end < 0 || best[i] > best[end]) end = i
  })
  const kept = new Set()
  while (end >= 0) { kept.add(after[end]); end = from[end] }
  return after.filter(id => !kept.has(id))
}

function fieldChanges(before, after, load) {
  const show = (step, field) => {
    const value = field === "labels" ? lanes(step).join(", ") : step[field]
    return value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value)
  }
  const component = before.text === after.text ? null : componentChanges(before, after, load)
  return [...new Set(["labels", ...Object.keys(before), ...Object.keys(after)])]
    .filter(field => !["lists", "key"].includes(field) && show(before, field) !== show(after, field))
    .flatMap(field => field === "text" && component ? component
      : { field, label: FIELD_NAMES[field] ?? field, before: show(before, field), after: show(after, field) })
}

/**
 * List what changed between two `{ flow, ids }` versions in canvas order. A container's
 * contents count as `inside` when they were added or removed with it. `load(id)` finds
 * the component definition that names its settings.
 */
export function diffFlows(before, after, named = new Set(), load = loadStandard) {
  const old = rows(before), now = rows(after), changes = []
  const inside = (map, other, row) => [...map.values()].filter(({ id, parentId }) => {
    if (other.has(id)) return false
    while (parentId && parentId !== row.id) parentId = map.get(parentId).parentId
    return parentId === row.id
  }).length
  const moved = new Set()
  const lists = new Map()
  for (const row of now.values()) {
    const was = old.get(row.id)
    if (!was || !row.list) continue
    if (was.parentId !== row.parentId) moved.add(row.id)
    else if (was.laneIndex !== row.laneIndex) {
      // Removing a path renumbers its neighbors without moving their blocks.
      if (!row.parentId || old.get(row.parentId).step.lists.length === now.get(row.parentId).step.lists.length) moved.add(row.id)
    } else lists.set(row.list, [was.siblings, row.siblings])
  }
  for (const [was, is] of lists.values()) {
    const shared = is.filter(id => was.includes(id))
    for (const id of displaced(was.filter(id => shared.includes(id)), shared, named)) moved.add(id)
  }
  for (const row of now.values()) {
    const was = old.get(row.id)
    const base = { id: row.id, name: row.step.name, kind: row.step.kind, at: row.nodeIndex }
    if (!was) {
      if (row.parentId && !old.has(row.parentId)) continue
      changes.push({ ...base, type: "added", inside: inside(now, old, row), fields: [] })
      continue
    }
    const fields = fieldChanges(was.step, row.step, load)
    if (moved.has(row.id)) changes.push({ ...base, type: "moved", fields })
    else if (fields.length) changes.push({ ...base, type: "updated", fields })
  }
  for (const row of old.values()) {
    if (now.has(row.id) || (row.parentId && !now.has(row.parentId))) continue
    let prior = [...old.values()].slice(0, row.nodeIndex).reverse().find(x => now.has(x.id))
    changes.push({
      id: row.id, name: row.step.name, kind: row.step.kind, type: "removed", fields: [],
      inside: inside(old, now, row), afterId: prior.id, at: now.get(prior.id).nodeIndex + .5,
      gap: { parentId: row.parentId, laneIndex: row.laneIndex ?? 0, index: row.siblings.slice(0, row.indexInList).filter(id => now.has(id)).length }
    })
  }
  changes.sort((a, b) => a.at - b.at)
  return {
    renamed: before.flow.name === after.flow.name ? null : after.flow.name,
    kept: [...now.keys()].filter(id => id !== "trigger" && old.has(id)).length,
    changes: changes.map(({ at, ...change }, i) => ({ number: i + 1, ...change }))
  }
}

export const verbs = { added: "Added", updated: "Updated", moved: "Moved", removed: "Removed" }
const lower = s => s[0].toLowerCase() + s.slice(1)
export const plans = { added: "Add", updated: "Update", moved: "Move", removed: "Remove" }
export const changeText = (c, words = verbs) => words[c.type] + " " + c.name +
  (c.inside ? " and " + c.inside + " inside" : "") +
  (c.fields.length ? " · " + c.fields.map(f => f.label).join(", ") : "")

export function summarizeDiff({ renamed, changes }) {
  const parts = renamed ? ["Renamed flow to " + renamed] : []
  if (changes.length === 1) parts.push(changeText(changes[0]))
  else for (const type of Object.keys(verbs)) {
    const n = changes.filter(c => c.type === type).length
    if (n) parts.push(verbs[type] + " " + n)
  }
  return parts.length ? parts.map((s, i) => i ? lower(s) : s).join(", ") : "No changes"
}

/** Where a proposed block will land, as a gap in the current flow. Null inside a proposed container. */
export function landing(before, after, id) {
  const row = rows(after).get(id), old = rows(before)
  if (!row?.list || (row.parentId && !old.has(row.parentId))) return null
  const lane = row.laneIndex ?? 0
  const list = row.parentId ? old.get(row.parentId).step.lists[lane] : before.flow.steps
  if (!list) return null
  for (const prior of row.siblings.slice(0, row.indexInList).reverse()) {
    const was = old.get(prior)
    if (was && was.list === list && prior !== id) return { list, index: was.indexInList + 1 }
  }
  return { list, index: 0 }
}

/** Apply several edits to a private copy. Later edits index into the result of earlier ones. */
export function planChanges(base, changes, run, nextId, load) {
  if (!Array.isArray(changes) || !changes.length || changes.length > 20) throw new Error("Propose 1 to 20 changes.")
  let next = base
  const named = new Set()
  changes.forEach((change, i) => {
    try { next = trace(next.flow, next.ids, flow => run(flow, change), nextId) }
    catch (error) { throw new Error(`Change ${i + 1}: ${error.message}`) }
    if (change.tool === "move_block") named.add(next.ids[next.selectedNodeIndex])
  })
  const plan = { flow: next.flow, ids: next.ids, diff: diffFlows(base, next, named, load) }
  if (!plan.diff.changes.length && !plan.diff.renamed) throw new Error("These changes leave the flow as it is.")
  return plan
}
