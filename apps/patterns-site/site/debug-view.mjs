// Follows a live run on the canvas, or scrubs a recorded one. A recorded run
// is read-only: moving through it never calls a step.
import { walk } from "./flow.mjs"
import { recordsFor } from "./history-store.mjs"
import { esc, icon } from "./icons.mjs"
import { liveDefinition } from "./live.mjs"
import { count, duration, row, swap } from "./modes.mjs"
import { stepIds } from "./run-records.mjs"
import { passesOf, rerunPlan, revisionOf, stateAt, totals, traceOf } from "./run-trace.mjs"

const words = { running: "Running", writing: "Writing", waiting: "Waiting", decision: "Decided", done: "Done", failed: "Failed", stopped: "Stopped", paused: "Paused" }
const cap = text => text ? text[0].toUpperCase() + text.slice(1) : ""
const usageText = (usage, name) => {
  const value = totals(usage)?.[name]
  return value === undefined ? "Not reported" : name === "cost" ? "$" + value.toFixed(value < .01 ? 5 : 3) : value.toLocaleString("en-US")
}

export function mountDebug({ ctx, debug, timeline, panel, showPanel, closePanel, setMode }) {
  let runId = null, position = 0, focus = null, timer = null, store = null, active = false, frame = 0, loads = 0, seen = null, fitted = 0
  timeline.setAttribute("role", "group")
  timeline.setAttribute("aria-label", "Run timeline")
  timeline.innerHTML = `<div class="timeline-row">
      <button class="btn" data-play></button><button class="btn" data-step>${icon("arrow", 15)}Step</button>
      <span class="timeline-place"></span>
      <label class="timeline-pick">Iteration<select data-pass></select></label>
      <select data-run aria-label="Run"></select>
      <button class="btn primary" data-start>${icon("play", 15)}Run</button></div>
    <input type="range" min="0" value="0" aria-label="Scrub events">
    <div class="timeline-row"><strong role="status"></strong><small></small></div>`
  const find = selector => timeline.querySelector(selector)
  const range = find("input")

  const family = () => ctx.context().family
  const plain = () => {
    const flow = ctx.plain(), nodes = [flow.trigger, ...walk(flow.steps)]
    return { flow, nodes, ids: stepIds(flow) }
  }
  const trace = () => {
    const own = debug.find(runId)
    if (own) return own
    const saved = store?.runs.find(run => run.raw.runId === runId)
    return saved ? traceOf(saved.raw) : null
  }
  const nameOf = (run, index) => run.nodes?.[index]?.name ?? store?.names.get(run.ids[index]?.id)?.name ?? cap(run.ids[index]?.kind)
  const live = run => run?.status === "running"

  function schedule() {
    if (!active || frame) return
    frame = requestAnimationFrame(() => { frame = 0; render() })
  }
  async function load() {
    const turn = ++loads, { flow } = plain()
    const next = await recordsFor(flow, family()).catch(() => null)
    if (turn !== loads) return
    store = next
    if (!trace()) choose(debug.traces.find(item => item.family === family())?.runId ?? store?.runs[0]?.raw.runId ?? null, false)
    schedule()
  }
  function choose(id, show = true) {
    pause()
    runId = id
    position = trace()?.events.length ?? 0
    if (show) schedule()
  }

  debug.on(() => {
    const now = debug.current
    if (now && now.family === family() && now.runId !== seen) {
      seen = now.runId
      choose(now.runId)
      focus = null
    }
    const run = trace()
    if (live(run) || run === debug.traces[0]) position = run.events.length
    if (seen && !now) { seen = null; if (active) void load() }
    schedule()
  })

  const playback = document.querySelector("#playback")
  // Closing the sheet moves the timeline before the deferred close event.
  // Fit the restored canvas before the first frame can hide the last step.
  new MutationObserver(() => {
    if (active && !playback.open && matchMedia("(max-width: 760px)").matches) {
      canvasHeight()
      ctx.fit()
    }
  }).observe(playback, { attributeFilter: ["open"] })
  playback.addEventListener("close", () => {
    if (!active) return
    render()
    find("[data-start]").focus({ preventScroll: true })
  })

  // ---- Canvas

  // A subflow call draws one block for several steps, so a block shows the
  // busiest of them.
  function blocks() {
    const { nodes, ids } = plain()
    return ctx.view().nodes.map(({ step }) => ids.filter(item => (ctx.original(nodes[item.index]) ?? nodes[item.index]) === step))
  }
  const rank = ["failed", "paused", "waiting", "running", "writing", "decision", "stopped", "done"]
  let observer
  function mark() {
    const world = ctx.world, run = trace(), states = run && stateAt(run, position)
    const current = run?.events[position - 1]
    const at = new Map(run?.ids.map((item, i) => [item.id, i]))
    const complete = run && !live(run) && run.events.length
    world.querySelector("#debug-layer")?.remove()
    const layer = document.createElement("div")
    layer.id = "debug-layer"
    const steerable = !liveDefinition(plain().flow)
    for (const [index, items] of blocks().entries()) {
      const node = world.querySelector(`[data-node="${index}"]`)
      if (!node || !items.length) continue
      const own = items.map(item => at.get(item.id)).filter(i => i !== undefined)
      const status = rank.find(name => own.some(i => states[i].status === name))
      status ? node.dataset.status = status : delete node.dataset.status
      const skipped = complete && !own.some(i => run.events.some(event => event.index === i))
      node.toggleAttribute("data-inactive", !!skipped)
      node.toggleAttribute("data-current", !!current && own.includes(current.index))
      node.toggleAttribute("data-focus", focus !== null && items.some(item => item.id === focus))
      if (!index || !steerable) continue
      const { x, y, width, step } = ctx.view().nodes[index], id = items[0].id
      const set = debug.breakpoints.has(family() + "/" + id), pinned = debug.pins.has(family() + "/" + id)
      layer.insertAdjacentHTML("beforeend", `<button class="breakpoint" data-breakpoint="${id}" data-key="break-${id}" aria-pressed="${set}"
        style="left:${x - width / 2}px;top:${y + 41}px" aria-label="Pause before ${esc(step.name)}" title="Pause before this step"></button>
        ${pinned ? `<span class="pinned" style="left:${x + width / 2 - 12}px;top:${y}px">Pinned</span>` : ""}`)
    }
    const key = document.activeElement?.dataset?.key
    world.append(layer)
    if (key?.startsWith("break-") && document.activeElement === document.body) layer.querySelector(`[data-key="${key}"]`)?.focus({ preventScroll: true })
    observer?.takeRecords()
  }
  function unmark() {
    ctx.world.querySelector("#debug-layer")?.remove()
    for (const node of ctx.world.querySelectorAll(".node")) {
      for (const name of ["data-status", "data-inactive", "data-current", "data-focus"]) node.removeAttribute(name)
    }
  }
  // Capture, so the builder neither selects nor drags a block while debugging.
  ctx.canvas.addEventListener("pointerdown", event => {
    if (active && event.target.closest("[data-node],[data-control],[data-breakpoint]")) event.stopPropagation()
  }, true)
  ctx.canvas.addEventListener("contextmenu", event => { if (active) event.stopPropagation() }, true)
  ctx.canvas.addEventListener("click", event => {
    if (!active) return
    const point = event.target.closest("[data-breakpoint]"), node = event.target.closest("[data-node],[data-control]")
    if (!point && !node) return
    event.stopPropagation()
    if (point) return void debug.toggle(family(), point.dataset.breakpoint)
    const [item] = blocks()[node.dataset.node ?? node.dataset.control] ?? []
    if (item) inspect(item.id)
  }, true)

  function inspect(id, jump = true) {
    focus = id
    const run = trace(), index = run?.ids.findIndex(item => item.id === id)
    if (jump && run && !live(run) && index >= 0) {
      const last = run.events.findLastIndex(event => event.index === index)
      if (last >= 0) { pause(); position = last + 1 }
    }
    render()
    showPanel()
  }

  // ---- Timeline

  function pause() {
    clearInterval(timer)
    timer = null
  }
  function seek(next) {
    const run = trace()
    position = Math.max(0, Math.min(run?.events.length ?? 0, next))
    if (run?.events[position - 1]) focus = run.ids[run.events[position - 1].index].id
    schedule()
  }
  function replay() {
    const run = trace()
    if (timer) { pause(); return schedule() }
    if (position >= run.events.length) position = 0
    timer = setInterval(() => {
      seek(position + 1)
      if (position >= run.events.length) pause()
    }, 650)
    seek(position + 1)
  }
  find("[data-play]").onclick = () => {
    const run = trace()
    if (live(run)) run.paused ? debug.resume() : debug.pause()
    else replay()
  }
  find("[data-step]").onclick = () => {
    if (live(trace())) return debug.step()
    pause()
    seek(position + 1)
  }
  range.oninput = () => { pause(); seek(Number(range.value)) }
  find("[data-pass]").onchange = event => { pause(); seek(Number(event.target.value)) }
  find("[data-run]").onchange = event => { focus = null; choose(event.target.value) }
  find("[data-start]").onclick = () => ctx.run()

  function renderTimeline(run) {
    const running = live(run), events = run?.events ?? [], event = events[position - 1]
    const play = find("[data-play]"), holding = running && run.held.length > 0
    const label = running ? run.paused ? "Resume" : "Pause" : timer ? "Pause" : "Replay"
    swap(play, (label === "Pause" ? "" : icon("play", 15)) + label)
    play.disabled = running ? !run.controlled : !events.length
    find("[data-step]").disabled = running ? !holding : position >= events.length
    find(".timeline-place").textContent = events.length ? position + " / " + events.length : ""
    range.max = events.length
    range.value = position
    range.disabled = running || !events.length
    range.setAttribute("aria-valuetext", event ? nameOf(run, event.index) + ", " + words[event.status] : "Start")
    const index = event?.index, passes = run && index !== undefined ? passesOf(run, index) : []
    const pick = find("[data-pass]"), current = passes.findIndex(end => position <= end)
    pick.parentElement.hidden = running || passes.length < 2
    swap(pick, passes.map((end, i) => `<option value="${end}">${i + 1} of ${passes.length}</option>`).join(""))
    if (passes.length) pick.value = String(passes[current < 0 ? passes.length - 1 : current])
    const runs = [...debug.traces.filter(item => item.family === family() && item.status !== "running" || item === run),
      ...(store?.runs ?? []).map(item => traceOf(item.raw)).filter(item => !debug.find(item.runId))]
    const select = find("[data-run]")
    select.hidden = !runs.length
    select.disabled = !!running
    swap(select, runs.map(item => `<option value="${esc(item.runId)}">#${esc(item.runId.slice(0, 8))} · ${esc(cap(item.status))}</option>`).join(""))
    if (run) select.value = run.runId
    find("[data-start]").disabled = !!running || !!document.querySelector("#playback[open]")
    find("strong").textContent = holding ? "Paused before " + run.held.map(item => nameOf(run, item.index)).join(", ")
      : event ? nameOf(run, event.index) : run && !events.length ? "No timeline saved" : run ? "Start" : "No runs yet"
    find("small").textContent = !run ? "" : (running ? "Live" : "Recorded") + (event && !holding ? " · " + words[event.status] + " · " + duration(event.ms) : "")
  }

  // ---- Panel

  function renderPanel(run) {
    const { flow, nodes, ids } = plain(), states = run && stateAt(run, position)
    const here = ids.find(item => item.id === focus), index = run ? run.ids.findIndex(item => item.id === focus) : -1
    const steerable = !liveDefinition(flow) && here && here.index > 0
    const other = run?.revision && run.revision !== revisionOf(flow)
    let step = ""
    if (here || index >= 0) {
      const state = states?.[index], used = run?.usage.filter(item => item.index === index) ?? []
      const events = run?.events.slice(0, position).filter(item => item.index === index) ?? []
      const last = events.findLast(item => ["done", "failed", "writing"].includes(item.status)), routed = events.findLast(item => item.status === "decision")
      const call = run?.calls.findLast(item => item.index === index)
      const key = family() + "/" + focus, pinned = debug.pins.has(key), broken = debug.breakpoints.has(key)
      const reason = run && !live(run) && index > 0 && run.events.length && !run.events.some(item => item.index === index)
      step = `<section><h3>${esc(here ? nodes[here.index].name : nameOf(run, index))}</h3>
        ${run ? row("State", reason ? "Not taken" : state?.status ? words[state.status] : "Not started") : ""}
        ${state?.passes > 1 ? row("Passes", state.passes) : ""}
        ${state?.ms !== undefined ? row("Duration", duration(state.ms)) : ""}
        ${used.length || (last && ["agent", "eval", "output"].includes(run.ids[index].kind) && !last.provenance) ? row("Tokens", usageText(used, "tokens")) + row("Cost", usageText(used, "cost")) : ""}
        ${last?.provenance ? row("Reused from", "#" + (last.provenance.runId ?? last.provenance.key).slice(0, 8)) : ""}
        ${run?.unusedPins?.has(index) ? row("Pin", "Not used · input or step changed") : ""}
        ${routed ? row("Path", routed.text) : ""}
        ${call?.given ? `<details><summary>Input</summary><pre tabindex="0">${esc(call.given)}</pre></details>` : ""}
        ${last?.text ? `<pre tabindex="0" aria-label="Output">${esc(last.text)}</pre>` : last && run.saved ? '<p class="muted">Output not kept</p>' : ""}
        <div class="panel-actions">
          ${steerable ? `<button class="btn" data-key="break" data-do="break" aria-pressed="${broken}">${broken ? "Remove breakpoint" : "Set breakpoint"}</button>` : ""}
          ${pinned ? '<button class="btn" data-key="pin" data-do="unpin">Unpin output</button>'
            : steerable && !live(run) && call?.value !== undefined && call.phase !== "test" ? '<button class="btn" data-key="pin" data-do="pin">Pin output</button>' : ""}
          ${steerable && canRerun(run, index) ? '<button class="btn" data-key="rerun" data-do="rerun">Rerun from here</button>' : ""}
        </div></section>`
    }
    swap(panel, `<div class="heading"><h2>${run ? "Run #" + esc(run.runId.slice(0, 8)) : "Debug"}</h2>
        <button class="narrow-close" data-close-panel aria-label="Close details" title="Close details">${icon("close")}</button></div>
      ${run ? `<section>${row("Status", cap(run.status))}${row("Duration", duration(run.endedAt === undefined ? undefined : run.endedAt - run.startedAt))}
        ${row("Tokens", usageText(run.usage, "tokens"))}${row("Cost", usageText(run.usage, "cost"))}
        ${run.from ? row("Rerun of", "#" + run.from.runId.slice(0, 8)) : ""}
        ${other ? '<p class="muted">This run used another version.</p>' : ""}
        ${run.flow && !live(run) ? '<div class="panel-actions"><button class="btn" data-key="fork" data-do="fork">Fork variant</button></div>' : ""}</section>` : ""}
      ${step}
      ${run?.events.length ? `<section><h3>Events</h3><ol class="events">${run.events.map((event, i) => `<li><button data-key="event-${i + 1}" data-event="${i + 1}"
        ${i + 1 === position ? 'aria-current="step"' : ""} ${i >= position ? "data-later" : ""}><span>${esc(nameOf(run, event.index))}</span>
        <small>${esc(event.provenance ? "Reused" : words[event.status])} · ${duration(event.ms)}</small></button></li>`).join("")}</ol></section>` : ""}`)
  }
  function canRerun(run, index) {
    return !!run?.calls.length && !live(run) && index > 0 && run.events.some(event => event.index === index)
  }
  panel.addEventListener("click", event => {
    if (!active) return
    const jump = event.target.closest("[data-event]")
    if (jump && !live(trace())) { pause(); return seek(Number(jump.dataset.event)) }
    const task = event.target.closest("[data-do]")?.dataset.do
    const run = trace(), index = run?.ids.findIndex(item => item.id === focus)
    if (task === "break") debug.toggle(family(), focus)
    if (task === "pin") debug.pin(run, index)
    if (task === "unpin") debug.unpin(family(), focus)
    if (task === "rerun") rerun(run, index)
    if (task === "fork") ctx.fork(run.flow, run.revision)
  })

  // Opens the run panel with the earlier input and says what would happen. The
  // person starts it there.
  function rerun(run, index) {
    const plan = rerunPlan(run, index), names = items => items.map(i => run.nodes[i].name).join(", ")
    closePanel()
    ctx.run({ prefill: { input: run.input, inputs: run.inputs, mode: run.mode }, rerun: plan,
      preview: [["Rerun from", run.nodes[index].name], ["Reuses", count(plan.reused.length, "step")],
        ...(plan.tools.length ? [["Runs tools again", names(plan.tools)]] : []),
        ...(plan.approvals.length ? [["Asks again", names(plan.approvals)]] : []),
        ...(plan.usage?.tokens !== undefined ? [["Last time", plan.usage.tokens.toLocaleString("en-US") + " tokens" +
          (plan.usage.cost !== undefined ? " · $" + plan.usage.cost.toFixed(5) : "")]] : [])] })
  }

  function render() {
    if (!active) return
    const run = trace()
    if (run) position = Math.min(position, run.events.length)
    renderTimeline(run)
    mark()
    renderPanel(run)
    canvasHeight()
    // The run panel hides and returns the timeline, so compare with the last fit.
    if (fitted !== timeline.offsetHeight) { fitted = timeline.offsetHeight; ctx.fit() }
  }
  const canvasHeight = () => ctx.canvas.style.setProperty("--timeline", timeline.offsetHeight + "px")

  return {
    enter() { active = true; focus = null; void load(); render() },
    leave() { active = false; pause(); cancelAnimationFrame(frame); frame = 0; unmark() },
    painted: () => active && mark(),
    ready: load,
    show(id) { setMode("debug"); focus = null; choose(id) },
    state() {
      const run = trace(), { ids, nodes } = plain(), shown = run?.agent === true && ctx.agentCanRead()
      const named = [...debug.breakpoints, ...debug.pins.keys()]
      const at = set => ids.filter(item => named.length && set.has(family() + "/" + item.id)).map(item => ({ index: item.index, name: nodes[item.index].name }))
      return { breakpoints: at(debug.breakpoints), pins: at(debug.pins), run: !run ? null : !shown ? { private: true } : {
        runId: run.runId, status: run.status, position, events: run.events.length, paused: run.held.map(item => nameOf(run, item.index)),
        tokens: totals(run.usage)?.tokens ?? null, cost: totals(run.usage)?.cost ?? null,
        steps: stateAt(run, position).map((state, i) => ({ index: i, name: nameOf(run, i), status: state.status, passes: state.passes, ms: state.ms ?? null })) } }
    },
    async command({ action, nodeIndex, position: next, enabled }) {
      const { ids } = plain(), run = trace()
      const readable = () => { if (!run?.agent || !ctx.agentCanRead()) throw new Error("This run belongs to the person using the tab.") }
      const item = () => {
        const found = blocks()[nodeIndex]?.[0]
        if (!found) throw new Error("Choose a block index from get_studio_state.")
        return found
      }
      if (action === "breakpoint") {
        const { id, index } = item()
        if (!index || liveDefinition(plain().flow)) throw new Error("This block cannot pause.")
        if (debug.breakpoints.has(family() + "/" + id) !== (enabled ?? true)) debug.toggle(family(), id)
      } else if (action === "inspect") inspect(item().id)
      else if (action === "clear_breakpoints") { for (const { id } of ids) debug.breakpoints.delete(family() + "/" + id); debug.changed() }
      else {
        readable()
        if (action === "pause") debug.pause()
        else if (action === "resume") debug.resume()
        else if (action === "step") live(run) ? debug.step() : seek(position + 1)
        else if (action === "seek") {
          if (live(run) || !Number.isInteger(next)) throw new Error("Give a position in a finished run.")
          pause()
          seek(next)
        } else if (action === "pin") { debug.pin(run, run.ids.findIndex(row => row.id === item().id)) }
        else if (action === "unpin") debug.unpin(family(), item().id)
        else if (action === "fork_run") ctx.fork(run.flow, run.revision)
        else if (action === "rerun") {
          const index = run.ids.findIndex(row => row.id === item().id)
          if (!canRerun(run, index)) throw new Error("This step did not run.")
          rerun(run, index)
          ctx.startAsAgent()
        } else throw new Error(`Unknown action "${action}".`)
      }
      render()
    }
  }
}
