import { block, caption, executableProblem, readDraft, exportSkill, walk } from "./flow.mjs"
import { esc, icon } from "./icons.mjs"
import { describe } from "./generate.mjs"

export const Stage = { describe: 0, search: 1, choose: 2, build: 3, review: 4 }
const stageNames = ["Describe the workflow", "Find existing workflows", "Choose an approach", "Build the draft", "Review the draft"]
const stageIcons = ["manual", "search", "branch", "tool", "check"]

// ── Decision tool ───────────────────────────────────────────
export function createDecision(options = {}) {
  const { countdown = 5, autoNext = true } = options
  let choices = [], recommended = 0, timer = null, remaining = countdown
  let onChoose = null, paused = false, resolved = false

  function clear() { if (timer) { clearInterval(timer); timer = null } }

  function tick() {
    if (typeof document !== "undefined" && document.hidden) return
    remaining--
    if (remaining <= 0) { clear(); resolved = true; onChoose?.(recommended) }
  }

  function startTimer() {
    if (resolved || paused || timer) return
    timer = setInterval(tick, 1000)
  }

  return {
    get paused() { return paused },
    get resolved() { return resolved },
    get remaining() { return remaining },
    get choices() { return choices },
    get recommended() { return recommended },

    present(items, rec = 0) {
      if (!items.length) throw new Error("Provide at least one choice.")
      clear()
      choices = items
      recommended = Math.min(rec, items.length - 1)
      remaining = countdown
      resolved = false
      paused = !autoNext
      return new Promise(resolve => {
        onChoose = resolve
        if (autoNext) startTimer()
      })
    },

    choose(index) {
      if (resolved) return
      clear()
      resolved = true
      onChoose?.(Math.min(index, choices.length - 1))
    },

    pause() { paused = true; clear() },
    resume() {
      if (resolved) return
      paused = false
      startTimer()
    },

    destroy() { clear(); choices = []; resolved = true }
  }
}

// ── Reference matching ──────────────────────────────────────
export function findReferences(request, cards = [], savedFlows = [], projectFlows = []) {
  if (!request?.trim()) return []
  const lower = request.toLowerCase()
  const terms = [...new Set(lower.match(/[\p{L}\p{N}]+/gu) || [])].filter(w => w.length > 2 && !["for", "the", "and", "with", "every", "then", "from", "that", "this", "when", "into", "make", "run", "flow", "workflow"].includes(w))

  function score(text) {
    const t = text.toLowerCase()
    return terms.reduce((n, term) => n + (t.split(/[^\p{L}\p{N}]+/u).includes(term) ? 1 : 0), 0)
  }

  const patterns = cards.map((card, index) => ({
    type: "catalog", name: card.name, summary: card.description,
    source: card, index, score: score(card.name + " " + card.description)
  })).filter(r => r.score > 0).sort((a, b) => b.score - a.score).slice(0, 3)

  const saved = savedFlows.map((f, i) => ({
    type: "saved", name: f.name, summary: f.description || (f.trigger ? caption(f.trigger) : ""),
    source: f, index: i, score: 1.3 * score(f.name + " " + (f.description || ""))
  })).filter(r => r.score > 0).sort((a, b) => b.score - a.score).slice(0, 2)

  const project = projectFlows.map((f, i) => ({
    type: f.sourceKind || "project", name: f.name, summary: f.description || "",
    source: f, index: i, score: 2 * score(f.name + " " + (f.description || ""))
  })).filter(r => r.score > 0).sort((a, b) => b.score - a.score).slice(0, 2)

  return [...patterns, ...saved, ...project].sort((a, b) => b.score - a.score).filter(ref => {
    const overlap = score(ref.name + " " + ref.summary)
    return overlap >= Math.min(2, terms.length) || lower.includes(ref.name.toLowerCase())
  }).slice(0, 3)
}

// ── Approach definitions ────────────────────────────────────
export function approaches(refs) {
  const hasMatch = refs.length > 0
  return [
    hasMatch ? { key: "reuse", label: "Reuse unchanged", icon: "repeat", description: "Use the closest match without changes." } : null,
    hasMatch ? { key: "extend", label: "Extend a match", icon: "tool", description: "Adapt the closest match to your request." } : null,
    { key: "new", label: "Build from scratch", icon: "plus", description: "Create independent steps from the request." }
  ].filter(Boolean)
}

import { patternFlow } from "./patterns.mjs"

function referenceFlow(ref) {
  return ref.source.trigger ? readDraft(JSON.stringify(ref.source)) : patternFlow(ref.source)
}

export function generateDraft(approach, request, refs, cards) {
  if (approach === "new" || !refs.length) return describe(request, cards)
  const clone = referenceFlow(refs[0])
  if (approach === "reuse") return clone
  const proposed = describe(request, cards)
  if (proposed.trigger.kind !== "manual") clone.trigger = proposed.trigger
  const target = [...walk(clone.steps)].find(s => s.kind === "agent")
  if (target) target.text += "\n\nAdditional requirements\n" + request
  else clone.steps.splice(clone.steps.at(-1)?.kind === "output" ? -1 : clone.steps.length, 0, block("agent", "Adapt result", { text: request }))
  clone.name = clone.name.slice(0, 66) + " (extended)"
  return readDraft(JSON.stringify(clone))
}

// Compare the requested trigger and step names locally. This review is separate
// from a connected agent's judgement and from the single-path dry run.
export function compareDraft(draft, requested) {
  const a = draft.trigger
  const b = requested.trigger
  const triggerChanged = ["kind", "days", "time", "event"].some(key => a[key] !== b[key]) ||
    (["pull", "push"].includes(b.kind) && a.text !== b.text)
  const steps = [...walk(draft.steps)]
  const names = new Set(steps.map(s => s.name.trim().toLowerCase()))
  const missing = [...walk(requested.steps)].filter(s => !names.has(s.name.trim().toLowerCase()))
  const findings = []
  if (triggerChanged) findings.push("Trigger differs from “" + b.name + "”")
  if (missing.length) findings.push("No step named “" + missing[0].name + "”" + (missing.length > 1 ? " and " + (missing.length - 1) + " more" : ""))
  if (names.size !== steps.length) findings.push("Repeated step names")
  return { findings, notes: findings.join(" · ") || "Trigger and step names match" }
}

// Without an agent nobody can review the draft. That is not a failed review.
const awaitingReview = connected => connected
  ? { passed: false, pending: true, notes: "Awaiting agent review" }
  : { passed: false, pending: false, unavailable: true, notes: "Connect for review" }

export function checkDraft(flow, revision, agentConnected = false) {
  const errors = []
  let roundTrip = false
  try {
    const copy = readDraft(JSON.stringify(flow))
    roundTrip = true
    const issue = executableProblem(copy)
    if (issue) errors.push({ message: issue })
    else exportSkill(copy)
  } catch (error) { errors.push({ message: error.message }) }
  return {
    revision, roundTrip,
    tests: { passed: !errors.length, count: errors.length ? 0 : 3, errors },
    review: awaitingReview(agentConnected)
  }
}

const exportBlocked = checks => !!checks &&
  (!checks.tests.passed || checks.execution?.passed === false || !!checks.execution?.pending)

function exportNote(checks) {
  if (exportBlocked(checks)) return checks.execution?.pending
    ? "Export is available when the dry run finishes."
    : "Fix the failed check before you export."
  const review = checks?.review
  const issues = review && !review.unavailable && !review.pending && !review.passed
  const summary = issues ? "Check the agent’s feedback before exporting." : "Export when ready."
  return checks?.execution?.partial ? "The dry run stopped for manual input. Later steps were not run. " + summary : summary
}

// ── Stale guard ─────────────────────────────────────────────
export function staleGuard() {
  let rev = 0
  return {
    get revision() { return rev },
    bump() { return ++rev },
    isStale(r) { return r !== rev }
  }
}

// ── Creator graph nodes ─────────────────────────────────────
export function creatorGraphNodes() {
  return [
    { x: 12, y: 130, color: "orange", type: "Input", name: "Describe the workflow", icon: "manual" },
    { x: 243, y: 140, color: "violet", type: "Agent", name: "Find existing workflows", icon: "search" },
    { x: 462, y: 123, color: "blue", type: "Branch", name: "Choose an approach", icon: "branch" },
    { x: 632, y: 25, color: "violet", type: "Reuse", name: "Use as is", icon: "repeat" },
    { x: 632, y: 153, color: "violet", type: "Extend", name: "Adapt a match", icon: "tool" },
    { x: 632, y: 281, color: "violet", type: "New", name: "Start fresh", icon: "plus" },
    { x: 555, y: 388, color: "violet", type: "Draft", name: "Build the draft", icon: "tool" },
    { x: 293, y: 388, color: "green", type: "Verify", name: "Test and review", icon: "check" },
    { x: 32, y: 388, color: "green", type: "Output", name: "Workflow ready", icon: "output" }
  ]
}

// ── Render helpers ──────────────────────────────────────────
function stageStep(index, current, label) {
  const done = index < current
  const here = index === current
  const cls = done ? "cfw-done" : here ? "cfw-here" : ""
  return `<section class="cfw-stage ${cls}">
    <button class="cfw-step" ${index > current ? "disabled" : ""} ${here ? 'aria-current="step"' : ""} data-cfw-go="${index}">
      <span class="cfw-kind ${done ? "cfw-kind-done" : ""}">${icon(done ? "check" : stageIcons[index], 18)}</span>${label}
    </button>`
}

export function renderSidebar(state) {
  const { stage, decision, autoNext, agentStatus } = state
  let html = '<div class="cfw-bar"><h1>Create a workflow</h1><span class="cfw-sp"></span>'
  // Only a connected run advances by itself.
  if (agentStatus.connected) html += `<button class="cfw-toggle" role="switch" aria-checked="${autoNext}" data-cfw-action="toggle-auto">Auto-next <i class="cfw-toggle-track"><i class="cfw-toggle-thumb"></i></i></button>`
  html += `<button class="cfw-close" data-cfw-action="close" aria-label="Close" title="Close">${icon("close", 18)}</button></div>`
  html += `<div class="cfw-agent"><div class="cfw-avatar">${icon("agent", 18)}</div><div><b>${esc(agentStatus.name || "Agent")}</b><small>${esc(agentStatus.detail || "Not connected")}</small></div><span class="cfw-sp"></span>`
  if (agentStatus.connected) html += `<small class="cfw-connected cfw-mini"><i class="cfw-dot"></i>Connected</small>`
  html += "</div>"
  html += '<div class="cfw-run">'
  for (let i = 0; i < stageNames.length; i++) {
    html += stageStep(i, stage, stageNames[i])
    if (i === stage) {
      html += '<div class="cfw-body">'
      if (decision?.kind === "agent") {
        html += '<div class="cfw-decision"><b>' + esc(decision.question) + '</b>' + (agentStatus.connected ? '<span class="cfw-countdown"></span>' : "") +
          decision.choices.map((label, i) => '<button class="cfw-choice" data-cfw-choose="' + i + '">' + esc(label) + (i === decision.recommended ? " · Default" : "") + '</button>').join("") + '</div>'
      }
      html += stageContent(state)
      if (state.error) html += '<p role="alert">' + esc(state.error) + '</p>'
      if (stage > 0 && agentStatus.connected) html += '<p class="cfw-hint">Keep talking to ' + esc(agentStatus.name) + ' to refine this workflow.</p>'
      html += "</div>"
    }
    html += "</section>"
  }
  html += "</div>"
  return html
}

function stageContent(state) {
  const { stage, request, decision, refs, checks, autoNext, agentStatus } = state
  const tip = `<div class="cfw-admonition" role="note"><b class="cfw-flex">${icon("spark", 16)} Tip</b><span class="cfw-tipcopy">We recommend using dictation.</span></div>`
  if (stage === Stage.describe && !agentStatus.connected) {
    return `<textarea class="cfw-request" rows="5" maxlength="2000" aria-label="Workflow description" placeholder="Every Friday at 9am UTC, review open issues, then ask for approval, then write a team digest."></textarea>
      <p class="cfw-request-error" role="alert"></p>${tip}`
  }
  if (stage === Stage.describe) {
    return `<small>For example</small>
      <div class="cfw-quote">"Every morning, check my agents across all machines. Show me who's blocked and what needs my attention."</div>
      ${tip}
      <div class="cfw-flex"><small class="cfw-listening"><i class="cfw-dot"></i> Waiting for ${esc(agentStatus.name)}…</small></div>`
  }
  if (stage === Stage.search) {
    return `<div class="cfw-quote">${esc(request || "")}</div>
      <p>${refs?.length ? `${refs.length} match${refs.length > 1 ? "es" : ""} found in available sources.` : "No close matches."}</p>`
  }
  if (stage === Stage.choose) {
    let html = ""
    if (decision) {
      html += `<div class="cfw-decision"><div class="cfw-flex"><b class="cfw-sp">Decision · ${esc(refs[state.selected]?.name || "Approach")}</b>`
      html += !agentStatus.connected ? "</div></div>" : `
        <span class="cfw-countdown">${autoNext && !decision.paused ? decision.remaining : "Ⅱ"}</span></div>
        <p>${autoNext && !decision.paused ? "Continuing with the highlighted option." : "Auto-next is paused."}</p>
        <button class="cfw-compact" data-cfw-action="toggle-auto">${autoNext && !decision.paused ? "Pause countdown" : "Resume countdown"}</button></div>`
    }
    const app = approaches(refs || [])
    for (let i = 0; i < app.length; i++) {
      const a = app[i]
      const sel = decision ? i === decision.recommended : false
      html += `<button class="cfw-choice${sel ? " cfw-choice-sel" : ""}" data-cfw-choose="${i}">
        ${icon(a.icon, 18)}<span>${esc(a.label)}<small>${esc(a.description)}</small></span>
        ${sel ? '<span class="cfw-mint">' + icon("check", 16) + "</span>" : ""}</button>`
    }
    return html
  }
  if (stage === Stage.build) {
    let html = `<p>Walk through the steps or edit a node. Every change reruns checks.</p>`
    html += checksHtml(checks)
    return html
  }
  // review
  let html = "<h2>Review the draft</h2><p>Edit any step to test it again.</p>"
  html += checksHtml(checks)
  html += `<p>The draft is private. ${exportNote(checks)}</p>`
  return html
}

function checksHtml(checks) {
  let html = `<div class="cfw-checks" aria-live="polite">`
  if (checks) {
    html += `<div class="cfw-flex"><b>Draft v${checks.revision}</b><span class="cfw-sp"></span></div>`
    const testIcon = checks.tests.passed ? icon("check", 16) : icon("close", 16)
    const testLabel = checks.tests.passed ? checks.tests.count + " passed" : checks.tests.errors.length + " issue(s)"
    html += `<div class="cfw-log${checks.tests.passed ? "" : " cfw-log-err"}">${testIcon}Tests<small>${testLabel}</small></div>`
    if (checks.execution) {
      const { passed, partial, notes } = checks.execution
      const mark = passed ? "check" : partial ? "manual" : passed === false ? "close" : ""
      html += `<div class="cfw-log${mark === "close" ? " cfw-log-err" : ""}">${mark && icon(mark, 16)}Dry run<small>${esc(notes || "Running…")}</small></div>`
      if (mark === "close") html += '<button type="button" class="cfw-compact" data-cfw-action="recheck">Retry checks</button>'
    }
    if (checks.analysis) html += '<div class="cfw-log">Plan review<small>' + esc(checks.analysis.notes || "Checking…") + '</small></div>'
    const { pending, passed, unavailable, notes } = checks.review
    const reviewIcon = unavailable ? "" : pending ? '<i class="cfw-spin"></i>' : icon(passed ? "check" : "close", 16)
    html += `<div class="cfw-log${unavailable || pending || passed ? "" : " cfw-log-err"}">${reviewIcon}Agent review<small>${esc(notes || "Pending")}</small></div>`
    if (!checks.tests.passed && checks.tests.errors.length) {
      for (const err of checks.tests.errors) {
        html += `<div class="cfw-log cfw-log-err"><small>${esc(err.message)}</small></div>`
      }
    }
  }
  html += "</div>"
  return html
}

export function renderFooter(state) {
  const { stage, request } = state
  let html = ""
  if (stage > 0) html += `<button class="cfw-outline" aria-label="Back" data-cfw-action="back">${icon("undo", 16)}</button>`
  html += '<span class="cfw-sp"></span>'
  if (stage === 0 && state.agentStatus) return state.agentStatus.connected
    ? '<small>Continue in your connected chat</small>'
    : '<button class="cfw-outline" data-cfw-action="connect">Connect agent</button><span class="cfw-sp"></span>' +
      `<button class="cfw-primary" data-cfw-action="describe">Next${icon("arrow", 16)}</button>`
  const disabled = stage === 0 && !request?.trim() || stage === Stage.review && exportBlocked(state.checks)
  const label = stage === Stage.review ? "Export draft" : "Next"
  html += `<button class="cfw-primary" data-cfw-action="advance"${disabled ? " disabled" : ""}>${label}${icon("arrow", 16)}</button>`
  return html
}

export function renderCanvasCaption(state) {
  const { stage, refs, decision, agentStatus } = state
  const titles = [
    "Describe the workflow",
    refs?.length ? `${refs.length} match${refs.length > 1 ? "es" : ""} found` : "Start a new workflow",
    "Preview the selected approach",
    "Your draft is editable",
    "Review the latest draft"
  ]
  const subs = [
    agentStatus?.connected ? "Your agent's response will start the search for existing workflows." : "Select Next to find existing workflows.",
    "Open a workflow to see where it fits.",
    decision ? "Default · " + esc(decision.choices[decision.recommended]) : "Choose how to proceed.",
    "Select a step to change it.",
    "Edit any step to test it again."
  ]
  return `<h2>${titles[stage]}</h2><p>${subs[stage]}</p>`
}

// ── Reference grid ──────────────────────────────────────────
export function renderRefs(refs, expanded = -1, proposed = null) {
  const labels = { catalog: "Pattern", skill: "Global skill", saved: "Saved flow", project: "Project workflow" }
  return refs.map((ref, i) => {
    let steps = [], comparison = ""
    try {
      const flow = referenceFlow(ref)
      steps = [flow.trigger, ...walk(flow.steps)]
      if (proposed) comparison = compareDraft(flow, proposed).notes
    } catch { comparison = "Preview unavailable" }
    const badge = labels[ref.type] || "Workflow"
    return `<button class="cfw-refbox${expanded === i ? " cfw-refbox-sel" : ""}" data-cfw-ref="${i}">
      <div class="cfw-ref-diagram">${steps.slice(0, 3).map(step => icon(step.kind, 22)).join(icon("arrow", 14))}</div>
      <div class="cfw-ref-copy"><span class="cfw-badge">${esc(badge)}</span>
        <strong>${esc(ref.name)}</strong><p>${esc(ref.summary)}</p>
        ${expanded === i ? `<p class="cfw-ref-detail">${esc(steps.map(s => s.name).join(" → ") || ref.summary)}</p><p>${esc(comparison)}</p>` : ""}</div>
      <span class="cfw-ref-action">${expanded === i ? "Close details" : "Inspect workflow"}${icon("arrow", 14)}</span>
    </button>`
  }).join("")
}

// ── Creator graph SVG ───────────────────────────────────────
export function renderCreatorGraph(state) {
  const { stage } = state
  const nodes = creatorGraphNodes()
  const wires = [
    "M206 192H238", "M437 192H461", "M595 190C619 190 606 64 627 64",
    "M595 190H627", "M595 190C619 190 606 320 627 320",
    "M796 64Q813 64 813 82V414Q813 439 790 439H754",
    "M796 192H813", "M796 320H813", "M555 439H493", "M293 439H231"
  ]
  const currentIndex = stage === Stage.describe ? 0 : stage === Stage.search ? 1 : stage === Stage.choose ? 2 : stage === Stage.build ? 6 : 7
  let svg = `<svg class="cfw-wires" viewBox="0 0 820 510"><defs><marker id="cfw-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto"><path d="M0 0L8 4 0 8Z" fill="#9eb2a3"/></marker></defs>`
  for (const d of wires) svg += `<path class="cfw-edge" d="${d}" marker-end="url(#cfw-arrow)"/>`
  svg += "</svg>"
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    const isCurrent = i === currentIndex
    const cls = `cfw-graph-node cfw-${n.color}${isCurrent ? " cfw-graph-current" : ""}${n.type === "Branch" ? " cfw-diamond" : ""}`
    svg += `<div class="${cls}" style="left:${n.x}px;top:${n.y}px" data-cfw-node="${i}">
      <span class="cfw-eyebrow">${icon(n.icon, 14)}${esc(n.type !== "Branch" ? n.type : "")}</span>
      <strong>${esc(n.name)}</strong>
      ${isCurrent ? `<span class="cfw-graph-status"><i class="cfw-dot"></i> ${stage === Stage.describe ? "Waiting for input" : "Active"}</span>` : ""}
    </div>`
  }
  return svg
}

// ── Walkthrough tour ────────────────────────────────────────
export function renderTour(step, nodes) {
  const total = nodes.length
  const node = nodes[step]
  if (!node) return ""
  return `<div class="cfw-tour">
    <button aria-label="Previous step" data-cfw-action="tour-prev" ${step === 0 ? "disabled" : ""}>${icon("undo", 16)}</button>
    <div class="cfw-sp"><small>WALKTHROUGH · ${step + 1} / ${total}</small>
      <div><b>${esc(node.step?.name || "Trigger")}</b></div>
      <p>${esc(node.step?.text || caption(node.step) || "Start of the workflow.")}</p>
    </div>
    <button class="cfw-outline" data-cfw-action="tour-next">${step >= total - 1 ? "Finish" : "Next step"}${icon("arrow", 14)}</button>
  </div>`
}

// The creator has one draft. Epochs are local to a run and never reused after
// navigation. A timer or review from another run cannot advance this one.
export function createWizard(options = {}) {
  const { cards = [], savedFlows = [], onUpdate, onExport, onBuild } = options
  let stage = Stage.describe, request = "", refs = [], expanded = -1, selected = 0
  let draftFlow = null, checks = null, walkStep = 0, decision = null
  let autoNext = true, suspended = false, error = "", proposed = null
  let choiceResult = null, preview = null, projectFlows = options.projectFlows || []
  let disposed = false
  const guard = staleGuard()
  const runId = crypto.randomUUID()
  const agentStatus = { name: "Agent", detail: "Not connected", connected: false }
  const state = () => ({ stage, request, runId, decision, autoNext, agentStatus, refs, checks, walkStep,
    draftFlow, expanded, selected, proposed, preview, error, choiceResult, suspended })
  function notify() { if (!disposed) onUpdate?.(state()) }
  function cancel() {
    decision?.destroy()
    decision = null
  }
  function runChecks() {
    if (!draftFlow) return
    const rev = guard.bump()
    const snapshot = structuredClone(draftFlow)
    checks = checkDraft(snapshot, rev, agentStatus.connected)
    if (proposed && checks.tests.passed) {
      checks.analysis = { pending: true }
      const target = proposed
      Promise.resolve().then(() => {
        if (disposed || guard.isStale(rev)) return
        checks.analysis = compareDraft(snapshot, target)
        notify()
      })
    }
    if (!options.verify || !checks.tests.passed) return
    checks.execution = { pending: true }
    // Run against an isolated copy. The review and rehearsal may finish in either order.
    Promise.resolve().then(() => options.verify(snapshot)).then(
      result => complete(result),
      () => complete({ passed: false, notes: "The dry run could not start" })
    )
    function complete(result) {
      if (disposed || guard.isStale(rev) || !checks) return
      checks.execution = result
      notify()
    }
  }
  function apply(flow) {
    draftFlow = readDraft(JSON.stringify(flow))
    walkStep = Math.min(walkStep, [...walk(draftFlow.steps)].length)
    runChecks()
  }
  function showDecision(question, choices, recommended, kind) {
    if (decision) throw new Error("Finish the current decision first.")
    assertDecision(question, choices, recommended)
    const item = decision = createDecision({ countdown: 5, autoNext: autoNext && !suspended })
    item.kind = kind
    item.question = question
    choiceResult = null
    const answer = item.present(choices, recommended)
    answer.then(index => {
      if (disposed || decision !== item) return
      choiceResult = { question, index, label: choices[index] }
      cancel()
      if (kind === "approach") build(approaches(refs)[index].key)
      else notify()
    })
    notify()
    return answer
  }
  function candidate(key) {
    if (key === "new" && proposed) return structuredClone(proposed)
    const ordered = [refs[selected], ...refs.filter((_,i) => i !== selected)].filter(Boolean)
    return generateDraft(key, request, ordered, cards)
  }
  function build(key) {
    try {
      const next = readDraft(JSON.stringify(candidate(key)))
      onBuild?.(next)
      stage = Stage.build
      walkStep = 0
      error = ""
      apply(next)
    } catch (e) {
      error = e.message
      stage = Stage.search
    }
    notify()
  }
  function go(next) {
    cancel()
    expanded = -1
    error = ""
    if (stage >= Stage.build && next < Stage.build) { guard.bump(); checks = null; draftFlow = null }
    stage = next
    walkStep = 0
    if (stage === Stage.search) {
      selected = 0
      refs = findReferences(request, cards, savedFlows, projectFlows)
    }
    if (stage === Stage.choose) {
      const routes = approaches(refs)
      if (routes.length === 1) return build("new")
      const rec = refs[selected].type === "saved" ? 2 : refs[selected].name.toLowerCase() === request.toLowerCase() ? 0 : 1
      try { preview = candidate(routes[rec].key) }
      catch (e) { preview = null; error = e.message }
      showDecision("How should we build it?", routes.map(r => r.label), rec, "approach")
      return
    }
    notify()
  }
  function resume() {
    if (autoNext && !suspended) decision?.resume()
    else decision?.pause()
  }
  return {
    get state() { return state() },
    get stage() { return stage },
    get draftFlow() { return draftFlow },
    get agentStatus() { return agentStatus },
    get guard() { return guard },
    setAgent(name, detail, connected) {
      if (agentStatus.name === name && agentStatus.detail === detail && agentStatus.connected === connected) return
      // A submitted review survives a disconnect. An outstanding one follows the connection.
      if (checks?.review.pending || checks?.review.unavailable) checks.review = awaitingReview(connected)
      Object.assign(agentStatus, { name, detail, connected })
      notify()
    },
    setRequest(text) { request = text.trim(); notify() },
    start(text, flow, sources = []) {
      if (typeof text !== "string" || !text.trim() || text.length > 2000) throw new Error("Describe the workflow in 1 to 2,000 characters.")
      if (decision?.kind === "agent") throw new Error("Finish the current decision first.")
      const normalized = flow ? readDraft(JSON.stringify(flow)) : describe(text, cards)
      proposed = normalized
      projectFlows = sources
      request = text.trim()
      choiceResult = null
      go(Stage.search)
    },
    advance() {
      if (decision) return decision.choose(decision.recommended)
      if (stage === Stage.describe && !request) return
      if (stage === Stage.review) return exportBlocked(checks) ? undefined : onExport?.(draftFlow)
      go(stage + 1)
    },
    back() { if (stage > 0) go(stage === Stage.build && !refs.length ? Stage.search : stage - 1) },
    goTo(index) { if (index >= 0 && index < stage) go(index === Stage.choose && !refs.length ? Stage.search : index) },
    setDraft(flow) { apply(flow); notify() },
    restore(flow, text, target) {
      request = text
      proposed = target ? readDraft(JSON.stringify(target)) : describe(text, cards)
      stage = Stage.build
      apply(flow)
      notify()
    },
    presentChoice(items, rec = 0, question = "Choose an option") {
      return showDecision(question, items, rec, "agent")
    },
    choose(index) { if (decision?.choices[index]) decision.choose(index) },
    suspend(value) { suspended = value; resume() },
    toggleAuto() { autoNext = !autoNext; resume(); notify() },
    setExpanded(i) { selected = i; expanded = expanded === i ? -1 : i; notify() },
    tourNext() {
      if (!draftFlow) return
      if (walkStep < [...walk(draftFlow.steps)].length) { walkStep++; notify() }
      else go(Stage.review)
    },
    tourPrev() { if (walkStep > 0) { walkStep--; notify() } },
    recheck() { runChecks(); notify() },
    setAgentReview(result) {
      if (!checks || result.runId !== runId || result.revision !== checks.revision || guard.isStale(result.revision)) throw new Error("Review the latest revision.")
      if (typeof result.passed !== "boolean" || typeof result.notes !== "string" || !result.notes.trim() || result.notes.length > 500) throw new Error("Add a review with a brief reason.")
      checks.review = { passed: result.passed, notes: result.notes, pending: false }
      notify()
    },
    destroy() { disposed = true; guard.bump(); cancel() }
  }
}

export function assertDecision(question, choices, recommended) {
  if (!Array.isArray(choices) || choices.length < 2 || choices.length > 5 ||
      choices.some(c => typeof c !== "string" || !c.trim() || c.length > 120) ||
      new Set(choices.map(c => c.trim().toLowerCase())).size !== choices.length ||
      !Number.isInteger(recommended) || !choices[recommended] ||
      typeof question !== "string" || !question.trim() || question.length > 220) {
    throw new Error("Supply a question, two to five distinct options and a valid default.")
  }
}
