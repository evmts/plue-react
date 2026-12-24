// Direct editing of expressive blocks on the canvas: semantic zoom, inline
// controls, draggable checks, score trends and typed pins. The studio owns the
// flow and its history; this module changes it only through the host.
import { checkTypes, makeCheck, MAX_CHECKS } from "./checks.mjs"
import { decides, formatCondition, parseCondition, scored } from "./conditions.mjs"
import { applySettings } from "./control-ops.mjs"
import { conditionEditor, inlineFields } from "./control-panel.mjs"
import { acceptsText } from "./controls.mjs"
import { block, conditionSources, isTrigger, outputKey, readDraft, reference, sources, walk } from "./flow.mjs"
import { esc, icon } from "./icons.mjs"
import { browserMemory } from "./memory-store.mjs"
import { recordScore, scoresFor, trend } from "./score-history.mjs"
import { isSubflowRef } from "./subflows.mjs"
import { applyConnectOutput, indexNodes } from "./workflow-ops.mjs"

export const zoomLevels = [.25, .5, 1, 1.5, 2]
const levelOf = scale => scale < .55 ? "overview" : scale > 1.1 ? "detail" : "summary"
const checkData = "application/x-smithers-check", pinData = "application/x-smithers-pin"

export function blockCanvas(host) {
  const { canvas, world, inspector, popup, state, checkpoint, notify } = host
  const memory = browserMemory()
  let dragged, shelfBefore, scale = 1

  const picker = document.createElement("select")
  picker.id = "zoom-level"
  picker.title = "Zoom level"
  picker.setAttribute("aria-label", "Zoom level")
  picker.innerHTML = `<option value="" hidden></option>${zoomLevels.map(value => `<option value="${value}">${value * 100}%</option>`).join("")}`
  picker.onchange = () => host.zoomTo(Number(picker.value))
  const menu = document.createElement("span")
  menu.id = "zoom-menu"
  menu.innerHTML = icon("down", 14)
  menu.append(picker)
  canvas.querySelector("#percent").after(menu)

  function camera(next) {
    scale = next
    picker.value = zoomLevels.find(value => Math.abs(value - next) < .005) ?? ""
    const level = levelOf(next)
    if (canvas.dataset.zoom === level) return
    canvas.dataset.zoom = level
    renderInline()
  }

  function renderInline() {
    world.querySelectorAll(".inline-fields").forEach(el => el.remove())
    if (levelOf(scale) !== "detail" || host.readonly()) return
    const left = canvas.clientWidth < 580 ? 49 : 69
    world.insertAdjacentHTML("beforeend", state().nodes.map(({ step, x, y, width }, i) => {
      const fields = i && !isSubflowRef(step) ? inlineFields(step) : ""
      return fields && `<div class="inline-fields" role="group" aria-label="${esc(step.name)}" style="left:${x - width / 2 + left}px;top:${y + 44}px;width:${Math.min(width, 266) - left - 14}px">${
        fields.replaceAll("data-inline=", `data-inline-node="${i}" data-inline=`)}</div>`
    }).join(""))
  }

  function score(step, text) {
    const own = host.original(step)
    if (scored(own)) recordScore(host.family(), state().flow, own, text)
  }

  function paint() {
    const { flow, nodes } = state()
    nodes.forEach(({ step }, i) => {
      if (!scored(step)) return
      const points = scoresFor(host.family(), flow, step)
      if (points.length) world.querySelector(`[data-node="${i}"] .lines`)?.insertAdjacentHTML("afterend", trend(points, step.threshold))
    })
    renderInline()
  }

  // Redraws the canvas and, when the block is selected, its settings.
  function changed(step) {
    if (state().selected === step) host.refresh(step)
    else host.touch()
  }

  function editInline(el) {
    const { step } = state().nodes[el.dataset.inlineNode], key = el.dataset.inline
    try {
      const before = JSON.stringify(state().flow), draft = structuredClone(step)
      if (key === "condition") draft.text = formatCondition({ ...parseCondition(step.text), value: el.value })
      else if (["repeat", "eval"].includes(step.kind)) {
        if (!el.value || !el.checkValidity()) throw new Error(`Enter a whole number from ${el.min} to ${el.max}.`)
        draft[key] = String(Number(el.value))
      } else applySettings(draft, { [key]: el.value })
      checkpoint(null, before)
      for (const name of Object.keys(step)) if (!(name in draft)) delete step[name]
      Object.assign(step, { ...draft, lists: step.lists })
      // Leaving a field reports the change before focus arrives at the next one.
      setTimeout(() => {
        const { inline, inlineNode } = document.activeElement?.dataset ?? {}
        changed(step)
        if (inline) world.querySelector(`[data-inline="${inline}"][data-inline-node="${inlineNode}"]`)?.focus({ preventScroll: true })
      })
    } catch (error) {
      notify(error.message)
      renderInline()
    }
  }

  // Checks

  const openCheck = i => {
    const item = inspector.querySelector(`[data-check-item="${i}"]`)
    if (item) item.open = true
    return item
  }
  function editChecks(step, edit, focus) {
    checkpoint()
    edit(step.checks)
    if (state().selected === step) {
      host.refresh(step)
      focus?.()
    } else host.select(step)
  }
  function addCheck(step, kind, at = step.checks.length) {
    if (step.checks.length >= MAX_CHECKS) return notify(`A suite has at most ${MAX_CHECKS} checks.`)
    editChecks(step, checks => checks.splice(at, 0, makeCheck(kind)), () => openCheck(at)?.querySelector("summary").focus({ preventScroll: true }))
  }
  function moveCheck(from, i, to, at) {
    if (from === to && (at === i || at === i + 1)) return
    if (from !== to && to.checks.length >= MAX_CHECKS) return notify(`A suite has at most ${MAX_CHECKS} checks.`)
    if (from !== to && from.checks.length === 1) return notify("Keep at least one check in each suite.")
    checkpoint()
    const [check] = from.checks.splice(i, 1)
    to.checks.splice(from === to && at > i ? at - 1 : at, 0, check)
    changed(to)
  }

  // Typed pins

  const uses = (step, key) => !!key && step.text.includes("{{" + key + "}}")
  function repeatBody(source) {
    const { flow, nodes } = state(), { list } = nodes.find(node => node.step === source)
    const last = list.indexOf(source), first = Math.max(0, last - 1), body = list.slice(first, last + 1)
    const inside = new Set(walk(body))
    // A step outside the new repeat could no longer read these results.
    const blocked = [...walk(flow.steps)].some(step => !inside.has(step) && [...inside].some(item => uses(step, item.key)))
    return { list, first, body, blocked }
  }
  function insertDecision(source, pin, kind) {
    const next = readDraft(JSON.stringify(state().flow)), index = state().nodes.findIndex(node => node.step === source)
    const entry = indexNodes(next)[index], step = entry.step
    reference(next, step)
    const text = formatCondition({ key: outputKey(step), pin })
    let added
    if (kind === "branch") {
      added = block("branch", pin === "score" ? "Score high enough?" : "Passed?", { text, labels: ["Yes", "No"], lists: [
        [block("agent", "Continue", { text: "Continue with the checked result." })], [block("agent", "Fix", { text: "Fix what the evaluation reported." })]] })
      entry.list.splice(entry.indexInList + 1, 0, added)
    } else {
      const first = Math.max(0, entry.indexInList - 1), body = entry.list.slice(first, entry.indexInList + 1)
      added = block("repeat", "Repeat until it passes", { text, lists: [body] })
      entry.list.splice(first, body.length, added)
    }
    host.commit(next, indexNodes(next).findIndex(item => item.step === added))
  }
  function connect(sourceNodeIndex, targetNodeIndex, pin) {
    try {
      const { flow } = applyConnectOutput(state().flow, { sourceNodeIndex, targetNodeIndex, ...(pin ? { pin } : {}) })
      host.commit(flow, targetNodeIndex)
    } catch (error) { notify(error.message) }
  }
  // The pointer, keyboard and touch all choose a target from the same list.
  function choose(index, pin) {
    const { flow, nodes } = state(), source = nodes[index].step
    const rows = nodes.flatMap(({ step }, i) => {
      if (!i || step === source) return []
      if (!(pin ? conditionSources(flow, step) : sources(flow, step)).includes(source)) return []
      if (!pin) return !acceptsText(step) || (step.kind === "tool" && step.role === "Subflow") ? [] : [{ index: i, step, note: "Instructions" }]
      return ["branch", "repeat"].includes(step.kind) ? [{ index: i, step, note: decides(step) ? "Condition" : "Needs two paths", disabled: !decides(step) }] : []
    })
    const inserts = !pin ? [["agent", "plus", "New step with this result", ""]] : [
      ["branch", "branch", "New If / else", ""], ["repeat", "repeat", "Repeat until it passes", repeatBody(source).blocked ? "Later steps read this result" : ""]]
    const title = pin === "score" ? "Score" : pin === "verdict" ? "Verdict" : "Result"
    host.modal(`<div class="heading"><h2>${title} from ${esc(source.name)}</h2><button data-action="close" title="Close" aria-label="Close">${icon("close")}</button></div>
      <div class="options component-targets pin-targets">${rows.map((row, i) => `<button class="btn" data-target="${i}" ${row.disabled ? "disabled" : ""}>${icon(row.step.kind, 17)}<span>${esc(row.step.name)}</span><small>${row.note}</small></button>`).join("")}
      ${inserts.map(([kind, glyph, label, note]) => `<button class="btn" data-insert="${kind}" ${note ? "disabled" : ""}>${icon(glyph, 17)}<span>${label}</span>${note && `<small>${note}</small>`}</button>`).join("")}</div>`, "pin-picker")
    popup.querySelector(".pin-targets").onclick = event => {
      const button = event.target.closest("button")
      if (!button || button.disabled) return
      popup.close()
      if (button.dataset.target) return connect(index, rows[button.dataset.target].index, pin)
      if (pin) return insertDecision(source, pin, button.dataset.insert)
      const next = readDraft(JSON.stringify(flow)), entry = indexNodes(next)[index]
      const step = block("agent", "Use " + source.name.slice(0, 70), { text: "Use this result: " + reference(next, entry.step) })
      if (index) entry.list.splice(entry.indexInList + 1, 0, step)
      else next.steps.unshift(step)
      host.commit(next, indexNodes(next).findIndex(item => item.step === step))
    }
  }

  function editCondition(el) {
    const { flow, selected } = state(), part = el.dataset.condition, before = JSON.stringify(flow)
    const items = conditionSources(flow, selected).filter(scored)
    try {
      let text
      if (part === "source") {
        const [i, pin] = el.value.split(":")
        if (el.value) {
          reference(flow, items[i])
          text = formatCondition({ key: outputKey(items[i]), pin })
        } else text = selected.kind === "repeat" ? "The result meets every requirement" : "Choose the first path when the result is ready."
      } else {
        if (!el.value || !el.checkValidity()) return
        text = formatCondition({ ...parseCondition(selected.text), [part]: el.value })
      }
      checkpoint(part === "source" ? null : el, before)
      selected.text = text
      if (part === "source") {
        host.refresh(selected)
        inspector.querySelector("[data-condition=source]")?.focus({ preventScroll: true })
      } else host.touch()
    } catch (error) { notify(error.message) }
  }

  function inspect(step) {
    const shelf = name => {
      const button = document.querySelector(`[data-shelf="${name}"]`)
      if (button?.getClientRects().length && !document.querySelector("#find").value) button.click()
    }
    const active = document.querySelector("[data-shelf][aria-pressed=true]")?.dataset.shelf
    if (step?.kind === "suite" && !shelfBefore && active !== "evaluators") {
      shelfBefore = active
      shelf("evaluators")
    } else if (step?.kind !== "suite" && shelfBefore) {
      if (active === "evaluators") shelf(shelfBefore)
      shelfBefore = undefined
    }
    if (!step || isTrigger(step.kind)) return
    const text = inspector.querySelector("[data-field=text]")?.closest("label"), editor = conditionEditor(state().flow, step)
    if (editor && text) {
      text.insertAdjacentHTML("beforebegin", editor)
      text.hidden = !!parseCondition(step.text)
    }
    if (step.kind === "memory") {
      const saved = memory.find(step.namespace, step.text)
      inspector.querySelector(".config").insertAdjacentHTML("beforeend", saved
        ? `<div class="memory-saved"><small>Saved ${esc(new Date(saved.at).toLocaleString())}</small><button class="btn" data-memory-clear>Clear</button></div>` : "")
    }
  }

  inspector.addEventListener("input", event => {
    const el = event.target, { checkPart: part, i } = el.dataset
    if (el.dataset.condition && el.tagName === "INPUT") return editCondition(el)
    if (!part) return
    checkpoint(el)
    state().selected.checks[i][part] = part === "required" ? el.checked : el.value
    if (part === "name") el.closest("details").querySelector("summary span").textContent = el.value
    host.touch()
  })
  inspector.addEventListener("change", event => {
    const el = event.target
    if (el.dataset.condition && el.tagName === "SELECT") editCondition(el)
    if (el.hasAttribute("data-check-add") && el.value) addCheck(state().selected, el.value)
  })
  world.addEventListener("change", event => { if (event.target.dataset.inline) editInline(event.target) })
  // Keys and pointers belong to the field, not to the canvas around it.
  world.addEventListener("keydown", event => {
    if (!event.target.dataset.inline || !["Escape", "Enter"].includes(event.key)) return
    event.stopPropagation()
    if (event.key === "Escape" && event.target.matches("input")) event.target.value = event.target.defaultValue
    event.target.blur()
  })

  document.addEventListener("click", event => {
    const el = event.target.closest("[data-pin], [data-check], [data-check-kind], [data-check-move], [data-check-remove], [data-memory-clear]")
    if (!el || el.disabled || host.readonly()) return
    const { selected, nodes } = state(), data = el.dataset
    if (data.pin) return choose(Number(data.pinNode), data.pin)
    if (data.check) {
      host.select(nodes[data.suite].step)
      openCheck(data.check)?.scrollIntoView({ block: "nearest" })
      return
    }
    if (data.checkKind) {
      if (selected?.kind === "suite") return addCheck(selected, data.checkKind)
      return host.add(block("suite", "Eval suite", { checks: [makeCheck(data.checkKind)] }))
    }
    if (data.checkMove) {
      const i = Number(data.checkMove), to = i + Number(data.by)
      return editChecks(selected, checks => checks.splice(to, 0, ...checks.splice(i, 1)), () =>
        (inspector.querySelector(`[data-check-move="${to}"][data-by="${data.by}"]:not([disabled])`) ?? inspector.querySelector(`[data-check-item="${to}"] summary`))?.focus({ preventScroll: true }))
    }
    if (data.checkRemove) {
      if (selected.checks.length === 1) return notify("Keep at least one check.")
      return editChecks(selected, checks => checks.splice(data.checkRemove, 1), () => inspector.querySelector("[data-check-add]")?.focus({ preventScroll: true }))
    }
    memory.clear(selected.namespace, selected.text)
    host.refresh(selected)
  })

  // Dragging

  document.addEventListener("dragstart", event => {
    const el = event.target.closest?.("[data-pin], [data-check], [data-check-kind]")
    if (!el || host.readonly()) return
    dragged = { ...el.dataset }
    event.dataTransfer.setData(dragged.pin ? pinData : checkData, dragged.pin ?? dragged.checkKind ?? dragged.check)
    event.dataTransfer.effectAllowed = "copyMove"
  })
  let hover
  const clear = () => {
    hover?.classList.remove("drop", "refuse")
    hover = undefined
  }
  function target(event) {
    const row = event.target.closest?.("[data-check]"), node = row ? world.querySelector(`[data-node="${row.dataset.suite}"]`) : event.target.closest?.("#world [data-node]")
    if (!node) return
    const { flow, nodes } = state(), { step } = nodes[node.dataset.node]
    if (dragged.pin) {
      const source = nodes[dragged.pinNode].step
      return { el: node, step, ok: decides(step) && conditionSources(flow, step).includes(source) }
    }
    if (step.kind !== "suite") return { el: node, step, ok: false }
    const box = row?.getBoundingClientRect()
    const at = row ? Math.min(Number(row.dataset.check) + (event.clientY > box.top + box.height / 2 ? 1 : 0), step.checks.length) : step.checks.length
    return { el: row ?? node, step, ok: true, at }
  }
  document.addEventListener("dragover", event => {
    if (!dragged) return
    clear()
    const to = target(event)
    if (!to) return
    hover = to.el
    hover.classList.add(to.ok ? "drop" : "refuse")
    if (dragged.pin || to.ok) event.preventDefault()
    event.dataTransfer.dropEffect = to.ok ? "copy" : "none"
  })
  document.addEventListener("drop", event => {
    if (!dragged) return
    const from = dragged, to = target(event), { nodes } = state()
    dragged = undefined
    clear()
    if (!to) return
    event.preventDefault()
    if (from.pin) return connect(Number(from.pinNode), nodes.findIndex(node => node.step === to.step), from.pin)
    if (!to.ok) return
    if (from.checkKind) addCheck(to.step, from.checkKind, to.at)
    else moveCheck(nodes[from.suite].step, Number(from.check), to.step, to.at)
  })
  // The browser never drops on a refused target, so explain it here.
  document.addEventListener("dragend", () => {
    const from = dragged, refused = hover?.matches(".refuse[data-node]") && hover.dataset.node
    dragged = undefined
    clear()
    if (!from || !refused) return
    if (from.pin) connect(Number(from.pinNode), Number(refused), from.pin)
    else notify("Checks belong in an Eval suite.")
  })

  return { camera, paint, inspect, choose, memory, score }
}
