import { readDraft } from "./flow.mjs"
import { esc } from "./icons.mjs"

const key = "smithers.patterns.variants.v1"

// Variant identity stays out of exported flows, pasted JSON and share links.
export function originFor(flow, builtin = false) {
  const origin = flow.name.trim() || "Untitled flow"
  return { origin, family: builtin ? "builtin:" + origin : crypto.randomUUID(), currentId: null, builtIn: builtin }
}

function readShelf() {
  const stored = JSON.parse(localStorage.getItem(key) || '{"items":[]}')
  if (!Array.isArray(stored?.items) || stored.items.some(row =>
    !row || !["id", "name", "origin", "family", "raw"].every(field => typeof row[field] === "string"))) {
    throw new Error("Cannot read local variants.")
  }
  return stored
}

export function variantsFor(flow, restored) {
  let context = originFor(flow, !restored)
  let items = []
  try {
    const shelf = readShelf()
    items = shelf.items
    if (restored && typeof shelf.active?.family === "string" && typeof shelf.active.origin === "string") {
      context = shelf.active
    }
  } catch {
    // Draft recovery still works when the separate variants store is unavailable.
  }

  const current = () => items.find(item => item.id === context.currentId && item.family === context.family)
  function summary(flow) {
    const item = current()
    return {
      origin: context.origin,
      currentId: context.currentId,
      builtIn: context.builtIn,
      dirty: Boolean(item && JSON.stringify(flow) !== item.raw),
      items: items.filter(row => row.family === context.family).map(({ id, name, parentId }) => ({ id, name, parentId }))
    }
  }

  function commit(next, rows) {
    localStorage.setItem(key, JSON.stringify({ active: next, items: rows }))
    items = rows
    context = next
  }

  function save(flow, fork, name, automatic = false) {
    const raw = JSON.stringify(flow)
    readDraft(raw)
    const previous = current()
    const rows = readShelf().items
    if (previous && !fork) {
      const latest = rows.find(item => item.id === previous.id)
      if (latest?.raw !== previous.raw || latest.name !== previous.name || latest.automatic !== previous.automatic) {
        throw new Error("This variant changed in another tab. Fork a new variant to keep your edits.")
      }
    }
    const id = !fork && previous ? previous.id : crypto.randomUUID()
    const parentId = fork ? context.currentId : previous?.parentId ?? null
    const occupied = label => rows.some(item => item.family === context.family && item.id !== id &&
      item.name.toLowerCase() === label.toLowerCase())
    if (name === undefined && !fork) name = previous?.name
    if (name === undefined && (!fork || automatic)) {
      name = "My version"
      for (let n = 2; occupied(name); n++) name = "My version " + n
    }
    if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\r\n]/.test(name)) {
      throw new Error("Enter a variant name of 1 to 80 characters.")
    }
    name = name.trim()
    if (occupied(name)) throw new Error("Choose a different name for this variant.")
    const origin = !context.builtIn && !previous ? flow.name.trim() || context.origin : context.origin
    const next = { ...context, origin, builtIn: false, currentId: id }
    const row = { id, name, parentId, family: next.family, origin: next.origin, raw, automatic }
    commit(next, [row, ...rows.filter(item => item.id !== id)])
    return name
  }

  // The working draft is autosaved independently. Once a version is explicitly
  // saved, further edits can be forked without overwriting that saved version.
  function remember(flow, edited) {
    if (edited && (context.builtIn || current()?.automatic)) return save(flow, false, undefined, true)
    const shelf = readShelf()
    if (shelf.active?.family !== context.family || shelf.active?.currentId !== context.currentId) {
      commit(context, shelf.items)
    }
  }

  function open(id, local = false) {
    const row = items.find(item => item.id === id && (local || item.family === context.family))
    if (!row) throw new Error("Choose a saved variant of the current workflow.")
    return {
      flow: readDraft(row.raw),
      context: { origin: row.origin, family: row.family, currentId: row.id, builtIn: false }
    }
  }

  function panel(flow) {
    const active = current()
    const families = new Map()
    for (const item of items) {
      if (!families.has(item.family)) families.set(item.family, [])
      families.get(item.family).push(item)
    }
    const names = [...families.values()].map(rows =>
      `<optgroup label="${esc(rows[0].origin)}">${rows.map(item =>
        `<option value="${esc(item.id)}">${esc(item.name)}${active === item ? " (current)" : ""}</option>`
      ).join("")}</optgroup>`
    ).join("")
    const hint = context.builtIn ? "Built-in · Edits create your own variant." :
      active ? `${esc(context.origin)} · ${esc(active.name)}${summary(flow).dirty ? " · Draft changes" : ""}` : "Local draft"
    return `<section class="variant-panel">
      <p class="muted">${hint}</p>
      <label>Variant name<input id="variant-name" maxlength="80" placeholder="${esc(active?.name || "Name your copy")}"></label>
      <div class="foot">
        <button class="btn${active ? "" : " primary"}" data-action="fork-variant">Fork new variant</button>
        ${active ? '<button class="btn primary" data-action="save-current">Save current</button>' : ""}
      </div>
      ${names ? `<div class="variant-list"><select id="variant-list" aria-label="Saved variants">
        <option value="">Saved variants on this device</option>${names}
      </select><button class="btn" data-action="open-variant">Open</button></div>` : ""}
      <small role="alert"></small></section>`
  }

  function allFlows() {
    let rows
    try { rows = readShelf().items } catch { return [] }
    return rows.flatMap(row => {
      try { return [readDraft(row.raw)] } catch { return [] }
    })
  }

  return { allFlows, summary, panel, open, save, remember, get context() { return context }, set context(next) { context = next } }
}
