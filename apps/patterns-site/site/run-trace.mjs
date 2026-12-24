// Observes one run and, in Debug, steers it. The engine still schedules every
// step: a breakpoint delays an action, and a pin or an earlier result answers
// one. Values stay in this tab. Saved history keeps timings and scores only.
import { walk } from "./flow.mjs"
import { digest, stepIds } from "./run-records.mjs"

const nodesOf = flow => [flow.trigger, ...walk(flow.steps)]
const terminal = new Set(["done", "failed", "stopped"])
export const maxTimeline = 1500

// A version of a flow: what runs, not what it is called.
export const revisionOf = flow => digest(JSON.stringify(flow.steps.length
  ? [stepIds(flow).map(item => [item.id, item.definition]), parents(flow)] : [])).slice(0, 16)

// The index of the block that contains each step, or -1.
export function parents(flow) {
  const nodes = nodesOf(flow), result = nodes.map(() => -1)
  for (const [index, step] of nodes.entries()) {
    for (const child of (step.lists ?? []).flat()) result[nodes.indexOf(child)] = index
  }
  return result
}

const scoreLine = /^(PASS|FAIL) · (\d{1,3})\/100/
const amount = value => Number.isFinite(value) && value >= 0 ? value : undefined

// Only what the provider reported. A missing field stays missing.
export function readUsage(data) {
  const usage = data?.usage
  if (!usage || typeof usage !== "object") return null
  const input = amount(usage.prompt_tokens ?? usage.input_tokens)
  const output = amount(usage.completion_tokens ?? usage.output_tokens)
  const total = amount(usage.total_tokens) ?? (input !== undefined && output !== undefined ? input + output : undefined)
  const cost = amount(usage.cost)
  return total === undefined && cost === undefined ? null : { input, output, tokens: total, cost }
}

export function totals(items) {
  if (!items.length) return null
  const sum = key => items.every(item => item[key] !== undefined) ? items.reduce((n, item) => n + item[key], 0) : undefined
  return { calls: items.length, tokens: sum("tokens"), cost: sum("cost") }
}

// Choosing a path or a loop decision is one phase of a container. The rest of
// a container's phases carry state and are cheap to run again.
const reusable = (kind, phase) => phase === "run" ? ["agent", "eval", "output", "tool", "branch"].includes(kind)
  : phase === "join" || (phase === "test" && kind === "repeat")

// Results recorded before the chosen step first started. Each one is used only
// if its definition and its actual incoming data still match.
export function rerunPlan(trace, index) {
  const start = trace.events.find(event => event.index === index)
  if (!start) throw new Error("This step did not run.")
  const ancestors = new Set()
  for (let up = trace.parents[index]; up > 0; up = trace.parents[up]) ancestors.add(up)
  const settled = new Set(trace.events.filter(event => event.seq < start.seq && event.status === "done").map(event => event.index))
  const open = i => {
    for (let up = i; up > 0; up = trace.parents[up]) {
      if (trace.nodes[up].kind === "repeat" && !ancestors.has(up) && !settled.has(up)) return true
    }
    return false
  }
  const calls = trace.calls.filter(call => call.seq < start.seq && call.index !== index && !open(call.index))
  const reused = [...new Set(calls.map(call => call.index))].sort((a, b) => a - b)
  const ran = [...new Set(trace.events.map(event => event.index))].filter(i => i > 0 && !reused.includes(i))
  return { runId: trace.runId, mode: trace.mode, from: index, calls, reused, again: ran,
    tools: ran.filter(i => trace.nodes[i].kind === "tool"),
    approvals: ran.filter(i => trace.nodes[i].kind === "approve"),
    usage: totals(trace.usage.filter(item => ran.includes(item.index))) }
}

export function createDebug({ now = Date.now } = {}) {
  const target = new EventTarget(), breakpoints = new Set(), pins = new Map(), traces = []
  const changed = () => target.dispatchEvent(new Event("change"))
  const at = (trace, index) => trace.family + "/" + trace.ids[index].id
  let current = null

  function begin(flow, { runId, family, mode, input = "", inputs = {}, controlled = false, rerun = null, owner }) {
    const nodes = nodesOf(flow), started = now()
    // A simulated result must never stand in for a live one.
    if (rerun?.mode !== mode) rerun = null
    const trace = { runId, family, mode, input, inputs, controlled, agent: owner?.() === true, flow: structuredClone(flow), nodes, ids: stepIds(flow),
      parents: parents(flow), revision: revisionOf(flow), startedAt: started, status: "running", events: [], calls: [], usage: [],
      held: [], paused: false, from: rerun && { runId: rerun.runId, index: rerun.from }, unusedPins: new Set() }
    const queue = rerun ? [...rerun.calls] : []
    let seq = 0, lastRunning = 0
    traces.unshift(trace)
    traces.length = Math.min(traces.length, 20)
    current = trace

    function event(step, status, text = "", { decision, provenance } = {}) {
      const index = nodes.indexOf(step)
      if (index < 0) return
      if (status === "running") lastRunning = index
      const last = trace.events.findLast(item => item.index === index)
      const ms = now() - started
      // Streamed tokens are one event that grows.
      if (status === "writing" && last?.status === "writing") Object.assign(last, { text, until: ms })
      else trace.events.push({ seq: ++seq, index, status, ms, text: text ?? "", decision, provenance })
      changed()
    }

    function hold(index, active) {
      if (!controlled || (!trace.paused && !breakpoints.has(at(trace, index)))) return
      trace.paused = true
      return new Promise((resolve, reject) => {
        const leave = () => trace.held.splice(trace.held.indexOf(item), 1)
        const stop = () => { leave(); reject(active.reason) }
        const item = { index, release() { active.removeEventListener("abort", stop); leave(); resolve() } }
        active.addEventListener("abort", stop, { once: true })
        trace.held.push(item)
        event(nodes[index], "paused")
      })
    }

    // Returns the recorded call that answers this one, if any.
    function recorded(index, phase, definition, incoming) {
      const match = call => call.index === index && call.phase === phase && call.incoming === incoming
      const found = queue.findIndex(call => call.id === trace.ids[index].id && call.definition === definition &&
        call.phase === phase && call.incoming === incoming)
      if (found >= 0) return { ...queue.splice(found, 1)[0], runId: rerun.runId }
      const pin = controlled ? pins.get(at(trace, index)) : undefined
      if (!pin || phase !== pin.phase) return
      if (pin.definition === definition && match({ ...pin, index })) return pin
      trace.unusedPins.add(index)
    }

    return {
      trace, event,
      wrap: (execute, emit) => (steps, initial, action, ...rest) => execute(steps, initial, async (step, phase, state, parts, active, ...more) => {
        const index = nodes.indexOf(step)
        if (index < 0) return action(step, phase, state, parts, active, ...more)
        if (phase === "run") await hold(index, active)
        const { definition, id } = trace.ids[index]
        const canReuse = reusable(step.kind, phase)
        const incoming = canReuse && digest(JSON.stringify([state, parts ?? [], more[1] ?? null]))
        const prior = canReuse && recorded(index, phase, definition, incoming)
        const keep = result => trace.calls.push({ seq: ++seq, index, id, definition, phase, incoming, runId,
          given: state.value, value: result.value, choice: result.choice, text: trace.events.findLast(item => item.index === index)?.text ?? "" })
        if (prior) {
          const provenance = { kind: "reused", runId: prior.runId }
          if (Number.isInteger(prior.choice)) {
            emit({ step, status: "decision", text: prior.text })
            const result = { ...state, choice: prior.choice }
            keep(result)
            return result
          }
          emit({ step, status: "done", text: prior.text, provenance })
          const result = { value: prior.value, values: step.key ? { ...state.values, [step.key]: prior.value } : state.values }
          keep(result)
          return result
        }
        const result = await action(step, phase, state, parts, active, ...more)
        if (canReuse && result) keep(result)
        return result
      }, ...rest),
      // The API step announces itself, then sends its request synchronously, so
      // parallel requests stay with their own step.
      fetch: base => async (...args) => {
        const index = lastRunning
        const response = await base(...args)
        if (response.ok && typeof response.clone === "function") {
          const usage = readUsage(await response.clone().json().catch(() => null))
          if (usage) { trace.usage.push({ index, ...usage }); changed() }
        }
        return response
      },
      finish(status) {
        trace.status = status
        trace.agent &&= owner?.() === true
        trace.endedAt = now()
        trace.paused = false
        for (const item of [...trace.held]) item.release()
        if (current === trace) current = null
        changed()
        const scores = new Map()
        for (const item of trace.events) {
          const line = ["eval", "suite"].includes(nodes[item.index].kind) && item.status === "done" && scoreLine.exec(item.text)
          if (line) scores.set(item.index, { id: trace.ids[item.index].id, definition: trace.ids[item.index].definition,
            pass: line[1] === "PASS", score: Number(line[2]) })
        }
        // The definition lets Compare show what changed after the draft moves on.
        return { revision: trace.revision, flow: trace.flow, usage: trace.usage, scores: [...scores.values()],
          timeline: trace.events.slice(0, maxTimeline).map(item => [item.index, item.status, item.ms]) }
      }
    }
  }

  return {
    begin, traces, breakpoints, pins, changed,
    get current() { return current },
    on: listener => target.addEventListener("change", listener),
    find: runId => traces.find(trace => trace.runId === runId),
    toggle(family, id) {
      const key = family + "/" + id
      breakpoints.has(key) ? breakpoints.delete(key) : breakpoints.add(key)
      changed()
      return breakpoints.has(key)
    },
    pause() { if (current?.controlled) { current.paused = true; changed() } },
    resume() {
      if (!current) return
      current.paused = false
      for (const item of [...current.held]) item.release()
      changed()
    },
    // One held step runs. Whatever comes next stops again.
    step() {
      if (!current?.held.length) return
      current.paused = true
      current.held[0].release()
      changed()
    },
    pin(trace, index) {
      const call = trace.calls.findLast(item => item.index === index && item.value !== undefined && item.phase !== "test")
      if (!call || trace.nodes[index].kind === "approve") throw new Error("This step has no output to pin.")
      pins.set(at(trace, index), { ...call, runId: trace.runId })
      changed()
    },
    unpin(family, id) { pins.delete(family + "/" + id); changed() }
  }
}

// A saved run has timings but no values unless the person kept its results.
export function traceOf(raw) {
  return { runId: raw.runId, family: raw.flowId, mode: raw.mode, saved: true, status: raw.status, startedAt: raw.startedAt,
    endedAt: raw.endedAt, revision: raw.revision, flow: raw.flow, ids: raw.steps, usage: raw.usage ?? [], calls: [], held: [],
    events: (raw.timeline ?? []).map(([index, status, ms], i) => {
      const step = raw.steps[index], last = !raw.timeline.slice(i + 1).some(item => item[0] === index)
      return { seq: i + 1, index, status, ms, text: last && terminal.has(status) ? (step?.error ?? step?.output)?.text ?? "" : "" }
    }) }
}

// Every step as it stood after `position` events.
export function stateAt(trace, position = trace.events.length) {
  const states = trace.ids.map(() => ({ status: null, passes: 0, ms: undefined, begin: undefined }))
  for (const event of trace.events.slice(0, position)) {
    const state = states[event.index]
    if (!state) continue
    if (state.begin === undefined && event.status !== "done") state.begin = event.ms
    if (event.status === "done") state.passes++
    if (terminal.has(event.status)) {
      state.ms = state.begin === undefined ? undefined : event.ms - state.begin
      state.begin = undefined
    }
    Object.assign(state, { status: event.status, event })
  }
  return states
}

// Where each pass of a step ended.
export const passesOf = (trace, index) => trace.events.flatMap((event, i) =>
  event.index === index && (event.status === "done" || (event.status === "decision" && trace.ids[index].kind === "repeat")) ? [i + 1] : [])
