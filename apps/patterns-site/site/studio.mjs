import { compose } from "./composer.mjs"
import { openRun } from "./playback.mjs"
import { addInput, bindings, connect, editInput, highlight } from "./connections.mjs"
import { connectPanel, createMcpBridge } from "./mcp-bridge.mjs"
import { download, skillFiles } from "./skill-io.mjs"
import { readUrlFlow } from "./share.mjs"
import { library } from "./guide.mjs"
import { patternFlow } from "./patterns.mjs"
import { block, cloneStep, diagnose, insert, isTrigger, lanes, problem, readDraft, skillName, templates } from "./flow.mjs"
import {
  applyAddBlock,
  applyConnectOutput,
  applyDeleteBlock,
  applyDuplicateBlock,
  applyInsertPattern,
  applyManageLanes,
  applyMoveBlock,
  applyRenameWorkflow,
  applySetTrigger,
  applyUpdateBlock,
  normalizeFlow,
  summarizeFlow
} from "./workflow-ops.mjs"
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
let view, target, moving, noticeTimer, gesture, openGuide, mcpBridge
let mcpClient = "claude"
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
  mcpBridge?.notifyState()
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
  mcpBridge?.notifyState()
}

let zoomViewport
function fit() {
  zoomViewport = undefined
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
  zoomViewport = { width: canvas.clientWidth, height: canvas.clientHeight }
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
  mcpBridge?.notifyState()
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

function openConnectDialog() {
  modal(connectPanel(mcpBridge.getState(), mcpClient), "connect")
  void mcpBridge.ensureSession()
}

function refreshConnectDialog(state = mcpBridge?.getState()) {
  if (!state) return
  const btn = $('[data-action="connect"]')
  if (btn) {
    btn.classList.toggle("primary", !state.agentConnected)
    btn.classList.toggle("connected", state.agentConnected)
    btn.title = state.agentConnected ? "MCP agent connected" : "Connect MCP to your agent"
    btn.setAttribute("aria-label", btn.title)
  }
  if (popup.open && popup.classList.contains("connect")) {
    const focusedAction = document.activeElement?.dataset.action
    popup.innerHTML = connectPanel(state, mcpClient)
    if (focusedAction) popup.querySelector(`[data-action="${focusedAction}"]`)?.focus()
  }
}

const files = skillFiles({ current: () => flow, load, modal, popup, notify, reportIssue })
const actions = {
  ...files.actions,
  connect: openConnectDialog,
  "skill-settings": () => modal(skillPanel(flow.skill), "skill-panel"),
  "save-skill-settings": () => {
    const form = $("#skill-settings")
    const data = new FormData(form)
    const skill = {}
    const slug = data.get("slug").trim()
    if (slug && skillName(slug) !== slug) {
      form.querySelector("[role=alert]").textContent = "Use lowercase letters, numbers and single hyphens for the skill name."
      return form.elements.slug.focus()
    }
    for (const name of ["slug", "description", "allowedTools", "model"]) {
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
  if (action.startsWith("mcp-client-")) {
    mcpClient = action.slice(11)
    return refreshConnectDialog()
  }
  if (action === "mcp-rotate") {
    void mcpBridge.rotateToken().then(() => notify("Generated a new MCP session token."))
    return
  }
  if (action === "mcp-disconnect") {
    void mcpBridge.disconnect().then(() => notify("MCP session disconnected."))
    return
  }
  if (action === "mcp-reconnect") {
    void mcpBridge.ensureSession()
    return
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

function activeDialogName() {
  if ($("#guide")?.open) return "guide"
  if ($("#composer")?.open) return "composer"
  if ($("#playback")?.open) return "playback"
  if (popup.open) {
    if (popup.classList.contains("connect")) return "connect"
    if (popup.classList.contains("picker")) return "picker"
    if (popup.classList.contains("preview")) return popup.querySelector('[data-action="trigger"].current') ? "trigger" : "preview"
    return "templates"
  }
  return "none"
}

function playbackSnapshot() {
  const dialog = $("#playback")
  if (!dialog?.open) return { open: false, status: "idle", waitingPrompts: [] }
  const status = dialog.querySelector("#run-status")?.textContent?.trim() || "ready"
  const waitingPrompts = [...dialog.querySelectorAll("#trace .question")].map((el, index) => ({
    index,
    message: el.querySelector("p")?.textContent ?? "",
    needsText: Boolean(el.querySelector("textarea")),
    choices: [...el.querySelectorAll("button")].map(btn => btn.textContent ?? "")
  }))
  const trace = [...dialog.querySelectorAll("#trace details")].map(el => ({
    name: el.querySelector("summary b")?.textContent ?? "",
    status: el.dataset.status ?? "",
    output: el.querySelector("div")?.textContent ?? ""
  }))
  return { open: true, status, waitingPrompts, trace }
}

function getStudioState() {
  const selectedIndex = selected ? view.nodes.findIndex(n => n.step === selected) : null
  return {
    ...summarizeFlow(flow, selectedIndex !== null && selectedIndex >= 0 ? selectedIndex : null),
    ui: {
      dialog: activeDialogName(),
      camera: { scale, tx, ty },
      canUndo: past.length > 0,
      canRedo: future.length > 0,
      libraryQuery: $("#find")?.value ?? "",
      playback: playbackSnapshot()
    }
  }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

async function executeStudioCommand(command, args = {}) {
  if (command === "get_studio_state") return getStudioState()

  if (command === "set_workflow") {
    const next = normalizeFlow(args.flow)
    load(next)
    return getStudioState()
  }

  const mutators = {
    rename_workflow: () => applyRenameWorkflow(flow, args),
    set_trigger: () => applySetTrigger(flow, args),
    add_block: () => applyAddBlock(flow, args),
    insert_pattern: () => applyInsertPattern(flow, cards, args),
    update_block: () => applyUpdateBlock(flow, args),
    move_block: () => applyMoveBlock(flow, args),
    duplicate_block: () => applyDuplicateBlock(flow, args),
    delete_block: () => applyDeleteBlock(flow, args),
    manage_lanes: () => applyManageLanes(flow, args),
    connect_output: () => applyConnectOutput(flow, args)
  }

  if (Object.hasOwn(mutators, command)) {
    const outcome = mutators[command]()
    checkpoint()
    flow = outcome.flow
    paint(false)
    const nextSelected = outcome.selectedNodeIndex !== null ? (view.nodes[outcome.selectedNodeIndex]?.step ?? null) : null
    select(nextSelected)
    persist()
    fit()
    return { ...getStudioState(), ...outcome.meta }
  }

  if (command === "ui_control") {
    const act = args.action
    switch (act) {
      case "select_block": {
        if (args.nodeIndex === null || args.nodeIndex === undefined) {
          select(null)
        } else {
          if (!Number.isInteger(args.nodeIndex) || !view.nodes[args.nodeIndex]) {
            throw new Error(`Invalid nodeIndex: ${args.nodeIndex}. Valid range: 0..${view.nodes.length - 1}.`)
          }
          select(view.nodes[args.nodeIndex].step)
        }
        return getStudioState()
      }
      case "undo": {
        if (!past.length) throw new Error("Nothing to undo.")
        history(past, future)
        return getStudioState()
      }
      case "redo": {
        if (!future.length) throw new Error("Nothing to redo.")
        history(future, past)
        return getStudioState()
      }
      case "zoom": {
        if (args.mode === "in") zoom(scale * 1.2)
        else if (args.mode === "out") zoom(scale / 1.2)
        else if (args.mode === "reset") zoom(1)
        else if (args.mode === "fit") fit()
        else if (args.mode === "set" && Number.isFinite(args.scale)) zoom(Number(args.scale))
        else throw new Error("Provide zoom mode: in, out, reset, fit, or set with scale.")
        return getStudioState()
      }
      case "pan": {
        if (Number.isFinite(args.tx)) tx = Number(args.tx)
        if (Number.isFinite(args.ty)) ty = Number(args.ty)
        if (Number.isFinite(args.dx)) tx += Number(args.dx)
        if (Number.isFinite(args.dy)) ty += Number(args.dy)
        camera()
        return getStudioState()
      }
      case "close_dialog": {
        document.querySelectorAll("dialog[open]").forEach(d => d.close())
        return getStudioState()
      }
      case "open_dialog": {
        document.querySelectorAll("dialog[open]").forEach(d => d.close())
        const dialog = args.dialog
        if (dialog === "none") return getStudioState()
        if (dialog === "guide") {
          browse(after(selected))
          if (typeof args.category === "string") {
            const btn = document.querySelector(`#guide .filter[data-filter="${args.category}"]`)
            btn?.click()
          }
          if (typeof args.search === "string") {
            $("#search").value = args.search
            $("#search").dispatchEvent(new Event("input"))
          }
          return getStudioState()
        }
        if (dialog === "templates") {
          actions.templates()
          return getStudioState()
        }
        if (dialog === "composer") {
          actions.generate()
          if (typeof args.description === "string") {
            const box = $("#composer #description")
            if (box) {
              box.value = args.description
              box.dispatchEvent(new Event("input"))
            }
          }
          return getStudioState()
        }
        if (dialog === "preview" || dialog === "trigger") {
          const issue = problem(flow)
          if (issue) throw new Error(issue)
          actions[dialog]()
          return getStudioState()
        }
        if (dialog === "playback") {
          const issue = problem(flow)
          if (issue) throw new Error(issue)
          actions.play()
          return getStudioState()
        }
        if (dialog === "connect") {
          openConnectDialog()
          return getStudioState()
        }
        throw new Error(`Unknown dialog "${dialog}".`)
      }
      case "search_library": {
        const query = typeof args.query === "string" ? args.query : ""
        if (getComputedStyle($("#library")).display === "none") actions.library()
        $("#find").value = query
        $("#palette").innerHTML = palette(query)
        return getStudioState()
      }
      case "notify": {
        if (typeof args.message !== "string" || !args.message.trim()) throw new Error("Provide a notification message.")
        notify(args.message.trim())
        return getStudioState()
      }
      case "run_workflow": {
        const issue = problem(flow)
        if (issue) throw new Error(issue)
        const input = typeof args.input === "string" ? args.input.trim() : ""
        if (!input) throw new Error("Provide trigger input to run the workflow.")
        document.querySelectorAll("dialog[open]").forEach(d => d.close())
        actions.play()
        const field = $("#playback #run-input")
        field.value = input
        const manualBox = $("#playback #manual-paths")
        if (manualBox) manualBox.checked = args.manualPaths !== false
        $("#playback #start-run").click()
        await wait(150)
        return getStudioState()
      }
      case "stop_run": {
        const stopBtn = $("#playback #stop-run")
        if (!stopBtn || stopBtn.hidden) throw new Error("No workflow run is currently active.")
        stopBtn.click()
        await wait(60)
        return getStudioState()
      }
      case "answer_run_prompt": {
        const question = $("#playback #trace .question")
        if (!question) throw new Error("No workflow prompt is currently waiting for input.")
        const area = question.querySelector("textarea")
        if (area) {
          if (typeof args.value !== "string" || !args.value.trim()) {
            throw new Error("Provide a non-empty value for the waiting tool prompt.")
          }
          area.value = args.value
        }
        const buttons = [...question.querySelectorAll("button")]
        let targetBtn = buttons[0]
        if (typeof args.choice === "number") {
          if (!buttons[args.choice]) throw new Error(`Invalid choice index ${args.choice}.`)
          targetBtn = buttons[args.choice]
        } else if (typeof args.choice === "string") {
          const wanted = args.choice.trim().toLowerCase()
          targetBtn = buttons.find(b => (b.textContent ?? "").trim().toLowerCase() === wanted)
          if (!targetBtn) {
            throw new Error(`Unknown choice "${args.choice}". Available: ${buttons.map(b => b.textContent).join(", ")}.`)
          }
        }
        targetBtn.click()
        await wait(150)
        return getStudioState()
      }
      default:
        throw new Error(`Unknown ui_control action "${act}".`)
    }
  }

  throw new Error(`Unknown studio command "${command}".`)
}

connect(() => ({ flow, selected, nodes: view.nodes }), checkpoint, update, notify)
$("#palette").innerHTML = palette()
if (restored) $("#saved").innerHTML = icon("check", 15) + "Saved locally"
paint()
select(selected)
mcpBridge = createMcpBridge({
  getState: getStudioState,
  applySyncedFlow(nextFlow, nextSelectedIndex) {
    checkpoint()
    flow = readDraft(JSON.stringify(nextFlow))
    paint(false)
    const targetStep = nextSelectedIndex !== null ? (view.nodes[nextSelectedIndex]?.step ?? null) : null
    select(targetStep)
    persist()
    fit()
    notify("Connected to agent session. Undo restores your previous draft.")
  },
  executeCommand: executeStudioCommand
}, refreshConnectDialog)
refreshConnectDialog()
new ResizeObserver(() => {
  paint()
  // Opening the inspector can queue a resize before a user or agent sets zoom.
  // Only refit if the dimensions have changed since that explicit command.
  if (zoomViewport?.width === canvas.clientWidth && zoomViewport.height === canvas.clientHeight) return
  fit()
}).observe(canvas)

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
