import { connectPanel } from "./onboarding.mjs"
import { decorate, openSetup } from "./setup.mjs"
import { children, callPanel, subflowEditor } from "./subflow-editor.mjs"
import { isSubflowRef } from "./subflows.mjs"
import { applyComponentCommand, instanceCommands, isComponentCommand } from "./component-ops.mjs"
import { componentStudio } from "./component-studio.mjs"
import { openTriggerTest } from "./trigger-test.mjs"
import { sourceView } from "./source-view.mjs"
import { companion, guideView } from "./companion.mjs"
import { compose } from "./composer.mjs"
import { liveDefinition } from "./live.mjs"
import { scheduleText, toolStatus } from "./readiness.mjs"
import { showInbox, subscription } from "./inbox.mjs"
import { openProjectEvals } from "./project-panel.mjs"
import { openHistory } from "./run-history.mjs"
import { openRun } from "./playback.mjs"
import { mountMenu } from "./menu.mjs"
import { mountModes } from "./modes.mjs"
import { revisionOf } from "./run-trace.mjs"
import { addInput, bindings, connect, editInput, highlight } from "./connections.mjs"
import { connectPrompt, createMcpBridge } from "./mcp-bridge.mjs"
import { download, skillFiles } from "./skill-io.mjs"
import { readUrlFlow } from "./share.mjs"
import { mountCreateFlow } from "./create-flow-mount.mjs"
import { originFor, variantsFor } from "./variants.mjs"
import { library } from "./guide.mjs"
import { starter, starters } from "./starters.mjs"
import { patternFlow } from "./patterns.mjs"
import { block, wrapInRepeat, cloneStep, diagnose, insert, isTrigger, lanes, executableProblem as problem, readDraft, skillName, templates, walk } from "./flow.mjs"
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
  indexNodes,
  normalizeFlow,
  summarizeFlow
} from "./workflow-ops.mjs"
import { libraryBlock } from "./blocks.mjs"
import { blockCanvas } from "./block-canvas.mjs"
import { usesModel } from "./controls.mjs"
import { draw } from "./canvas.mjs"
import { icon } from "./icons.mjs"
import { palette, picker, settings, syncConnector, skillPanel, savedPanel } from "./panels.mjs"

const $ = selector => document.querySelector(selector)
const studio = $("#studio"), libraryEl = $("#library")
const canvas = $("#canvas"), world = $("#world"), popup = $("#popup"), inspector = $("#inspector")
const cards = JSON.parse($("#catalog-data").textContent).sections.flatMap(section => section.items)
$("#total").textContent = cards.length + starters.length
const agent = companion(canvas, () => mcpBridge?.notifyState(true), {
  flow: () => flow,
  root: () => components.host(), // The agent's flow while a person edits a component.
  blocked: () => components.scoped(),
  component: children.load,
  view: () => view,
  camera: () => ({ scale, tx, ty }),
  notify: (...args) => notify(...args),
  pan(x, y) { tx = x; ty = y; camera() },
  apply(next) { checkpoint(); flow = next; update(null, !zoomViewport) }
})
const compact = matchMedia("(max-width: 1100px)")
const sheet = matchMedia("(max-width: 850px)")
const focusableSelector = [
  'a[href]:not([tabindex="-1"])',
  'button:not([disabled]):not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  'summary:not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"])'
].join(",")
let popupReturnFocus = null
let inspectorReturnFocus = null, inspectorReturnIndex = -1
let libraryReturnFocus = null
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
const variants = variantsFor(flow, restored)
let selected = !compact.matches && !restored ? flow.steps[0] : null
let view, target, moving, noticeTimer, noticeObsolete, gesture, openGuide, mcpBridge, createFlow
const sourcePanel = $("#source")
const codeView = sourceView(sourcePanel, notify, () => ({ flow, selected, resolved }), changes => {
  checkpoint()
  for (const [step, text] of changes) step.text = text
  update(selected, false)
})
mountMenu($("#new-flow"), $("#new-menu"), { within: canvas })
mountMenu($("#play-options"), $("#play-menu"), { align: "end" })
function isVisible(el) {
  return !!el && !el.hidden && !el.closest("[hidden],[inert]") && el.getClientRects().length > 0
}

function focusables(container) {
  return [...container.querySelectorAll(focusableSelector)].filter(el => {
    if (!isVisible(el)) return false
    const closed = el.closest("details:not([open])")
    if (closed && el.closest("summary")?.parentElement !== closed) return false
    return true
  })
}

function activeSheet() {
  if (!sheet.matches || !sourcePanel.hidden || $("dialog[open]")) return null
  if (!inspector.hidden) return inspector
  if (libraryEl.classList.contains("open")) return libraryEl
  return null
}

function setSheetRole(el, modalSheet) {
  if (modalSheet) {
    el.setAttribute("role", "dialog")
    el.setAttribute("aria-modal", "true")
  } else {
    el.removeAttribute("role")
    el.removeAttribute("aria-modal")
  }
}

function syncStudioContainment() {
  const codeOpen = !sourcePanel.hidden
  const inspectorSheet = !codeOpen && sheet.matches && !inspector.hidden
  const librarySheet = !codeOpen && sheet.matches && libraryEl.classList.contains("open")
  canvas.inert = codeOpen || inspectorSheet || librarySheet
  inspector.inert = codeOpen || librarySheet
  libraryEl.inert = codeOpen || inspectorSheet || (sheet.matches && !librarySheet)
  setSheetRole(inspector, inspectorSheet)
  setSheetRole(libraryEl, librarySheet)
}

function focusSheet(el) {
  const target =
    el.querySelector('[data-action="deselect"], [data-action="close-library"]') ??
    focusables(el)[0] ??
    el
  if (target === el && !el.hasAttribute("tabindex")) el.tabIndex = -1
  if (isVisible(target) || target === el) target.focus({ preventScroll: true })
}

function showCode(open) {
  if (open === !sourcePanel.hidden) return
  if (!open && !codeView.accept()) return
  sourcePanel.hidden = !open
  syncStudioContainment()
  const activity = $("#agent-activity")
  if (open) {
    sourcePanel.append(activity)
    codeView.refresh(resolved())
  } else canvas.append(activity)
  if (open) $('[data-action="canvas"]').focus({ preventScroll: true })
  else {
    const openSheet = activeSheet()
    if (openSheet) focusSheet(openSheet)
    else $("#more").focus({ preventScroll: true })
  }
  mcpBridge?.notifyState(true)
}
let mcpClient = "claude", firstVisit = false, promptCopy = null
let scale = 1, tx = 0, ty = 0, lastField
const past = [], future = []

for (const el of document.querySelectorAll("[data-icon]")) {
  el.insertAdjacentHTML("afterbegin", icon(el.dataset.icon, el.dataset.icon === "pen" ? 15 : 17))
  if (!el.textContent && el.title) el.setAttribute("aria-label", el.title)
}

function hideNotice() {
  clearTimeout(noticeTimer)
  noticeObsolete = null
  $("#notice").hidden = true
}

// Each saved change hides the notice once obsolete() returns true.
function notify(message, sticky = false, obsolete = null) {
  clearTimeout(noticeTimer)
  noticeObsolete = obsolete
  $("#notice").hidden = false
  $("#notice").textContent = message
  if (!sticky) noticeTimer = setTimeout(hideNotice, 3800)
}

// The Undo offer describes the latest change only.
function notifyUndo(message) {
  const change = past.at(-1)
  notify(message, false, () => past.at(-1) !== change)
}

function issueFixed({ message, step, field }) {
  const source = step && children.original(step)
  const name = source?.name
  const value = () => JSON.stringify(field ? source[field] : source)
  const reported = step && value()
  return () => {
    const now = diagnose(flow) ?? diagnose(resolved())
    if (!now || now.message === message) return !now
    if (!step) return field === "flow-name" || flow.steps.length > 0
    if (name !== source.name && message.includes(name)) return true
    // diagnose stops at the first problem, which can mask this one.
    const nodes = [flow.trigger, ...walk(flow.steps)]
    const index = nodes.indexOf(source)
    const first = nodes.indexOf(now.step && children.original(now.step))
    return index < 0 || value() !== reported || first > index
  }
}

function showDraftStatus() {
  const { dirty } = variants.summary(flow)
  $("#saved").innerHTML = icon("check", 15) + (dirty ? "Draft saved" : "Saved locally")
  $("#saved").title = dirty ? "Use New flow → Patterns → My flows to save changes to this variant or fork a new one." : ""
}

const planWarning = "This edit switched to a generated plan. Bind the actions or undo to restore the installed program."
function resolved() {
  // Keep damaged drafts editable. Execution and exports reject unresolved calls.
  try { return children.expand(flow) } catch { return flow }
}

let installed = liveDefinition(resolved())
function inspectRequirements(program) {
  const assign = inspector.querySelector("[data-action=assign]")
  if (assign) assign.hidden = !!program
  if (selected?.kind === "schedule") $("#schedule-preview").textContent = scheduleText(selected)
  if (selected?.kind === "tool" && $("#tool-binding")) {
    $("#tool-binding").textContent = toolStatus(selected, program)
    syncConnector(inspector, selected.role)
  }
}

function persist(edited = true) {
  if (components.scoped()) {
    components.keep()
    $("#saved").textContent = ""
    $('[data-action="undo"]').disabled = !past.length
    $('[data-action="redo"]').disabled = !future.length
    return
  }
  createFlow?.syncDraft()
  agent.paint()
  const previous = installed
  installed = liveDefinition(resolved())
  inspectRequirements(installed)
  if (noticeObsolete?.()) hideNotice()
  if (edited && previous && !installed) notify(planWarning)
  if (installed && !previous && $("#notice").textContent === planWarning) hideNotice()
  codeView.refresh(resolved())
  try {
    localStorage.setItem(key, JSON.stringify(flow))
    variants.remember(flow, edited)
    // Reload the edited draft instead of replaying the original link.
    if (/^#(flow|pattern)=/.test(location.hash) || location.search.includes("pattern=")) {
      const url = new URL(location.href)
      if (/^#(flow|pattern)=/.test(url.hash)) url.hash = ""
      url.searchParams.delete("pattern")
      window.history.replaceState(window.history.state, "", url)
    }
    showDraftStatus()
  } catch {
    $("#saved").textContent = "Unsaved"
    notify("Local storage unavailable. Save a draft from New flow → Patterns → My flows.")
  }
  $('[data-action="undo"]').disabled = !past.length
  $('[data-action="redo"]').disabled = !future.length
  mcpBridge?.notifyState()
}

function checkpoint(field, snapshot, context = variants.context) {
  if (!field || field !== lastField) {
    past.push({ raw: snapshot ?? JSON.stringify(flow), context })
    if (past.length > 80) past.shift()
  }
  lastField = field
  future.length = 0
}

function history(from, to, viaAgent = false) {
  if (!from.length) return
  if (viaAgent && from.at(-1).context.family !== variants.context.family) {
    throw new Error("Only the person using this tab can switch workflow families through history.")
  }
  to.push({ raw: JSON.stringify(flow), context: variants.context })
  lastField = null
  const { raw, context } = from.pop()
  const redoEdit = from === future && context.family === variants.context.family && installed
  flow = readDraft(raw)
  variants.context = context
  update(null, true, false)
  if (redoEdit && !installed) notify(planWarning)
}

function camera() {
  world.style.transform = `translate(${tx}px,${ty}px) scale(${scale})`
  canvas.style.backgroundPosition = `${tx}px ${ty}px`
  canvas.style.backgroundSize = 20 * Math.max(scale, .65) + "px " + 20 * Math.max(scale, .65) + "px"
  $("#percent").textContent = Math.round(scale * 100) + "%"
  agent.camera()
  blocks.camera(scale)
  mcpBridge?.notifyState()
}

let zoomViewport, fitted
// The area the floating controls leave free. A short phone in landscape has more
// room between the footer controls, where the flow can use the full height.
function freeArea() {
  const w = canvas.clientWidth, h = canvas.clientHeight, gap = 8
  const origin = canvas.getBoundingClientRect()
  const boxes = selector => [...canvas.querySelectorAll(selector)].map(el => el.getBoundingClientRect())
    .filter(box => box.width && box.height)
    .map(box => ({ left: box.left - origin.left, right: box.right - origin.left, top: box.top - origin.top, bottom: box.bottom - origin.top }))
  const tools = boxes(".tools > *, #component-bar"), footer = boxes(".zoom, .setup-live, #count, #timeline")
  const below = (left, right, least) => Math.max(least, ...tools
    .filter(box => box.left < right && box.right > left).map(box => box.bottom + gap))
  const area = (left, right, top, bottom) => ({ left, right, top, bottom,
    scale: Math.min(1, (right - left) / view.w, (bottom - top) / view.h) })
  const band = area(8, w - 8, below(0, w, tools.length ? 68 : 16), Math.min(h - 64, ...footer.map(box => box.top - gap)))
  if (band.scale >= .35 || (w >= 580 && h >= 400)) return { ...band, least: .35 }
  const left = Math.max(8, ...footer.filter(box => box.left < w / 2).map(box => box.right + gap))
  const right = Math.min(w - 8, ...footer.filter(box => box.left >= w / 2).map(box => box.left - gap))
  const column = area(left, right, below(left, right, gap), h - gap)
  const best = column.scale > band.scale ? column : band
  // Shrink to the zoom limit only when that shows the whole flow.
  return best.scale >= .25 ? { ...best, least: .25 } : { ...band, least: .35 }
}

function fit() {
  zoomViewport = undefined
  const { left, right, top, bottom, scale: room, least } = freeArea()
  scale = Math.max(least, room)
  const width = view.w * scale, height = view.h * scale
  tx = (left + right - width) / 2
  ty = Math.max(top, Math.min(bottom - height, (canvas.clientHeight - height) / 2))
  camera()
  fitted = world.style.transform
}

function zoom(value, x = canvas.clientWidth / 2, y = canvas.clientHeight / 2) {
  const next = Math.min(2, Math.max(.25, value))
  tx = x - (x - tx) * next / scale
  ty = y - (y - ty) * next / scale
  scale = next
  zoomViewport = { width: canvas.clientWidth, height: canvas.clientHeight }
  camera()
}

// The selected block stays still while the detail around it changes.
function zoomTo(value) {
  const at = view.nodes.find(node => node.step === selected)
  const x = at && at.x * scale + tx, y = at && (at.y + 41) * scale + ty
  if (at && x > 0 && y > 0 && x < canvas.clientWidth && y < canvas.clientHeight) zoom(value, x, y)
  else zoom(value)
}

function paint(refresh = true) {
  const plain = resolved()
  codeView.refresh(plain)
  $('[data-action="skill-settings"]').classList.toggle("configured", !!flow.skill)
  view = draw(flow, selected, canvas.clientWidth < 580)
  world.innerHTML = view.html
  if (!liveDefinition(plain)) decorate(plain, view.nodes, world, children.original)
  agent.paint()
  components.paint()
  blocks.paint()
  modes.painted()
  if (refresh) highlight(flow, selected, view.nodes)
  $("#count").textContent = view.nodes.length + (view.nodes.length === 1 ? " block" : " blocks")
  if ($("#name").value !== flow.name) $("#name").value = flow.name
}

function restoreInspectorFocus(previousStep, previousIndex) {
  const matchIndex = previousStep ? view.nodes.findIndex(n => n.step === previousStep) : -1
  const returnEl = inspectorReturnFocus
  inspectorReturnFocus = null
  inspectorReturnIndex = -1
  let target = null
  if (matchIndex >= 0 && (!returnEl || returnEl.dataset?.node !== undefined || !returnEl.isConnected || !isVisible(returnEl))) {
    target = world.querySelector(`[data-node="${matchIndex}"]`)
  } else if (returnEl?.isConnected && isVisible(returnEl)) {
    target = returnEl
  } else if (previousIndex >= 0 && view.nodes.length) {
    target = world.querySelector(`[data-node="${Math.min(previousIndex, view.nodes.length - 1)}"]`)
  }
  if (target && isVisible(target)) target.focus({ preventScroll: true })
}

function openLibrary(focusEl) {
  const active = document.activeElement
  if (!libraryEl.classList.contains("open")) {
    libraryReturnFocus = active instanceof HTMLElement && active !== document.body && !libraryEl.contains(active) ? active : null
  }
  select(null)
  libraryEl.classList.add("open")
  syncStudioContainment()
  if (sheet.matches) {
    if (focusEl && isVisible(focusEl)) focusEl.focus({ preventScroll: true })
    else focusSheet(libraryEl)
  } else if (focusEl && isVisible(focusEl)) {
    focusEl.focus({ preventScroll: true })
  }
}

function closeLibrary(restoreFocus = false) {
  const wasOpen = libraryEl.classList.contains("open")
  const hadFocus = libraryEl.contains(document.activeElement)
  libraryEl.classList.remove("open")
  syncStudioContainment()
  const target = libraryReturnFocus
  libraryReturnFocus = null
  if (!restoreFocus || !wasOpen || !sheet.matches) return
  if (!hadFocus && document.activeElement && document.activeElement !== document.body) return
  const fallback = target?.isConnected && isVisible(target) ? target : $('[data-action="library"]')
  if (fallback && isVisible(fallback)) fallback.focus({ preventScroll: true })
}

function select(step, { restoreFocus = false } = {}) {
  const wasHidden = inspector.hidden
  const previousStep = selected
  const foundPrevious = previousStep ? view.nodes.findIndex(n => n.step === previousStep) : -1
  const previousIndex = foundPrevious >= 0 ? foundPrevious : inspectorReturnIndex
  const hadInspectorFocus = inspector.contains(document.activeElement)
  if (step && wasHidden) {
    const active = document.activeElement
    inspectorReturnFocus = active instanceof HTMLElement && active !== document.body &&
      !inspector.contains(active) && !libraryEl.contains(active) ? active : null
  }
  selected = step
  if (step) {
    inspectorReturnIndex = view.nodes.findIndex(n => n.step === step)
  }
  inspector.hidden = !step
  inspector.innerHTML = step ? settings(step, bindings(flow, step, view.nodes), isSubflowRef(step) ? components.panel(step) ?? callPanel(step) : "") : ""
  const tool = step?.kind === "tool"
  if (step && !isTrigger(step.kind) && (tool || usesModel(step))) {
    // A tool cannot run before its setup. Everything else is optional.
    inspector.querySelector(tool ? ".type-label" : ".config").insertAdjacentHTML(tool ? "afterend" : "beforeend",
      '<button class="btn" data-action="assign">' + (tool ? "Setup" : "Assign agent") + '</button>')
  }
  if (step && !isSubflowRef(step)) inspector.querySelector(".config").append(subscription(step))
  if (step && !isSubflowRef(step)) inspector.insertAdjacentHTML("beforeend", '<button class="btn" data-action="step-history">Step history</button>')
  if (step) inspector.insertAdjacentHTML("beforeend", '<button class="btn" data-action="ask-agent">Ask agent</button>')
  components.inspect(step)
  blocks.inspect(step)
  inspectRequirements(liveDefinition(resolved()))
  highlight(flow, step, view.nodes)
  for (const el of world.querySelectorAll("[data-node], [data-control]")) {
    el.setAttribute("aria-pressed", String(view.nodes[el.dataset.node ?? el.dataset.control].step === step))
  }
  libraryEl.classList.remove("open")
  libraryReturnFocus = null
  syncStudioContainment()
  if (step) {
    if (sheet.matches && sourcePanel.hidden && !$("dialog[open]") && (wasHidden || hadInspectorFocus || !inspector.contains(document.activeElement))) {
      focusSheet(inspector)
    }
  } else if (restoreFocus && !wasHidden && sourcePanel.hidden && !$("dialog[open]")) {
    restoreInspectorFocus(previousStep, previousIndex)
  } else {
    inspectorReturnFocus = null
    inspectorReturnIndex = -1
  }
  mcpBridge?.notifyState()
}

function update(step, refit = true, edited = true, options) {
  paint(false)
  select(step, options)
  persist(edited)
  if (refit) fit()
}

function labelPopup() {
  const heading = popup.querySelector("h1, h2") ?? popup.querySelector("h3")
  if (heading) {
    heading.id ||= "popup-title"
    popup.setAttribute("aria-labelledby", heading.id)
    popup.removeAttribute("aria-label")
  } else {
    popup.removeAttribute("aria-labelledby")
    popup.setAttribute("aria-label", "Dialog")
  }
}

function focusPopup(preferred) {
  const custom = typeof preferred === "string" ? popup.querySelector(preferred) : preferred
  const target =
    (isVisible(custom) ? custom : null) ??
    [...popup.querySelectorAll("[autofocus]")].find(isVisible) ??
    [...popup.querySelectorAll('.tabs [role="tab"][aria-selected="true"], .tabs .current')].find(isVisible) ??
    focusables(popup).find(el => !el.matches('[data-action="close"]')) ??
    popup.querySelector("#popup-title") ?? popup
  if (target === popup || target.id === "popup-title") target.tabIndex = -1
  target.focus({ preventScroll: true })
}

function modal(html, css = "", preferredFocus) {
  hideNotice()
  if (!popup.open) {
    const active = document.activeElement
    popupReturnFocus = active instanceof HTMLElement && active !== document.body && !popup.contains(active) ? active : null
  }
  popup.className = css
  popup.innerHTML = html
  labelPopup()
  if (!popup.open) popup.showModal()
  focusPopup(preferredFocus)
}

function choose(slot) {
  target = slot
  modal(picker() + (children.list().length ? '<button class="btn" data-action="reuse-child">Reuse subflow</button>' : ""), "picker")
}

function after(step) {
  const list = view.nodes.find(n => n.step === step)?.list
  return list ? { list, index: list.indexOf(step) + 1 } : { list: flow.steps, index: step ? 0 : flow.steps.length }
}

function add(step, slot = after(selected), from) {
  if (components.readonly()) return
  if (components.scoped() && !Array.isArray(step) && isTrigger(step.kind)) return notify("A component starts from its inputs.")
  if (!Array.isArray(step) && isTrigger(step.kind)) {
    checkpoint()
    flow.trigger = step
  } else {
    const before = JSON.stringify(flow)
    if (slot.wrap) wrapInRepeat(step, slot.list, slot.index - 1)
    else if (Array.isArray(step)) slot.list.splice(slot.index, 0, ...step)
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

function load(next, context = originFor(next)) {
  if (components.scoped()) return notify("Save or cancel this component first.")
  checkpoint()
  variants.context = context
  flow = next
  update(null, true, false)
  notifyUndo("Flow opened. Undo restores your previous draft.")
}

function manageVariant(action, args, local = false) {
  if (action === "open_variant") {
    const saved = variants.open(args.variantId, local)
    load(saved.flow, saved.context)
  } else {
    const previous = variants.context
    const name = variants.save(flow, action === "save_variant", args.variantName)
    if (previous.currentId !== variants.context.currentId) checkpoint(null, undefined, previous)
    lastField = null
    persist(false)
    notify("Saved locally · " + name)
  }
  if ($("#guide .variant-panel")) $("#guide").close()
}

function variantAction(action) {
  return () => {
    try {
      manageVariant(action, {
        variantName: $("#variant-name").value.trim() || undefined,
        variantId: $("#variant-list")?.value
      }, true)
    } catch (error) {
      $(".variant-panel [role=alert]").textContent = error.message
    }
  }
}

function reportIssue(issue) {
  if (issue.step && view.nodes.some(n => n.step === issue.step) && selected !== issue.step) select(issue.step)
  notify(issue.message, false, issueFixed(issue))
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
  openGuide ??= library($("#guide"), cards, () => savedPanel(variants.panel(flow)))
  openGuide.open(insertOnly)
}

const connectView = state =>
  connectPanel(state, { client: mcpClient, copy: promptCopy, sample: firstVisit ? flow : null })

function openConnectDialog(welcome = false) {
  firstVisit = welcome
  promptCopy = null
  modal(connectView(mcpBridge.getState()), welcome ? "connect welcome" : "connect")
  popup.addEventListener("close", () => { firstVisit = false }, { once: true })
}

// Start the clipboard write inside the click. Safari refuses one that begins
// after the session request, so the browser gets a promise of the text.
function writeClipboard(text) {
  if (window.ClipboardItem && navigator.clipboard?.write) {
    const blob = text.then(value => new Blob([value], { type: "text/plain" }))
    return navigator.clipboard.write([new ClipboardItem({ "text/plain": blob })])
  }
  return text.then(value => navigator.clipboard.writeText(value))
}

async function copyConnectPrompt(client) {
  const welcome = firstVisit
  mcpClient = client
  promptCopy = "copying"
  const session = mcpBridge.ensureSession()
  const text = session.then(value => connectPrompt(client, location.origin, value, welcome))
  refreshConnectDialog()
  let result = "copied"
  try { await writeClipboard(text) } catch {
    // A refusal can arrive before the prompt exists. Show it once it does.
    await session
    result = "manual"
  }
  if (mcpClient !== client || promptCopy !== "copying") return
  promptCopy = result
  refreshConnectDialog()
}

function refreshConnectDialog(state = mcpBridge?.getState()) {
  if (!state) return
  if (state.status === "idle" && !state.session) promptCopy = null
  agent.connected(state.agentConnected)
  createFlow?.syncAgent()
  const btn = $('[data-action="connect"]')
  if (btn) {
    btn.classList.toggle("primary", !state.agentConnected)
    btn.classList.toggle("connected", state.agentConnected)
    btn.querySelector(".connect-label").textContent = state.agentConnected ? "Connected" : "Connect agent"
    btn.title = state.agentConnected ? "Agent connected" : "Connect agent"
    btn.setAttribute("aria-label", btn.title)
  }
  if (popup.open && popup.classList.contains("connect")) {
    if (firstVisit && state.agentConnected) {
      browse(after(selected))
      return
    }
    const focusedAction = document.activeElement?.dataset.action
    const hadFocus = popup.contains(document.activeElement)
    const promptOpen = popup.querySelector("details")?.open
    popup.innerHTML = connectView(state)
    labelPopup()
    const details = popup.querySelector("details")
    if (details) details.open = promptOpen || promptCopy === "manual"
    // Clipboard access was refused: leave the prompt selected for ⌘/Ctrl+C.
    if (details && promptCopy === "manual" && (!focusedAction || focusedAction === "pair-" + mcpClient)) {
      const pre = details.querySelector("pre")
      pre.focus()
      getSelection().selectAllChildren(pre)
      return
    }
    const next = focusedAction ? popup.querySelector(`[data-action="${focusedAction}"]`) : null
    if (next && isVisible(next)) next.focus({ preventScroll: true })
    else if (hadFocus || !popup.contains(document.activeElement)) focusPopup()
  }
}

const childEditor = subflowEditor({
  modal, popup, current: () => flow,
  apply(next, index) {
    checkpoint()
    flow = next
    update(indexNodes(flow)[index].step)
  }
})
const selectedIndex = () => view.nodes.findIndex(n => n.step === selected)
const components = componentStudio({
  canvas, world, inspector, popup, modal, notify, checkpoint, sheet, select, fit, paint,
  state: () => ({ flow, selected, nodes: view.nodes }),
  commit(next, index) {
    checkpoint()
    flow = next
    update(index === null ? null : indexNodes(flow)[index].step)
  },
  touch() { paint(); persist() },
  refresh: step => update(step, false),
  shelve: () => { $("#palette").innerHTML = palette($("#find").value) },
  snapshot: () => ({ flow, selected: Math.max(0, selectedIndex()), past: [...past], future: [...future] }),
  swap(next, saved = { selected: 0, past: [], future: [] }) {
    past.splice(0, past.length, ...saved.past)
    future.splice(0, future.length, ...saved.future)
    flow = next
    lastField = null
    update(saved.selected ? indexNodes(flow)[saved.selected].step : null)
  }
})
const blocks = blockCanvas({
  canvas, world, inspector, popup, modal, notify, checkpoint, select, zoomTo, add,
  state: () => ({ flow, selected, nodes: view.nodes }),
  family: () => variants.context.family,
  original: children.original,
  readonly: () => components.readonly(),
  commit(next, index) {
    checkpoint()
    flow = next
    update(indexNodes(flow)[index].step)
  },
  touch() { paint(); persist() },
  refresh: step => update(step, false)
})
function versionName() {
  const { items, currentId, dirty } = variants.summary(flow)
  const variant = items.find(item => item.id === currentId)?.name
  return variant ? variant + (dirty ? " (edited)" : "") : flow.name
}
function runFlow({ version, ...options } = {}) {
  let plain
  try { plain = children.expand(flow) } catch (error) { return notify(error.message) }
  if (version?.flow && version.revision !== revisionOf(plain)) {
    load(version.source ?? version.flow, version.variantId ? variants.open(version.variantId).context : { ...variants.context, currentId: null })
    return runFlow(options)
  }
  const issue = diagnose(flow) ?? diagnose(plain)
  if (issue) return reportIssue(issue)
  hideNotice()
  select(null)
  openRun(plain, notify, download, undefined, { family: variants.context.family, refreshCanvas: paint, original: children.original,
    memory: blocks.memory, scored: blocks.score, variant: versionName(), debug: modes.debug, docked: modes.mode === "debug", owner: agentOwnsRun, ...options })
}
const modes = mountModes({
  canvas, studio, world, notify, fit, paint, select, versionName,
  run: runFlow, view: () => view, flow: () => flow, plain: resolved, context: () => variants.context,
  original: step => children.original(step),
  versions: () => variants.summary(flow).items.flatMap(({ id, name }) => {
    try {
      const { flow: source } = variants.open(id)
      return [{ id, name, source, flow: children.expand(source) }]
    } catch { return [] }
  }),
  fork(next, revision) {
    if (components.scoped()) return notify("Save or cancel this component first.")
    const previous = variants.context
    if (revision !== revisionOf(resolved())) next = readDraft(JSON.stringify(next))
    else next = flow
    const name = variants.save(next, true, undefined, true)
    checkpoint(null, undefined, previous)
    flow = next
    update(null, true, false)
    notify("Forked · " + name)
  },
  blocked: () => components.scoped() || createFlow?.isActive(),
  agentCanRead: () => !agent.state(view.nodes).paused,
  startAsAgent() {
    const start = $("#playback #start-run")
    if (!start || !$("#playback").open) throw new Error("The run could not be opened.")
    agentRuns.add(start)
    start.click()
  }
})
const files = skillFiles({ client: () => mcpClient, current: () => children.expand(flow), load, modal, popup, guide: $("#guide"), notify, reportIssue })
const actions = {
  setup: () => openSetup(children.expand(flow), paint),
  assign: () => {
    const plain = children.expand(flow)
    openSetup(plain, paint, children.expandedStep(plain, selected))
  },
  "test-trigger": () => openTriggerTest(() => children.expand(flow)),
  ...files.actions,
  "convert-child": () => { const [first, last] = components.range(); childEditor.convert(first, last) },
  "make-component": () => components.make(),
  "new-component": () => components.create(after(selected)),
  "select-range": () => components.pick(),
  "open-child": () => {
    try { childEditor.open(selectedIndex()) } catch (error) { notify(error.message) }
  },
  "reuse-child": () => childEditor.reuse(target),
  code: () => showCode(true),
  canvas: () => showCode(false),
  connect: () => openConnectDialog(),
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
  "create-flow": () => { createFlow.open() },
  generate: () => { hideNotice(); compose(cards, load) },
  "ask-agent": () => {
    const range = [...world.querySelectorAll(".component-selected[data-node]")].map(el => view.nodes[el.dataset.node].step)
    const steps = range.length ? range : [selected]
    if (sheet.matches) select(null)
    agent.ask(steps)
  },
  inbox: showInbox,
  "project-evals": () => {
    $("#guide").close()
    // Closing first returns focus to the control that opened the history.
    const records = $("#run-history")
    records?.close()
    records?.remove()
    openProjectEvals()
  },
  "run-history": () => openHistory(children.expand(flow), variants.context.family),
  "step-history": () => {
    const plain = children.expand(flow)
    return openHistory(plain, variants.context.family, children.expandedStep(plain, selected))
  },
  play: () => runFlow(),
  undo: () => history(past, future),
  redo: () => history(future, past),
  rename: () => { $("#name").focus(); $("#name").select() },
  in: () => zoomTo(scale * 1.2),
  out: () => zoomTo(scale / 1.2),
  reset: () => zoomTo(1),
  fit,
  new: () => load(templates.blank()),
  "save-current": variantAction("save_current"),
  "fork-variant": variantAction("save_variant"),
  "open-variant": variantAction("open_variant"),
  guide: () => browse(after(selected)),
  "my-flows": () => openGuide.toggle(),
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
  deselect: () => select(null, { restoreFocus: true }),
  library: () => openLibrary(),
  "close-library": () => closeLibrary(true),
  after: () => choose(after(selected)),
  wrap: () => add(block("repeat"), { ...after(selected), wrap: true }),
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
    notifyUndo("Block removed. Undo to restore.")
    update(null, true, true, { restoreFocus: true })
  },
  duplicate: () => add(cloneStep(flow, selected)),
  save: () => download(JSON.stringify(children.expand(flow), null, 2), skillName(flow.name) + ".json", "application/json"),
  load: () => $("#import").click()
}

canvas.addEventListener("contextmenu", event => {
  const index = Number(event.target.closest("[data-node]")?.dataset.node)
  if (!index || moving) return
  event.preventDefault()
  select(view.nodes[index].step)
  childEditor.convert(index)
})

document.addEventListener("click", event => {
  const el = event.target.closest("button")
  if (!el) return
  const { action, node, slot, kind, pattern } = el.dataset
  if (moving) {
    const source = moving
    cancelMove()
    if (slot !== undefined) return add(source.step, view.slots[slot], source.list)
  }
  if (el.dataset.control !== undefined) {
    select(view.nodes[el.dataset.control].step)
    inspector.querySelector("[data-field=text]")?.focus()
    return
  }
  if (node !== undefined) {
    if (components.picked(Number(node))) return
    const first = selectedIndex()
    if (event.shiftKey && first > 0 && Number(node) > 0) {
      if (view.nodes[first].list !== view.nodes[node].list) return notify("Choose adjacent steps on the same path.")
      return components.extend(first, Number(node))
    }
    return select(view.nodes[node].step)
  }
  if (slot !== undefined) return choose(view.slots[slot])
  if (pattern !== undefined) {
    const { index, starter: id } = el.closest("article").dataset
    if (pattern === "link") return files.copyPattern(cards[index], el)
    const draft = id ? starter(id).make() : patternFlow(cards[index])
    $("#guide").close()
    if (pattern === "open") return load(draft, originFor(draft, true))
    return add(draft.steps, target)
  }
  if (el.dataset.shelf) {
    for (const item of document.querySelectorAll("[data-shelf]")) item.setAttribute("aria-pressed", String(item === el))
    $("#palette").innerHTML = palette($("#find").value)
    return
  }
  if (kind === "component") {
    const slot = popup.open ? target : after(selected)
    popup.close()
    return components.readonly() ? undefined : components.insert(el.dataset.component, slot)
  }
  if (kind) {
    if (isTrigger(kind)) return changeTrigger(kind)
    const slot = popup.open ? target : after(selected)
    popup.close()
    return add(libraryBlock(kind), slot)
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
  if (action.startsWith("pair-")) return void copyConnectPrompt(action.slice(5))
  if (action === "mcp-rotate") {
    promptCopy = null
    void mcpBridge.rotateToken().then(() => notify("Generated a new MCP session token."))
    return
  }
  if (action === "mcp-disconnect") {
    void mcpBridge.disconnect().then(() => notify("MCP session disconnected."))
    return
  }
  if (action.startsWith("remove-input-")) {
    checkpoint()
    selected.inputs.splice(Number(action.slice(13)), 1)
    if (!selected.inputs.length) delete selected.inputs
    return update(selected, false)
  }
  // WebKit leaves the body focused after a pointer click. Native dialogs
  // restore focus to the active element they find when they open.
  if (document.activeElement === document.body && el.closest("#top, .tools, .setup-live") && isVisible(el)) {
    el.focus({ preventScroll: true })
  }
  if (action === "save-skill-settings") event.preventDefault()
  if (components.blocks(action)) return notify("Save or cancel this component first.")
  try { actions[action](el) } catch (error) {
    if (error.name !== "SubflowError") throw error
    popup.close()
    notify(error.message)
  }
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
  if (el.id === "connector-action") {
    const role = inspector.querySelector("[data-field=role]")
    role.value = el.value
    role.dispatchEvent(new Event("input", { bubbles: true }))
    return
  }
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
    if (!el.value && ["model", "effort"].includes(field)) delete selected[field]
    if (field === "text" && !["push", "pull", "repeat", "memory"].includes(selected.kind)) highlight(flow, selected, view.nodes)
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
  if (el.id === "name" && !el.value.trim()) {
    el.value = flow.name = "Untitled flow"
    persist()
  }
  lastField = null
})

document.addEventListener("keydown", event => {
  if (createFlow?.isActive() && !$("dialog[open]")) {
    if (event.key === "Escape") createFlow.close()
    return
  }
  if ($("dialog[open]")) return
  if (!sourcePanel.hidden) {
    if (event.key === "Escape") showCode(false)
    return
  }
  if (event.key === "Tab") {
    const container = activeSheet()
    if (container) {
      const items = focusables(container)
      if (!items.length) {
        event.preventDefault()
        return
      }
      const first = items[0], last = items.at(-1)
      if (!container.contains(document.activeElement)) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus({ preventScroll: true })
        return
      }
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus({ preventScroll: true })
        return
      }
      if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus({ preventScroll: true })
        return
      }
    }
  }
  if (event.key === "Escape") {
    if (gesture) finish({ id: gesture.id, pointerId: gesture.id, type: "pointercancel" })
    if (moving) cancelMove()
    if (libraryEl.classList.contains("open")) {
      event.preventDefault()
      closeLibrary(true)
      return
    }
    if (selected) {
      event.preventDefault()
      const restore = sheet.matches || inspector.contains(document.activeElement)
      if (event.target instanceof HTMLElement && event.target.matches("input,textarea,select")) event.target.blur()
      select(null, { restoreFocus: restore })
      return
    }
    if (event.target instanceof HTMLElement && event.target !== document.body) event.target.blur()
    return
  }
  if (event.target.matches("input,textarea,select")) {
    if (event.key === "Enter" && event.target.matches("input")) event.target.blur()
    return
  }
  if ((event.key === "Delete" || event.key === "Backspace") && selected && !components.readonly() && !isTrigger(selected.kind) && !activeSheet() &&
    (event.target === document.body || event.target.closest("[data-node]"))) {
    event.preventDefault()
    cancelMove()
    actions.delete()
    return
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "g" && !event.shiftKey) {
    event.preventDefault()
    return components.make()
  }
  if (event.key === "/") {
    if (activeSheet() === inspector) return
    event.preventDefault()
    if (getComputedStyle(libraryEl).display === "none") openLibrary($("#find"))
    else $("#find").focus()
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

function destination(x, y, trigger, wrapping) {
  const bounds = canvas.getBoundingClientRect()
  if (x < bounds.left || x > bounds.right || y < bounds.top || y > bounds.bottom) return
  const cx = (x - bounds.left - tx) / scale, cy = (y - bounds.top - ty) / scale
  if (trigger) return { el: $('[data-node="0"]') }
  const node = document.elementFromPoint(x, y)?.closest("[data-node]")
  if (node) {
    const slot = after(view.nodes[node.dataset.node].step)
    if (wrapping && node.dataset.node !== "0") slot.wrap = true
    return { el: node, slot }
  }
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
  if (el && components.readonly()) return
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
  g.dest?.el.classList.remove("drop", "wrapping")
  g.dest = destination(event.clientX, event.clientY, !g.source && g.el.dataset.kind !== "component" && isTrigger(g.el.dataset.kind), g.el.dataset.kind === "repeat")
  g.dest?.el.classList.add(g.dest.slot?.wrap ? "wrapping" : "drop")
})

function finish(event) {
  const g = gesture
  if (!g || g.id !== event.pointerId) return
  gesture = null
  g.ghost?.remove()
  canvas.classList.remove("moving")
  g.dest?.el.classList.remove("drop", "wrapping")
  if (event.type === "pointercancel") return
  if (!g.drag && !g.el) select(null)
  if (!g.dest) return
  if (g.source) add(g.source.step, g.dest.slot, g.source.list)
  else if (g.el.dataset.component) components.insert(g.el.dataset.component, g.dest.slot)
  else if (isTrigger(g.el.dataset.kind)) changeTrigger(g.el.dataset.kind)
  else add(libraryBlock(g.el.dataset.kind), g.dest.slot)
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
popup.addEventListener("close", () => {
  const target = popupReturnFocus
  popupReturnFocus = null
  if (popup.open || !target?.isConnected) return
  const active = document.activeElement
  if (active && active !== document.body && !popup.contains(active)) return
  const openDialog = $("dialog[open]")
  if (openDialog && !openDialog.contains(target)) return
  if (isVisible(target)) target.focus({ preventScroll: true })
})
studio.addEventListener("click", event => {
  if (event.target !== studio) return
  const openSheet = activeSheet()
  if (openSheet === inspector) select(null, { restoreFocus: true })
  else if (openSheet === libraryEl) closeLibrary(true)
})
sheet.addEventListener("change", () => {
  // Capture focus before changing the sheet class hides the phone close button.
  const active = document.activeElement
  const inLibrary = libraryEl.contains(active)
  if (!sheet.matches) libraryEl.classList.remove("open")
  else if (inLibrary && inspector.hidden) libraryEl.classList.add("open")
  syncStudioContainment()
  if (createFlow?.isActive() || (active !== document.body && isVisible(active))) return
  const openSheet = activeSheet()
  if (openSheet) focusSheet(openSheet)
  else if (inLibrary) $("#find").focus({ preventScroll: true })
})

function activeDialogName() {
  if ($("#guide")?.open) return "guide"
  if ($("#composer")?.open) return "composer"
  if ($("#playback")?.open) return "playback"
  if (popup.open) {
    if (popup.classList.contains("connect")) return "connect"
    if (popup.classList.contains("picker")) return "picker"
    if (popup.classList.contains("skill-install")) return "prompt"
    if (popup.classList.contains("preview")) return popup.querySelector(".tabs .current")?.dataset.action ?? "preview"
    for (const panel of ["skill-panel", "import-panel", "link-panel"]) {
      if (popup.classList.contains(panel)) return panel
    }
    return "dialog"
  }
  return "none"
}

// A freshly opened panel gets a new Start button. Run again reuses it.
// Relinquish control before a person's answer can feed any later prompt.
const agentRuns = new WeakSet()
function agentOwnsRun() {
  return agentRuns.has($("#playback #start-run")) && !agent.state(view.nodes).paused
}
function privatizeRun() {
  agentRuns.delete($("#playback #start-run"))
}
$("#playback").addEventListener("input", privatizeRun, true)
$("#playback").addEventListener("click", event => {
  if (event.isTrusted && event.target.closest("#start-run, #another-run, #run-inbox, .question button")) privatizeRun()
}, true)

function playbackSnapshot() {
  const dialog = $("#playback")
  if (!dialog?.open) return { open: false, status: "idle", waitingPrompts: [] }
  if (!agentOwnsRun()) return { open: true, status: "private", waitingPrompts: [], trace: [] }
  const status = dialog.querySelector("#run-status")?.textContent?.trim() || "ready"
  const waitingPrompts = [...dialog.querySelectorAll("#trace .question")].map((el, index) => ({
    index,
    message: el.querySelector("p")?.textContent ?? "",
    requiresHuman: !el.dataset.agentAnswer,
    needsText: el.dataset.agentAnswer === "text",
    choices: [...el.querySelectorAll("button")].map(btn => btn.textContent ?? "")
  }))
  const trace = [...dialog.querySelectorAll("#trace details")].map(el => ({
    name: el.querySelector("summary b")?.textContent ?? "",
    status: el.dataset.status ?? "",
    expanded: el.open
  }))
  return { open: true, status, waitingPrompts, trace }
}

function getStudioState() {
  // An agent keeps seeing the flow while a person edits one of its components.
  const flow = components.host()
  const selectedIndex = selected && !components.scoped() ? view.nodes.findIndex(n => n.step === selected) : null
  const summary = summarizeFlow(flow, selectedIndex !== null && selectedIndex >= 0 ? selectedIndex : null)
  const blockIds = agent.ids.list(flow)
  return {
    ...summary,
    nodes: summary.nodes.map((node, i) => ({ ...node, blockId: blockIds[i] })),
    ui: {
      ...createFlow?.summary(),
      ...components.summary(),
      ...([...walk(flow.steps)].some(isSubflowRef) ? { expanded: expandedState(flow) } : {}),
      dialog: activeDialogName(),
      view: sourcePanel.hidden ? "canvas" : "code",
      source: codeView.state(),
      variants: variants.summary(flow),
      agent: agent.state(view.nodes),
      guide: guideView($("#guide"), cards),
      inspector: !sourcePanel.hidden || inspector.hidden ? null : { nodeIndex: selectedIndex, field: inspector.contains(document.activeElement) ? document.activeElement.dataset.field ?? null : null },
      visibleNodes: !sourcePanel.hidden ? [] : view.nodes.flatMap(({ x, y }, i) => x * scale + tx >= 0 && x * scale + tx <= canvas.clientWidth && y * scale + ty >= 0 && y * scale + ty <= canvas.clientHeight ? [i] : []),
      camera: { scale, tx, ty },
      canUndo: past.length > 0,
      canRedo: future.length > 0,
      libraryQuery: $("#find")?.value ?? "",
      playback: playbackSnapshot()
    }
  }
}

// Saved components exist only in this browser, so an agent exports from here.
function expandedState(flow) {
  try { return children.expand(flow) } catch { /* The export reports the missing version. */ }
}

// Resolve when the runner reaches a decision or settles. A slow run still returns
// its actual in-progress state within the browser command deadline.
function waitForPlayback() {
  const dialog = $("#playback")
  return new Promise(resolve => {
    const observer = new MutationObserver(check)
    const timeout = setTimeout(finish, 1800)
    function finish() {
      clearTimeout(timeout)
      observer.disconnect()
      resolve()
    }
    function check() {
      if (!dialog.open || dialog.querySelector("#stop-run")?.hidden || dialog.querySelector("#trace .question")) finish()
    }
    observer.observe(dialog, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] })
    check()
  })
}

// Show what an agent's undo or redo changed, like any other agent edit.
function travel(from, to) {
  const settle = agent.edit()
  try { history(from, to, true) } catch (error) { settle.cancel(); throw error }
  settle()
}

async function executeStudioCommand(command, args = {}) {
  if (command === "get_studio_state") return getStudioState()

  if ($("#run-history")?.open) throw new Error("Wait for the person to finish reviewing run history.")
  agent.check()
  const action = command === "ui_control" ? args.action : command
  if (action !== "point_at") {
    if (document.activeElement?.matches("#name, #variant-name, #inspector input, #inspector textarea, #world [data-inline]") && !["notify", "zoom", "pan"].includes(action)) {
      throw new Error("The person is editing a field. Wait for them to finish.")
    }
    // Moving the view or posting a notice keeps what the agent is showing.
    if (!["notify", "zoom", "pan"].includes(action)) agent.action(String(action).replaceAll("_", " "))
  }

  if (components.scoped() && !["notify", "zoom", "pan"].includes(action)) throw new Error("The person is editing a component. Wait for them to finish.")
  if (createFlow.isEditing()) throw new Error("Wait for the person to finish editing the step.")
  if (command === "guide_workflow") {
    if ($("dialog[open]")) throw new Error("Close the current dialog first.")
    const refs = args.references ?? []
    if (!Array.isArray(refs) || refs.length > 8) throw new Error("Provide up to eight references.")
    const sources = refs.map(entry => {
      if (!["skill", "project"].includes(entry?.kind) || typeof (entry.summary ?? "") !== "string" || entry.summary?.length > 400) throw new Error("Invalid reference.")
      return { ...normalizeFlow(entry.flow), sourceKind: entry.kind, description: entry.summary }
    })
    const proposal = args.flow ? normalizeFlow(args.flow) : null
    createFlow.open()
    createFlow.getWizard().start(args.request, proposal, sources)
    return getStudioState()
  }
  if (command === "present_decision") {
    createFlow.offer(args)
    return getStudioState()
  }
  if (command === "review_draft") {
    if (!createFlow.isActive()) throw new Error("Open a draft in the creator first.")
    createFlow.getWizard().setAgentReview(args)
    return getStudioState()
  }
  if (createFlow.isActive() && !createFlow.hasDraft() && !(command === "ui_control" && ["notify", "close_dialog"].includes(action))) {
    throw new Error("Use guide_workflow to describe the request, then edit the built draft.")
  }

  if (command === "project_eval") {
    if ($("dialog[open]")) throw new Error("Wait for the person to close the current dialog.")
    return openProjectEvals(args)
  }

  if (command === "inspect_workflow") {
    if (!sourcePanel.hidden || $("dialog:modal")) throw new Error("Return to the canvas first.")
    await modes.command(args)
    if (args.action === "rerun") await waitForPlayback()
    return { workspace: modes.summary() }
  }
  // An edit shows on the canvas where the person can follow it.
  if (!["ui_control", "project_eval"].includes(command)) modes.setMode("build")

  if (command === "set_workflow") {
    const next = normalizeFlow(args.flow)
    const settle = agent.edit()
    load(next)
    settle()
    return getStudioState()
  }

  const mutatorsFor = (flow, args) => ({
    rename_workflow: () => applyRenameWorkflow(flow, args),
    set_trigger: () => applySetTrigger(flow, args),
    add_block: () => applyAddBlock(flow, args),
    insert_pattern: () => applyInsertPattern(flow, cards, args),
    update_block: () => applyUpdateBlock(flow, args),
    move_block: () => applyMoveBlock(flow, args),
    duplicate_block: () => applyDuplicateBlock(flow, args),
    delete_block: () => applyDeleteBlock(flow, args),
    manage_lanes: () => applyManageLanes(flow, args),
    connect_output: () => applyConnectOutput(flow, args),
    // A command that saves to the library is only reachable by its own name, never from a proposal.
    ...Object.fromEntries([...instanceCommands, ...(isComponentCommand(command) ? [command] : [])]
      .map(name => [name, () => applyComponentCommand(flow, name, args, children)]))
  })

  if (command === "propose_changes") {
    if ($("dialog[open]") || !sourcePanel.hidden || createFlow.isActive()) throw new Error("Return to the canvas before proposing changes.")
    agent.propose(args, (draft, tool, input) => mutatorsFor(draft, input)[tool]())
    return getStudioState()
  }

  if (Object.hasOwn(mutatorsFor(flow, args), command)) {
    const focusIndex = document.activeElement?.dataset.node
    const outcome = agent.run(draft => mutatorsFor(draft, args)[command](), !isComponentCommand(command) || instanceCommands.includes(command))
    const settle = agent.edit()
    checkpoint()
    flow = outcome.flow
    paint(false)
    const nextSelected = outcome.selectedNodeIndex !== null ? (view.nodes[outcome.selectedNodeIndex]?.step ?? null) : null
    select(nextSelected)
    persist()
    if (focusIndex != null) world.querySelector('[data-node="' + focusIndex + '"]')?.focus({ preventScroll: true })
    else if (!zoomViewport) fit()
    if (outcome.meta?.component) $("#palette").innerHTML = palette($("#find").value)
    settle()
    return { ...getStudioState(), ...outcome.meta }
  }

  if (command === "ui_control") {
    const act = args.action
    switch (act) {
      case "show_code":
      case "show_canvas":
        if (act === "show_canvas" && codeView.dirty()) throw new Error("Finish editing flow.ts first.")
        showCode(act === "show_code")
        return getStudioState()
      case "save_variant":
      case "save_current":
      case "open_variant":
        manageVariant(act, args)
        return getStudioState()
      case "point_at":
        if (!sourcePanel.hidden && (args.nodeIndex != null || args.blockIds)) throw new Error("Code view is open. Switch to show_canvas before pointing.")
        agent.point(view.nodes, args)
        return getStudioState()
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
        travel(past, future)
        return getStudioState()
      }
      case "redo": {
        if (!future.length) throw new Error("Nothing to redo.")
        travel(future, past)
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
        if (args.dialog === "connect") throw new Error("The person opens private connection settings from the toolbar.")
        document.querySelectorAll("dialog[open]").forEach(d => d.close())
        const dialog = args.dialog
        if (dialog === "none") return getStudioState()
        // Older agents still ask for "templates". Starters now lead Patterns.
        if (dialog === "guide" || dialog === "templates") {
          browse(after(selected))
          if (typeof args.category === "string") {
            const btn = [...document.querySelectorAll("#guide [data-filter]")].find(el => el.dataset.filter === args.category)
            btn?.click()
          }
          if (typeof args.search === "string") {
            $("#search").value = args.search
            $("#search").dispatchEvent(new Event("input"))
          }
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
        if (["prompt", "preview", "install", "typescript", "trigger"].includes(dialog)) {
          const issue = problem(children.expand(flow))
          if (issue) throw new Error(issue)
          actions[dialog]()
          return getStudioState()
        }
        if (dialog === "playback") {
          const issue = problem(children.expand(flow))
          if (issue) throw new Error(issue)
          actions.play()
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
        const issue = problem(children.expand(flow))
        if (issue) throw new Error(issue)
        const named = flow.trigger.inputs ?? []
        const { inputs = {}, input = "" } = args
        if (typeof input !== "string" || (!named.length && !input.trim())) throw new Error("Provide trigger input to run the workflow.")
        if (!inputs || typeof inputs !== "object" || Array.isArray(inputs)) throw new Error("Provide named inputs as an object.")
        for (const key of Object.keys(inputs)) {
          if (!named.some(item => item.key === key)) throw new Error(`Unknown trigger input “${key}”.`)
        }
        for (const { key } of named) {
          const value = inputs[key]
          if (!Object.hasOwn(inputs, key) || typeof value !== "string" || !value.trim() || value.length > 12000 || /[\r\n]/.test(value)) {
            throw new Error(`Provide a nonblank single line of up to 12000 characters for “${key}”.`)
          }
        }
        document.querySelectorAll("dialog[open]").forEach(d => d.close())
        actions.play()
        const field = $("#playback #run-input")
        field.value = input.trim()
        for (const { key } of named) $(`#playback [data-run-input="${key}"]`).value = inputs[key]
        const manualBox = $("#playback #manual-paths")
        if (manualBox) manualBox.checked = args.manualPaths !== false
        const start = $("#playback #start-run")
        agentRuns.add(start)
        start.click()
        await waitForPlayback()
        return getStudioState()
      }
      case "stop_run": {
        const stopBtn = $("#playback #stop-run")
        if (!stopBtn || stopBtn.hidden) throw new Error("No workflow run is currently active.")
        stopBtn.click()
        await waitForPlayback()
        return getStudioState()
      }
      case "answer_run_prompt": {
        const question = $("#playback #trace .question")
        if (!question) throw new Error("No workflow prompt is currently waiting for input.")
        if (!agentOwnsRun() || !question.dataset.agentAnswer) {
          throw new Error("This prompt requires a human decision in the run panel.")
        }
        const area = question.querySelector("textarea")
        const buttons = [...question.querySelectorAll("button")]
        let targetBtn
        if (args.choice === undefined && area && buttons.length === 1) {
          targetBtn = buttons[0]
        } else if (Number.isInteger(args.choice) && buttons[args.choice]) {
          targetBtn = buttons[args.choice]
        } else if (typeof args.choice === "string" && args.choice.trim()) {
          const wanted = args.choice.trim().toLowerCase()
          const matches = buttons.filter(b => b.textContent.trim().toLowerCase() === wanted)
          if (matches.length === 1) targetBtn = matches[0]
        }
        if (!targetBtn) {
          throw new Error(`Provide a valid choice index or unique label. Available: ${buttons.map(b => b.textContent).join(", ")}.`)
        }
        if (area) {
          if (typeof args.value !== "string" || !args.value.trim()) {
            throw new Error("Provide a non-empty value for the waiting tool prompt.")
          }
          area.value = args.value
        }
        targetBtn.click()
        await waitForPlayback()
        return getStudioState()
      }
      default:
        throw new Error(`Unknown ui_control action "${act}".`)
    }
  }

  throw new Error(`Unknown studio command "${command}".`)
}

connect(() => ({ flow, selected, nodes: view.nodes, publish: components.publish, choose: blocks.choose }), checkpoint, update, notify)
$("#palette").innerHTML = palette()
if (restored) showDraftStatus()
paint()
select(selected)
mcpBridge = createMcpBridge({
  getState: getStudioState,
  delivered: () => agent.delivered(),
  restorePause(paused) { agent.setPaused(paused) },
  keepLocalFlow(agentFlow) {
    checkpoint(null, JSON.stringify(agentFlow), originFor(agentFlow))
    persist(false)
    notifyUndo("Kept this draft. Undo restores the agent’s version.")
  },
  applySyncedFlow(nextFlow, nextSelectedIndex) {
    components.leave()
    if (JSON.stringify(nextFlow) === JSON.stringify(flow)) {
      select(nextSelectedIndex === null ? null : view.nodes[nextSelectedIndex]?.step ?? null)
      return
    }
    checkpoint()
    variants.context = originFor(nextFlow)
    flow = readDraft(JSON.stringify(nextFlow))
    paint(false)
    const targetStep = nextSelectedIndex !== null ? (view.nodes[nextSelectedIndex]?.step ?? null) : null
    select(targetStep)
    persist(false)
    fit()
    notifyUndo("Connected to agent session. Undo restores your previous draft.")
  },
  executeCommand: executeStudioCommand
}, refreshConnectDialog)
createFlow = mountCreateFlow(studio, {
  cards,
  load,
  notify,
  getFlow: () => flow,
  getMcpBridge: () => mcpBridge,
  openExport: () => actions.preview(),
  edit(next) { checkpoint(); flow = next; update(null) },
  canUndo: () => past.length > 0,
  undo: () => history(past, future),
  connect: () => openConnectDialog(),
  paused: () => agent.state(view.nodes).paused,
  clientName: () => ({ claude: "Claude", codex: "Codex", agy: "Antigravity", cursor: "Cursor" })[mcpClient] || "Agent",
  getSavedFlows: () => variants.allFlows(),
  takeOver: () => agent.setPaused(!agent.state(view.nodes).paused)
})
refreshConnectDialog()
createFlow.restore()
components.restore()
new ResizeObserver(() => {
  // Code hides a row of the phone header. Its temporary height must not
  // overwrite a fitted or manually zoomed camera behind the source panel.
  if (!sourcePanel.hidden) return
  paint()
  // Opening the inspector can queue a resize before a user or agent sets zoom.
  // Only refit if the dimensions have changed since that explicit command.
  if (zoomViewport?.width === canvas.clientWidth && zoomViewport.height === canvas.clientHeight) return
  fit()
}).observe(canvas)
// Late fonts can wrap the toolbar without resizing the canvas. Keep a camera
// that the person or an agent has moved.
new ResizeObserver(() => {
  if (sourcePanel.hidden && world.style.transform === fitted) fit()
}).observe($(".tools"))

async function openLink() {
  const href = location.href
  try {
    const linked = await readUrlFlow(location, cards)
    if (!linked || location.href !== href) return
    for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close()
    createFlow.close()
    cancelMove()
    components.leave()
    checkpoint()
    flow = linked.flow
    installed = liveDefinition(resolved())
    variants.context = originFor(flow, linked.source === "pattern")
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
// A new visit never sends the draft anywhere until the person chooses an agent.
// Keep deep links, restored sessions and returning editors in their existing context.
if (!restored && !location.search && !location.hash && !mcpBridge.getState().session) {
  const seen = "smithers.flows.welcome.v1"
  try {
    if (!localStorage.getItem(seen)) {
      openConnectDialog(true)
      localStorage.setItem(seen, "seen")
    }
  } catch { /* The canvas also works without persistent storage. */ }
}
if (location.search === "?create" && !location.hash) {
  // This is an entry point, never a request to generate or run a workflow.
  window.history.replaceState(window.history.state, "", location.pathname)
  createFlow.open()
}
window.addEventListener("hashchange", openLink)
openLink()
