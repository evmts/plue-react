import { assertDecision, createDecision, createWizard, Stage, renderSidebar, renderFooter, renderCanvasCaption, renderCreatorGraph, renderRefs, renderTour } from "./create-flow.mjs"
import { readDraft, walk } from "./flow.mjs"
import { draw } from "./canvas.mjs"
import { icon, esc } from "./icons.mjs"
import { play } from "./run.mjs"

const actionLimit = "This run expands to more than 512 actions. Reduce the repeat limits or run a smaller section."

// The engine can return the step failure as a string. Only a checkpoint we
// reached ourselves can count as a partial run. Never echo arbitrary errors.
export function dryRunFailure(error, waiting, failed) {
  const message = typeof error === "string" ? error : error?.message
  if (waiting && !failed && message === "Manual checkpoint") {
    return { partial: true, notes: "Needs manual input at “" + waiting.name + "”" }
  }
  return { passed: false, notes: message === actionLimit ? actionLimit :
    failed ? "Failed at “" + failed.name + "”" : "The dry run could not finish" }
}

// Only exercise an isolated dry path. Never approve a request or bind live tools.
export async function rehearse(flow, signal) {
  const { execute } = await import("./smithers-runtime.mjs")
  signal.throwIfAborted()
  const stop = new Error("Manual checkpoint")
  const inputs = Object.fromEntries((flow.trigger.inputs || []).map(({ key }) => [key, "Example input"]))
  const checkpoints = new Set()
  let failed
  try {
    await play(flow, "Example input", {
      mode: "dry", signal, execute, inputs,
      emit({ step, status }) { if (status === "failed" && !checkpoints.has(step)) failed ??= step },
      ask({ step, choices }) {
        if (step.kind !== "approve" && step.kind !== "tool" && choices?.length) return 0
        checkpoints.add(step)
        throw stop
      }
    })
    return { passed: true, notes: "Sample path passed" }
  } catch (e) {
    signal.throwIfAborted()
    return dryRunFailure(e, checkpoints.values().next().value, failed)
  }
}

const resumeKey = "smithers.flows.creator.v1"

export function mountCreateFlow(studio, options) {
  const root = document.createElement("div")
  root.id = "create-flow"
  root.className = "cfw-root"
  root.hidden = true
  studio.after(root)
  let typed = ""
  let offered, wizard, timer, observer, rehearsal, editing, initial, lastStage, lastNode, deadline, remaining
  const nodes = flow => [flow.trigger, ...walk(flow.steps)]
  const action = (name, label) => '<button type="button" class="cfw-outline" data-cfw-action="' + name + '">' + label + '</button>'
  const read = () => wizard?.state
  const isActive = () => Boolean(wizard)
  const hasDraft = () => wizard?.stage >= Stage.build
  function pause() {
    const waiting = document.hidden || !!editing || !!document.querySelector("dialog[open]") || options.paused() ||
      !read()?.agentStatus.connected || read()?.expanded >= 0
    wizard?.suspend(waiting)
    return waiting
  }
  function tick() {
    const state = read()
    if (!state) return
    const { stage, decision, autoNext } = state
    const now = performance.now()
    const dt = now - deadline
    deadline = now
    const stopped = pause() || !autoNext || !!state.error
    if (decision) {
      const counter = root.querySelector(".cfw-countdown")
      if (counter) counter.textContent = stopped ? "Ⅱ" : decision.remaining
    } else if (!stopped && (stage === Stage.search || stage === Stage.build)) {
      remaining -= Math.min(dt, 500)
      if (remaining <= 0) {
        if (stage === Stage.search) wizard.advance()
        else wizard.tourNext()
        return
      }
    }
    const status = root.querySelector(".cfw-time")
    if (status) status.textContent = stopped ? "Paused" : "Next in " + (decision?.remaining ?? Math.ceil(remaining / 1000)) + "s"
  }
  function render(state) {
    if (!wizard) return
    const { stage, decision, draftFlow, checks, agentStatus, walkStep, refs, expanded, error } = state
    if (stage !== lastStage || walkStep !== lastNode || !Number.isFinite(remaining)) {
      remaining = stage === Stage.search ? 12000 : 4200
      lastStage = stage
      lastNode = walkStep
    }
    if (error) remaining = Infinity
    const focused = root.contains(document.activeElement) ? document.activeElement : null
    const key = focused?.getAttributeNames().find(name => name.startsWith("data-cfw-"))
    const selector = key && '[' + key + '="' + CSS.escape(focused.getAttribute(key)) + '"]'
    const index = selector && Array.from(root.querySelectorAll(selector)).indexOf(focused)
    const scroll = root.querySelector(".cfw-run")?.scrollTop || 0
    const active = stage >= Stage.build
    const display = active ? draftFlow : state.preview
    const bar = '<div class="cfw-canvas-bar">' + icon("flow", 18) + '<h2>' +
      esc((stage >= Stage.choose && display?.name) || "Create a workflow") + '</h2>' +
      '<span class="cfw-badge">' + ["Waiting for input","References","Preview","Draft","Review"][stage] + '</span><span class="cfw-sp"></span>' +
      (active ? action("undo", "Undo") + action("editor", "Open editor") : "") + '</div>'
    let scene = "", tour = "", width = 820, height = 510
    if (stage === Stage.describe) scene = renderCreatorGraph(state)
    else if (stage === Stage.search) {
      scene = '<div class="cfw-ref-grid">' + (refs.length ? renderRefs(refs, expanded, state.proposed) :
        '<p>No close matches. Start with a new workflow.</p>') + '</div>'
    } else if (display) {
      const steps = nodes(display)
      const layout = draw(display, steps[walkStep], true, true)
      width = layout.w
      height = layout.h
      scene = layout.html
      if (stage === Stage.build) tour = renderTour(walkStep, steps.map(step => ({ step })))
    }
    const prev = root.querySelector(".cfw-board")
    const top = root.scrollTop
    // On a phone the page scrolls instead of the creator.
    const pageTop = document.scrollingElement.scrollTop
    const left = prev?.scrollLeft
    const refsTop = prev?.querySelector(".cfw-ref-grid")?.scrollTop
    const timed = decision || stage === Stage.search || stage === Stage.build
    const clock = timed && agentStatus.connected && !error ? '<small class="cfw-time"></small>' : ""
    // Entering Choose clears an expanded reference. Resume its timer before
    // rendering so the label and the countdown reflect the same state.
    pause()
    const sidebar = '<aside class="cfw-sidebar">' + renderSidebar(state) + '<footer class="cfw-footer">' +
      clock + renderFooter(state) + '</footer></aside>'
    const body = stage === Stage.search ? scene :
      '<div class="cfw-graph-scene" style="width:' + width + 'px;height:' + height + 'px">' + scene + '</div>'
    const next = '<section class="cfw-canvas">' + bar + '<div class="cfw-board"><div class="cfw-canvas-caption">' +
      renderCanvasCaption(state) + '</div>' + body + tour + '</div></section>'
    const unchanged = prev && root.dataset.stage === String(stage)
    root.dataset.stage = stage
    root.classList.toggle("cfw-waiting", stage === Stage.describe || !agentStatus.connected)
    root.classList.toggle("cfw-active", stage > 0 && agentStatus.connected)
    const describing = document.activeElement?.matches?.("#create-flow .cfw-request")
    // Keep an open native edit dialog (including selection and unsaved input)
    // mounted while a check or an agent update redraws the rest of the creator.
    root.querySelector(".cfw-sidebar")?.remove()
    root.querySelector(".cfw-canvas")?.remove()
    root.insertAdjacentHTML("afterbegin", sidebar + next)
    const request = root.querySelector(".cfw-request")
    if (request) {
      request.value = typed
      if (describing) request.focus({ preventScroll: true })
    }
    const undo = root.querySelector('[data-cfw-action="undo"]')
    if (undo) undo.disabled = !options.canUndo()
    if (agentStatus.connected) {
      root.querySelector(".cfw-agent").insertAdjacentHTML("beforeend", action("takeover", options.paused() ? "Resume agent" : "Pause agent"))
    }
    const run = root.querySelector(".cfw-run")
    if (unchanged) {
      run.scrollTop = scroll
      for (const el of root.querySelectorAll(".cfw-board,.cfw-body")) el.style.animation = "none"
    } else {
      run.scrollTop = Math.max(0, (root.querySelector(".cfw-here")?.offsetTop || 0) - 14)
    }
    if (stage === Stage.choose) root.querySelectorAll(".node").forEach(node => { node.disabled = true })
    if (!active) {
      try { sessionStorage.removeItem(resumeKey) } catch {}
    } else if (checks) {
      try { sessionStorage.setItem(resumeKey, JSON.stringify({ request: state.request, draft: draftFlow, target: state.proposed })) } catch {}
    }
    fit()
    if (unchanged) {
      root.scrollTop = top
      document.scrollingElement.scrollTop = pageTop
      root.querySelector(".cfw-board").scrollLeft = left
      if (refsTop) root.querySelector(".cfw-ref-grid").scrollTop = refsTop
    }
    if (focused && !editing && !(describing && request)) {
      const previous = unchanged && selector && root.querySelectorAll(selector)[index]
      const target = previous && !previous.disabled ? previous : root.querySelector(".cfw-here .cfw-step")
      target?.focus({ preventScroll: true })
      if (unchanged && target !== previous) target?.scrollIntoView({ block: "nearest", inline: "nearest" })
    }
    // Pointer activation on WebKit need not focus the button. Reveal the new
    // stage even when there is no keyboard focus to restore.
    if (prev && !unchanged && !document.querySelector("dialog[open]")) {
      const section = root.querySelector(".cfw-here")
      const box = section.getBoundingClientRect()
      if (box.top < 0 || box.bottom > innerHeight) section.scrollIntoView({ block: "start" })
    }
    options.getMcpBridge()?.notifyState()
  }
  function fit() {
    const scene = root.querySelector(".cfw-graph-scene")
    if (!scene) return
    const board = scene.parentElement
    const top = board.querySelector(".cfw-canvas-caption").offsetHeight + 42
    const bottom = (board.querySelector(".cfw-tour")?.offsetHeight || 0) + 26
    const h = Math.max(200, board.clientHeight - top - bottom)
    const scale = Math.min(1.16, (board.clientWidth - 32) / scene.offsetWidth, h / scene.offsetHeight)
    scene.style.top = (top + h / 2) + "px"
    scene.style.transform = "translate(-50%, -50%) scale(" + scale + ")"
  }
  function edit(index) {
    const state = read()
    if (state.stage < Stage.build || editing) return
    const step = nodes(state.draftFlow)[index]
    editing = { index, revision: state.checks.revision }
    pause()
    const dialog = document.createElement("dialog")
    dialog.className = "cfw-edit"
    dialog.setAttribute("aria-label", "Edit step")
    const form = document.createElement("form")
    form.innerHTML = '<label>Step name<input name="title" required maxlength="80" value="' + esc(step.name) + '"></label>' +
      '<label>Instructions<textarea name="instructions" rows="4">' + esc(step.text || "") + '</textarea></label>' +
      '<div>' + action("cancel", "Cancel") + '<button type="submit" class="cfw-primary">Save changes</button></div><p role="alert"></p>'
    const finish = () => {
      editing = null
      dialog.close()
      dialog.remove()
      root.querySelector('[data-cfw-node-id="' + index + '"]')?.focus()
    }
    dialog.oncancel = e => {
      e.preventDefault()
      finish()
      render(read())
    }
    form.querySelector('[data-cfw-action="cancel"]').onclick = dialog.oncancel
    dialog.append(form)
    root.append(dialog)
    dialog.showModal()
    form.onsubmit = e => {
      e.preventDefault()
      if (!editing) return
      try {
        if (editing.revision !== read().checks.revision) throw new Error("Draft changed. Reopen this step.")
        const flow = structuredClone(read().draftFlow)
        const target = nodes(flow)[index]
        const name = form.elements.title.value.trim()
        if (!name) throw new Error("Enter a step name.")
        target.name = name
        target.text = form.elements.instructions.value
        const valid = readDraft(JSON.stringify(flow))
        finish()
        if (JSON.stringify(valid) === JSON.stringify(read().draftFlow)) render(read())
        else options.edit(valid)
      } catch (e) { form.querySelector("p").textContent = e.message }
    }
  }
  root.addEventListener("input", e => {
    if (!e.target.matches(".cfw-request")) return
    typed = e.target.value
    root.querySelector(".cfw-request-error").textContent = ""
  })
  function describeWithoutAgent() {
    try { wizard.start(typed) } catch (error) {
      root.querySelector(".cfw-request-error").textContent = error.message
      root.querySelector(".cfw-request").focus()
    }
  }
  root.addEventListener("click", e => {
    e.stopPropagation()
    if (!wizard) return
    const btn = e.target.closest("button")
    if (!btn) return
    const { cfwAction:a, cfwChoose, cfwRef, cfwGo, cfwNodeId: node } = btn.dataset
    if (a === "close") return close()
    if (editing) return
    if (node !== undefined) return edit(Number(node))
    if (cfwChoose !== undefined) return wizard.choose(Number(cfwChoose))
    if (cfwRef !== undefined) { remaining = 12000; return wizard.setExpanded(Number(cfwRef)) }
    if (cfwGo !== undefined) return wizard.goTo(Number(cfwGo))
    switch (a) {
      case "toggle-auto": wizard.toggleAuto(); break
      case "describe": describeWithoutAgent(); break
      case "advance": wizard.advance(); break
      case "back": wizard.back(); break
      case "tour-next": wizard.tourNext(); break
      case "tour-prev": wizard.tourPrev(); break
      case "connect": options.connect(); break
      case "recheck": wizard.recheck(); break
      case "undo": options.undo(); break
      case "takeover": options.takeOver(); render(read()); break
      case "editor": close(); break
    }
  })
  function syncAgent() {
    if (!wizard) return
    const s = options.getMcpBridge().getState()
    const label = options.clientName()
    wizard.setAgent(s.agentConnected ? label : "Connect agent", s.agentConnected ? "MCP" :
      s.status === "connected" ? "Waiting for connection" : s.status === "connecting" ? "Connecting…" : "Optional", s.agentConnected)
    pause()
  }
  function open() {
    if (wizard) return
    if (offered && !offered.resolved) throw new Error("Finish the current decision first.")
    offered = null
    typed = ""
    initial = JSON.stringify(options.getFlow())
    lastStage = lastNode = null
    root.hidden = false
    studio.hidden = true
    wizard = createWizard({
      cards: options.cards, savedFlows: options.getSavedFlows(),
      onUpdate: render,
      onBuild(flow) {
        if (initial !== JSON.stringify(options.getFlow())) throw new Error("Your canvas changed. Reopen Create a workflow.")
        options.load(flow)
        initial = JSON.stringify(flow)
      },
      verify(flow) {
        rehearsal?.abort()
        rehearsal = new AbortController()
        return rehearse(flow, rehearsal.signal)
      },
      onExport() { close(); options.openExport() }
    })
    syncAgent()
    render(read())
    deadline = performance.now()
    timer = setInterval(tick, 150)
    observer = new ResizeObserver(fit)
    observer.observe(root)
    document.addEventListener("visibilitychange",pause)
    const start = root.querySelector(".cfw-request") ?? root.querySelector(".cfw-close")
    start?.focus()
    start?.scrollIntoView({ block: "nearest" })
  }
  function close() {
    if (!wizard) return
    wizard.destroy()
    wizard = null
    rehearsal?.abort()
    editing = null
    clearInterval(timer)
    observer.disconnect()
    document.removeEventListener("visibilitychange",pause)
    root.hidden = true
    root.replaceChildren()
    options.getMcpBridge()?.notifyState()
    studio.hidden = false
    try { sessionStorage.removeItem(resumeKey) } catch {}
    studio.querySelector("#new-flow")?.focus({ preventScroll: true })
  }
  function restore() {
    try {
      const saved = JSON.parse(sessionStorage.getItem(resumeKey))
      if (saved && typeof saved.request === "string" && JSON.stringify(saved.draft) === JSON.stringify(options.getFlow())) {
        open()
        wizard.restore(options.getFlow(), saved.request, saved.target)
      }
    } catch { close() }
  }
  function syncDraft() {
    if (!hasDraft()) return
    const latest = JSON.stringify(options.getFlow())
    if (latest === JSON.stringify(wizard.draftFlow)) return
    initial = latest
    wizard.setDraft(options.getFlow())
    remaining = 5500
  }
  function offer({ question, options: choices, recommended }) {
    assertDecision(question, choices, recommended)
    if (wizard) {
      wizard.presentChoice(choices, recommended, question)
      return
    }
    if (offered && !offered.resolved) throw new Error("Finish the current decision first.")
    const box = document.createElement("section")
    const d = createDecision()
    const answer = d.present(choices, recommended)
    offered = d
    d.question = question
    let manual = false
    box.className = "cfw-floating"
    box.setAttribute("aria-label", "Agent decision")
    box.innerHTML = '<b>' + esc(question) + '</b>' + choices.map((choice, i) =>
      '<button data-answer="' + i + '">' + esc(choice) + (i === recommended ? " · Default" : "") + '</button>').join("") +
      '<button class="clock"></button>'
    const clock = box.querySelector(".clock")
    const tick = () => {
      if (manual || document.hidden || options.paused() || document.querySelector("dialog[open]") || !options.getMcpBridge().getState().agentConnected) d.pause()
      else d.resume()
      clock.textContent = manual ? "Resume countdown" : d.paused ? "Paused" : "Pause · " + d.remaining + "s"
    }
    box.onclick = e => {
      if (e.target === clock) { manual = !manual; tick() }
      else if (e.target.dataset.answer !== undefined) d.choose(Number(e.target.dataset.answer))
    }
    document.body.append(box)
    tick()
    const pulse = setInterval(tick, 150)
    answer.then(index => {
      d.answer = { index, label: choices[index] }
      clearInterval(pulse)
      box.remove()
      options.getMcpBridge().notifyState()
    })
  }

  function summary() {
    const state = read()
    const decision = state ? state.decision : offered
    return {
      creator: state ? { stage: Object.keys(Stage)[state.stage], request: state.request, autoNext: state.autoNext,
        runId: state.runId, revision: state.checks?.revision, tests: state.checks?.tests.passed, analysis: state.checks?.analysis, review: state.checks?.review,
        rehearsal: state.checks?.execution, error: state.error || undefined } : null,
      decision: decision && !decision.resolved ? { question: decision.question, options: decision.choices,
        recommended: decision.recommended, remaining: decision.remaining, paused: decision.paused } :
        (state?.choiceResult ?? offered?.answer ?? null)
    }
  }

  return { offer, summary, hasDraft, open, close, isActive, syncAgent, syncDraft, restore, isEditing: () => !!editing, getWizard: () => wizard }
}
