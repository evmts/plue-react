import { compose } from "./composer.mjs"
import { openRun } from "./playback.mjs"
import { addInput, bindings, connect, editInput, highlight } from "./connections.mjs"
import { download, skillFiles } from "./skill-io.mjs"
import { readUrlFlow } from "./share.mjs"
import { library } from "./guide.mjs"
import { patternFlow } from "./patterns.mjs"
import { block, cloneStep, diagnose, insert, isTrigger, lanes, readDraft, skillName, templates } from "./flow.mjs"
import { draw } from "./canvas.mjs"
import { icon } from "./icons.mjs"
import { palette, picker, settings, skillPanel, templatePanel } from "./panels.mjs"

const $ = selector => document.querySelector(selector)
const canvas = $("#canvas"), world = $("#world"), popup = $("#popup"), inspector = $("#inspector")
const cards = JSON.parse($("#catalog-data").textContent).sections.flatMap(section => section.items)
const compact = matchMedia("(max-width: 1100px)")
const key = "smithers.patterns.draft.v1"
let flow = templates.review(), restored = false
try {
  const raw = localStorage.getItem(key)
  if (raw) {
    flow = readDraft(raw)
    restored = true
  }
} catch {
  $("#saved").textContent = "Draft unavailable"
}
let selected = !compact.matches && !restored ? flow.steps[0] : null
let view, target, moving, noticeTimer, gesture, openGuide
let scale = 1, tx = 0, ty = 0, lastField
const past = [], future = []

for (const el of document.querySelectorAll("[data-icon]")) {
  el.insertAdjacentHTML("afterbegin", icon(el.dataset.icon, el.dataset.icon === "pen" ? 15 : 17))
  if (!el.textContent && el.title) el.setAttribute("aria-label", el.title)
}

function hideNotice() {
  clearTimeout(noticeTimer)
  $("#notice").hidden = true
}

function notify(message, sticky = false) {
  clearTimeout(noticeTimer)
  $("#notice").hidden = false
  $("#notice").textContent = message
  if (!sticky) noticeTimer = setTimeout(() => { $("#notice").hidden = true }, 3800)
}

function persist() {
  try {
    localStorage.setItem(key, JSON.stringify(flow))
    // Reload the edited draft instead of replaying the original link.
    if (/^#(flow|pattern)=/.test(location.hash) || location.search.includes("pattern=")) {
      const url = new URL(location.href)
      if (/^#(flow|pattern)=/.test(url.hash)) url.hash = ""
      url.searchParams.delete("pattern")
      window.history.replaceState(window.history.state, "", url)
    }
    $("#saved").innerHTML = icon("check", 15) + "Saved locally"
  } catch {
    $("#saved").textContent = "Unsaved"
    notify("Local storage unavailable. Save a draft from Templates.")
  }
  $('[data-action="undo"]').disabled = !past.length
  $('[data-action="redo"]').disabled = !future.length
}

function checkpoint(field, snapshot) {
  if (!field || field !== lastField) {
    past.push(snapshot ?? JSON.stringify(flow))
    if (past.length > 80) past.shift()
  }
  lastField = field
  future.length = 0
}

function history(from, to) {
  if (!from.length) return
  to.push(JSON.stringify(flow))
  lastField = null
  flow = readDraft(from.pop())
  update(null)
}

function camera() {
  world.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`
  canvas.style.backgroundPosition = `${tx}px ${ty}px`
  canvas.style.backgroundSize = 20 * Math.max(scale, .65) + "px " + 20 * Math.max(scale, .65) + "px"
  $("#percent").textContent = Math.round(scale * 100) + "%"
}

function fit() {
  const w = canvas.clientWidth, h = canvas.clientHeight
  scale = Math.max(.35, Math.min(1, (w - 16) / view.w, (h - 132) / view.h))
  tx = (w - view.w * scale) / 2
  ty = Math.max(68, (h - view.h * scale) / 2)
  camera()
}

function zoom(value, x = canvas.clientWidth / 2, y = canvas.clientHeight / 2) {
  const next = Math.min(2, Math.max(.25, value))
  tx = x - (x - tx) * next / scale
  ty = y - (y - ty) * next / scale
  scale = next
  camera()
}

function paint(refresh = true) {
  $('[data-action="skill-settings"]').classList.toggle("configured", !!flow.skill)
  view = draw(flow, selected, canvas.clientWidth < 580)
  world.innerHTML = view.html
  if (refresh) highlight(flow, selected, view.nodes)
  $("#count").textContent = view.nodes.length + (view.nodes.length === 1 ? " block" : " blocks")
  if ($("#name").value !== flow.name) $("#name").value = flow.name
}

function select(step) {
  selected = step
  inspector.hidden = !step
  inspector.innerHTML = step ? settings(step, bindings(flow, step, view.nodes)) : ""
  highlight(flow, step, view.nodes)
  for (const el of world.querySelectorAll("[data-node]")) {
    el.setAttribute("aria-pressed", String(view.nodes[el.dataset.node].step === step))
  }
  $("#library").classList.remove("open")
}

function update(step, refit = true) {
  paint(false)
  select(step)
  persist()
  if (refit) fit()
}

function modal(html, css = "") {
  hideNotice()
  popup.className = css
  popup.innerHTML = html
  if (!popup.open) popup.showModal()
}

function choose(slot) {
  target = slot
  modal(picker(), "picker")
}

function after(step) {
  const list = view.nodes.find(n => n.step === step)?.list
  return list ? { list, index: list.indexOf(step) + 1 } : { list: flow.steps, index: step ? 0 : flow.steps.length }
}

function add(step, slot = after(selected), from) {
  if (!Array.isArray(step) && isTrigger(step.kind)) {
    checkpoint()
    flow.trigger = step
  } else {
    const before = JSON.stringify(flow)
    if (Array.isArray(step)) slot.list.splice(slot.index, 0, ...step)
    else if (!insert(step, slot, from)) return notify("A block can’t go inside itself.")
    const afterJson = JSON.stringify(flow)
    if (afterJson === before) return
    try {
      readDraft(afterJson)
    } catch {
      flow = readDraft(before)
      update(null)
      return notify("Keep flows within 200 blocks and 16 nested levels.")
    }
    checkpoint(null, before)
  }
  update(Array.isArray(step) ? null : step)
}

function changeTrigger(kind) {
  if (kind === flow.trigger.kind) return select(flow.trigger)
  add(block(kind))
}

function load(next) {
  checkpoint()
  flow = next
  update(null)
  notify("Flow opened. Undo restores your previous draft.")
}

function reportIssue(issue) {
  if (issue.step && selected !== issue.step) select(issue.step)
  notify(issue.message)
  if (issue.field === "flow-name") {
    $("#name").focus()
    $("#name").select()
  } else if (issue.field && !compact.matches) {
    inspector.querySelector(`[data-field="${issue.field}"]`)?.focus()
  }
}

function cancelMove() {
  moving = null
  canvas.classList.remove("moving")
  hideNotice()
}

function browse(slot, insertOnly = false) {
  hideNotice()
  popup.close()
  target = slot
  openGuide ??= library($("#guide"), cards)
  openGuide(insertOnly)
}

const files = skillFiles({ current: () => flow, load, modal, popup, notify, reportIssue })
const actions = {
  ...files.actions,
  "skill-settings": () => modal(skillPanel(flow.skill), "skill-panel"),
  "save-skill-settings": () => {
    const form = $("#skill-settings")
    const data = new FormData(form)
    const skill = {}
    for (const name of ["allowedTools", "model"]) {
      const value = data.get(name).trim()
      if (value) skill[name] = value
    }
    const caps = data.get("capabilities").split(/[,\s]+/).filter(Boolean)
    if (caps.length > 32 || caps.some(cap => cap.length > 80)) {
      form.querySelector("[role=alert]").textContent = "Use up to 32 capabilities of 80 characters each."
      return form.elements.capabilities.focus()
    }
    if (caps.length) skill.capabilities = caps
    if (data.has("disableModelInvocation")) skill.disableModelInvocation = true
    checkpoint()
    if (Object.keys(skill).length) flow.skill = skill
    else delete flow.skill
    popup.close()
    paint()
    persist()
  },
  "add-input": () => {
    if (selected.inputs?.length >= 8) return
    checkpoint()
    addInput(flow)
    update(selected, false)
    inspector.querySelector('[data-input-index]:last-of-type [data-input-field=key]').select()
  },
  generate: () => { hideNotice(); compose(cards, load) },
  play: () => {
    const issue = diagnose(flow)
    if (issue) return reportIssue(issue)
    hideNotice()
    select(null)
    openRun(flow, notify, download)
  },
  undo: () => history(past, future),
  redo: () => history(future, past),
  rename: () => { $("#name").focus(); $("#name").select() },
  in: () => zoom(scale * 1.2),
  out: () => zoom(scale / 1.2),
  reset: () => zoom(1),
  fit,
  new: () => load(templates.blank()),
  templates: () => modal(templatePanel()),
  guide: () => browse(after(selected)),
  patterns: () => browse(target, true),
  extend: () => {
    checkpoint()
    const labels = lanes(selected)
    let next = 3
    while (labels.some(label => label.trim().toLowerCase() === "path " + next)) next++
    selected.labels = [...labels, "Path " + next]
    selected.lists.push([])
    update(selected)
  },
  close: button => button.closest("dialog").close(),
  deselect: () => select(null),
  library: () => { select(null); $("#library").classList.add("open") },
  "close-library": () => $("#library").classList.remove("open"),
  after: () => choose(after(selected)),
  move: () => {
    moving = view.nodes.find(n => n.step === selected)
    select(null)
    canvas.classList.add("moving")
    notify("Choose a + to move this block. Tap the canvas to cancel.", true)
  },
  delete: () => {
    const { list, index } = after(selected)
    checkpoint()
    list.splice(index - 1, 1)
    update(null)
    notify("Block removed. Undo to restore.")
  },
  duplicate: () => add(cloneStep(flow, selected)),
  save: () => download(JSON.stringify(flow, null, 2), skillName(flow.name) + ".json", "application/json"),
  load: () => $("#import").click()
}

document.addEventListener("click", event => {
  const el = event.target.closest("button")
  if (!el) return
  const { action, node, slot, kind, pattern } = el.dataset
  if (moving) {
    const source = moving
    cancelMove()
    if (slot !== undefined) return add(source.step, view.slots[slot], source.list)
  }
  if (node !== undefined) return select(view.nodes[node].step)
  if (slot !== undefined) return choose(view.slots[slot])
  if (pattern !== undefined) {
    const card = cards[el.closest("article").dataset.index]
    if (pattern === "link") return files.copyPattern(card, el)
    const draft = patternFlow(card)
    $("#guide").close()
    if (pattern === "open") return load(draft)
    return add(draft.steps, target)
  }
  if (kind) {
    if (isTrigger(kind)) return changeTrigger(kind)
    const slot = popup.open ? target : after(selected)
    popup.close()
    return add(block(kind), slot)
  }
  if (!action) return
  if (action.startsWith("drop-")) {
    const i = Number(action.slice(5))
    if (!selected.lists[i].length && selected.lists.length > 2) {
      checkpoint()
      selected.labels.splice(i, 1)
      selected.lists.splice(i, 1)
      update(selected)
    }
    return
  }
  if (action.startsWith("lane-")) {
    const list = selected.lists[Number(action.slice(5))]
    return choose({ list, index: list.length })
  }
  if (action.startsWith("template-")) {
    popup.close()
    return load(templates[action.slice(9)]())
  }
  if (action.startsWith("remove-input-")) {
    checkpoint()
    selected.inputs.splice(Number(action.slice(13)), 1)
    if (!selected.inputs.length) delete selected.inputs
    return update(selected, false)
  }
  if (action === "save-skill-settings") event.preventDefault()
  actions[action](el)
})

$("#import").onchange = event => {
  files.openFile(event.target.files[0])
  event.target.value = ""
}

// A near miss on either sidebar must not navigate away from the editor.
for (const type of ["dragover", "drop"]) {
  document.addEventListener(type, event => {
    if (!event.dataTransfer.types.includes("Files") || canvas.contains(event.target)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = "none"
  })
}
canvas.addEventListener("dragover", event => {
  if (!event.dataTransfer.types.includes("Files")) return
  event.preventDefault()
  event.dataTransfer.dropEffect = "copy"
  canvas.classList.add("drop-file")
})
canvas.addEventListener("dragleave", event => {
  if (!canvas.contains(event.relatedTarget)) canvas.classList.remove("drop-file")
})
canvas.addEventListener("drop", event => {
  canvas.classList.remove("drop-file")
  if (!event.dataTransfer.files.length) return
  event.preventDefault()
  const [file] = event.dataTransfer.files
  if (!/\.(md|markdown|json)$/i.test(file.name)) return notify("Drop a SKILL.md or JSON draft.")
  cancelMove()
  files.openFile(file)
})

document.addEventListener("input", ({ target: el }) => {
  if (el.id === "find") $("#palette").innerHTML = palette(el.value)
  if (el.hasAttribute("data-lane") && el.value.trim()) {
    checkpoint(el)
    selected.labels = [...lanes(selected)]
    selected.labels[Number(el.dataset.lane)] = el.value
    paint()
    persist()
  }
  if (el.dataset.inputField) {
    if (editInput(flow, el, checkpoint)) {
      el.defaultValue = el.value
      paint()
      persist()
    }
    return
  }
  const field = el.dataset.field
  if (field === "kind") return changeTrigger(el.value)
  if (el.id === "name") {
    checkpoint(el)
    flow.name = el.value
    persist()
  } else if (field) {
    checkpoint(el)
    if (field === "format") {
      selected.format = el.value
      if (el.value === "text") {
        delete selected.format
        delete selected.fields
      }
      update(selected, false)
      inspector.querySelector("[data-field=format]").focus()
      return
    }
    selected[field] = el.value
    if (field === "text" && !["push", "pull"].includes(selected.kind)) highlight(flow, selected, view.nodes)
    else paint()
    persist()
  }
})
document.addEventListener("focusout", ({target: el}) => {
  if (el.dataset.inputField && el.getAttribute("aria-invalid") === "true") {
    el.value = el.defaultValue
    el.removeAttribute("aria-invalid")
    $(".named-inputs [role=alert]").textContent = ""
  }
  if (el.hasAttribute("data-lane") && !el.value.trim() && selected) el.value = lanes(selected)[Number(el.dataset.lane)]
  lastField = null
})

document.addEventListener("keydown", event => {
  if ($("dialog[open]")) return
  if (event.key === "Escape") {
    if (gesture) finish({ id: gesture.id, pointerId: gesture.id, type: "pointercancel" })
    cancelMove()
    select(null)
    event.target.blur()
  }
  if (event.target.matches("input,textarea,select")) {
    if (event.key === "Enter" && event.target.matches("input")) event.target.blur()
    return
  }
  if (event.key === "/") {
    event.preventDefault()
    if (getComputedStyle($("#library")).display === "none") actions.library()
    $("#find").focus()
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
    event.preventDefault()
    cancelMove()
    event.shiftKey ? actions.redo() : actions.undo()
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "y") {
    event.preventDefault()
    cancelMove()
    actions.redo()
  }
})

canvas.addEventListener("wheel", event => {
  event.preventDefault()
  if (event.ctrlKey || event.metaKey) {
    const bounds = canvas.getBoundingClientRect()
    zoom(scale * Math.exp(-event.deltaY * .01), event.clientX - bounds.left, event.clientY - bounds.top)
  } else {
    tx -= event.deltaX
    ty -= event.deltaY
    camera()
  }
}, { passive: false })

function destination(x, y, trigger) {
  const bounds = canvas.getBoundingClientRect()
  if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return
  const cx = (x - bounds.left - tx) / scale, cy = (y - bounds.top - ty) / scale
  if (trigger) return { el: $('[data-node="0"]') }
  const node = document.elementFromPoint(x, y)?.closest("[data-node]")
  if (node) return { el: node, slot: after(view.nodes[node.dataset.node].step) }
  let closest = Infinity, match
  view.slots.forEach((slot, i) => {
    const distance = Math.hypot(slot.x - cx, slot.y - cy)
    if (distance < closest) {
      closest = distance
      match = { el: world.querySelector(`[data-slot="${i}"]`), slot }
    }
  })
  return match
}

document.addEventListener("pointerdown", event => {
  if (event.button !== 0 || !event.isPrimary || $("dialog[open]") || moving) return
  const el = event.target.closest(".node, .tile")
  if (el?.dataset.node === "0" || (!el && event.target !== canvas)) return
  if (el?.matches(".tile") && event.pointerType === "touch") return
  const source = el && view.nodes[el.dataset.node]
  gesture = { el, source, id: event.pointerId, x: event.clientX, y: event.clientY, tx, ty }
})

document.addEventListener("pointermove", event => {
  const g = gesture
  if (!g || g.id !== event.pointerId) return
  const dx = event.clientX - g.x, dy = event.clientY - g.y
  if (!g.drag && Math.hypot(dx, dy) < 5) return
  if (!g.drag) {
    g.drag = true
    try { canvas.setPointerCapture(event.pointerId) } catch {}
    if (g.el) {
      g.ghost = g.el.cloneNode(true)
      g.ghost.classList.add("ghost")
      document.body.append(g.ghost)
      canvas.classList.add("moving")
    }
  }
  if (!g.el) {
    tx = g.tx + dx
    ty = g.ty + dy
    return camera()
  }
  g.ghost.style.left = event.clientX + 12 + "px"
  g.ghost.style.top = event.clientY + 12 + "px"
  g.dest?.el.classList.remove("drop")
  g.dest = destination(event.clientX, event.clientY, !g.source && isTrigger(g.el.dataset.kind))
  g.dest?.el.classList.add("drop")
})

function finish(event) {
  const g = gesture
  if (!g || g.id !== event.pointerId) return
  gesture = null
  g.ghost?.remove()
  canvas.classList.remove("moving")
  g.dest?.el.classList.remove("drop")
  if (event.type === "pointercancel") return
  if (!g.drag && !g.el) select(null)
  if (!g.dest) return
  if (g.source) add(g.source.step, g.dest.slot, g.source.list)
  else if (isTrigger(g.el.dataset.kind)) changeTrigger(g.el.dataset.kind)
  else add(block(g.el.dataset.kind), g.dest.slot)
}
document.addEventListener("pointerup", finish)
document.addEventListener("pointercancel", finish)
canvas.addEventListener("click", e => {
  if (e.target === canvas && moving) cancelMove()
})
for (const dialog of [popup, $("#guide")]) {
  dialog.addEventListener("click", e => {
    if (e.target !== dialog) return
    const rect = dialog.getBoundingClientRect()
    if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) dialog.close()
  })
}

connect(() => ({ flow, selected, nodes: view.nodes }), checkpoint, update, notify)
$("#palette").innerHTML = palette()
if (restored) $("#saved").innerHTML = icon("check", 15) + "Saved locally"
paint()
select(selected)
new ResizeObserver(() => { paint(); fit() }).observe(canvas)

async function openLink() {
  const href = location.href
  try {
    const linked = await readUrlFlow(location, cards)
    if (!linked || location.href !== href) return
    for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close()
    cancelMove()
    checkpoint()
    flow = linked.flow
    // A visit alone should never overwrite the local draft. Edits save as usual.
    paint(false)
    select(null)
    fit()
    $("#saved").textContent = ""
    $('[data-action="undo"]').disabled = false
    $('[data-action="redo"]').disabled = true
    notify(linked.source === "pattern" ? "Opened pattern." : "Opened shared flow.")
  } catch {
    notify("Couldn’t open this flow link.")
  }
}
window.addEventListener("hashchange", openLink)
openLink()
