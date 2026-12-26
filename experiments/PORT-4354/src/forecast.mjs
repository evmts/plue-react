// Answers one question about a recorded run before anything is spent: if these
// steps change, which steps run again, for how long and at what price?
//
// The rules are the engine's, not a picture of them:
//   - only a sealed step that was published to the shared cache can be reused
//     by a new run. Any other step gets a key of its own run and runs again.
//   - a host shares results between runs only if it was set up to. One run looks
//     the same either way, so until a second run settles it the answer is "might".
//   - a published step is looked up by the values it consumed, so it is reused
//     when those values stay the same, even if the step before it ran again.
//   - a path that was not taken can be taken when the deciding value changes.
//   - a retry of the same flow replays what finished before the step began.
// Everything is conditional on no step failing that did not fail before.

export const RUN = 1, MAYBE = 2, REUSE = 3, SKIP = 4
export const why = { none: 0, edited: 1, effect: 2, unshared: 3, person: 4, first: 5, input: 6, path: 7, later: 8, late: 9, host: 10 }

const csr = (count, pairs) => {
  const start = new Int32Array(count + 1)
  for (const [at] of pairs) start[at + 1]++
  for (let i = 0; i < count; i++) start[i + 1] += start[i]
  const fill = start.slice(), list = new Int32Array(pairs.length)
  for (const [at, value] of pairs) list[fill[at]++] = value
  return { start, list }
}

// run.shares: true, false, or undefined while no record settles it.
// run.steps: { id, tier, shared, person?, outcome, samples?, costs?, began?, ended? }
//   outcome is built, clean or failed; skipped when the path was not taken;
//   unreached when the run stopped before the step had its turn. Such a step is
//   late when the record holds finished work that names no step, which a retry
//   replays, and left when any recorded run does, which a new run may reuse.
// run.links: { from, to, reads } where reads is true, false, or null if the record does not say.
// run.gates: { step, by, on: "value" | "failure", open? } where open means the run
//   stopped before the record showed which path it takes.
export function compile(run) {
  const count = run.steps.length, index = new Map(run.steps.map((step, i) => [step.id, i]))
  if (index.size !== count) throw new Error("Two steps share an id.")
  const at = id => { const i = index.get(id); if (i === undefined) throw new Error(`Unknown step ${id}.`); return i }
  const links = run.links.map(link => [at(link.from), at(link.to), link.reads])
  const waits = csr(count, links.map(([from, to]) => [to, from]))
  const next = csr(count, links.map(([from, to]) => [from, to]))
  const reads = csr(count, links.filter(link => link[2]).map(([from, to]) => [to, from]))
  // A link that does not say what it carries may carry any earlier value.
  const vague = csr(count, links.filter(link => link[2] === null).map(([from, to]) => [to, from]))
  const failed = run.steps.map(step => step.outcome === "failed")
  // A handler that was not needed is still not needed, so its gate is dropped.
  const gates = csr(count, (run.gates ?? []).filter(gate => gate.on === "value" || failed[at(gate.by)]).map(gate => [at(gate.step), at(gate.by)]))
  const open = new Int32Array(count).fill(-1)
  for (const gate of run.gates ?? []) if (gate.open) open[at(gate.step)] = at(gate.by)
  const left = new Int32Array(count), order = new Int32Array(count)
  let size = 0
  for (let i = 0; i < count; i++) { left[i] = waits.start[i + 1] - waits.start[i]; if (!left[i]) order[size++] = i }
  for (let head = 0; head < size; head++) {
    for (let e = next.start[order[head]]; e < next.start[order[head] + 1]; e++) if (!--left[next.list[e]]) order[size++] = next.list[e]
  }
  if (size !== count) throw new Error("These steps wait for each other in a circle.")
  const seen = new Uint8Array(count), base = new Uint8Array(count)
  for (const [i, step] of run.steps.entries()) {
    seen[i] = step.outcome === "skipped" ? 2 : ["built", "clean", "failed"].includes(step.outcome) ? 1 : 0
    base[i] = step.person ? why.person : step.tier !== "sealed" ? why.effect : step.shared && run.shares !== false || seen[i] !== 1 || failed[i] ? why.none : why.unshared
  }
  return { shares: run.shares, count, index, order, waits, next, reads, vague, gates, open, seen, base, failed: Uint8Array.from(failed), steps: run.steps }
}

const indices = (graph, ids) => [...ids].map(id => {
  const i = typeof id === "number" ? id : graph.index.get(id)
  if (i === undefined || !graph.steps[i]) throw new Error(`Unknown step ${id}.`)
  return i
})

const result = (graph, state, reason, cause) => {
  const total = [0, 0, 0, 0, 0]
  for (let i = 0; i < graph.count; i++) total[state[i]]++
  return { state, reason, cause, run: total[RUN], maybe: total[MAYBE], reuse: total[REUSE], skip: total[SKIP] }
}

// Changes these steps and starts a new run.
export function edit(graph, ids) {
  const { count, order, waits, reads, vague, gates, open, seen, base, shares } = graph
  const state = new Uint8Array(count), reason = new Uint8Array(count), cause = new Int32Array(count).fill(-1)
  const chosen = new Uint8Array(count), moved = new Uint8Array(count), tainted = new Int32Array(count).fill(-1)
  for (const i of indices(graph, ids)) chosen[i] = 1
  for (let k = 0; k < count; k++) {
    const i = order[k]
    let gate = open[i], input = -1
    for (let e = gates.start[i]; e < gates.start[i + 1] && gate < 0; e++) if (moved[gates.list[e]]) gate = gates.list[e]
    for (let e = reads.start[i]; e < reads.start[i + 1] && input < 0; e++) if (moved[reads.list[e]]) input = reads.list[e]
    for (let e = waits.start[i]; e < waits.start[i + 1] && tainted[i] < 0; e++) {
      const p = waits.list[e]
      tainted[i] = moved[p] ? p : tainted[p]
    }
    if (input < 0 && vague.start[i] < vague.start[i + 1]) input = tainted[i]
    let now = REUSE, because = why.none, from = -1
    if (seen[i] === 2) { now = SKIP; if (gate >= 0) { now = MAYBE; because = why.path; from = gate } }
    else if (chosen[i]) { now = RUN; because = why.edited }
    else if (base[i]) { now = RUN; because = base[i] }
    // It did not finish, so nothing is saved for it unless an earlier run or a late finish left something.
    else if (seen[i] === 0) { const saved = graph.shares !== false && (graph.steps[i].shared || graph.steps[i].left); now = saved ? MAYBE : RUN; because = saved ? why.late : why.first }
    else if (graph.failed[i]) { now = graph.steps[i].shared && input >= 0 ? MAYBE : RUN; because = why.first }
    else if (input >= 0) { now = MAYBE; because = why.input; from = input }
    else if (shares !== true) { now = MAYBE; because = why.host }
    // A step on the path that was taken may not be reached this time.
    if (now === RUN && gate >= 0) { now = MAYBE; because = why.path; from = gate }
    state[i] = now; reason[i] = because; cause[i] = from
    moved[i] = now === RUN || now === MAYBE ? 1 : 0
  }
  return result(graph, state, reason, cause)
}

// Retries the same flow from this step. Refused by the engine once the flow has changed.
export function retry(graph, id) {
  const [from] = indices(graph, [id]), cut = graph.steps[from].began
  if (graph.seen[from] !== 1 || cut === undefined) return undefined
  const { count, order, gates, open, seen, steps } = graph
  const state = new Uint8Array(count), reason = new Uint8Array(count), cause = new Int32Array(count).fill(-1)
  for (const i of order) {
    // Order in the record decides, never the clock. A step on another branch that was still working runs again.
    const before = i !== from && steps[i].ended !== undefined && steps[i].ended < cut
    let gate = open[i]
    for (let e = gates.start[i]; e < gates.start[i + 1] && gate < 0; e++) if (state[gates.list[e]] === RUN || state[gates.list[e]] === MAYBE) gate = gates.list[e]
    state[i] = seen[i] === 2 ? SKIP : before ? REUSE : RUN
    if (state[i] === RUN) { reason[i] = i === from ? why.edited : why.later; if (i !== from) cause[i] = from }
    if (seen[i] === 0 && steps[i].late) { state[i] = MAYBE; reason[i] = why.late; cause[i] = -1 }
    if (gate >= 0 && state[i] !== REUSE) { state[i] = MAYBE; reason[i] = why.path; cause[i] = gate }
  }
  return result(graph, state, reason, cause)
}

// The rule the prototype draws: a step and everything after it, nothing else.
export function descendants(graph, ids) {
  const found = new Uint8Array(graph.count), queue = indices(graph, ids)
  for (const i of queue) found[i] = 1
  for (let head = 0; head < queue.length; head++) {
    for (let e = graph.next.start[queue[head]]; e < graph.next.start[queue[head] + 1]; e++) {
      const i = graph.next.list[e]
      if (!found[i]) { found[i] = 1; queue.push(i) }
    }
  }
  return found
}

const random = seed => () => {
  seed = seed + 0x6d2b79f5 | 0
  let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
  t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
  return ((t ^ t >>> 14) >>> 0) / 4294967296
}

const middle = list => { const sorted = [...list].sort((a, b) => a - b), at = sorted.length >> 1; return sorted.length % 2 ? sorted[at] : (sorted[at - 1] + sorted[at]) / 2 }

// How far a time strays from what the step's other times would have led you to
// expect. One step's few times say little about that, so every step adds its own.
function strays(steps) {
  const found = []
  for (const { samples } of steps) {
    if (!samples || samples.length < 2 || found.length > 4000) continue
    for (const [i, value] of samples.entries()) { const usual = middle(samples.filter((_, j) => j !== i)); if (usual > 0) found.push(value / usual) }
  }
  return found
}
const enough = 8

// Samples the runs this forecast allows. Steps that do not wait for each other
// overlap, as they do in the engine, so the total is the longest chain.
export function estimate(graph, forecast, { rounds = 256, seed = 1 } = {}) {
  const { count, order, waits, steps } = graph, { state } = forecast
  const next = random(seed), finish = new Float64Array(count), ran = new Uint8Array(count)
  const times = new Float64Array(rounds), costs = new Float64Array(rounds)
  let untimed = 0, unpriced = 0
  const active = [], stray = strays(steps), usual = new Float64Array(count)
  for (const i of order) {
    const live = state[i] === RUN || state[i] === MAYBE
    if (live || waits.start[i] < waits.start[i + 1]) active.push(i)
    if (!live) continue
    const known = steps[i].samples?.length ?? 0
    if (known) usual[i] = middle(steps[i].samples); else untimed++
    if (!steps[i].costs?.length) unpriced++
  }
  for (let r = 0; r < rounds; r++) {
    let end = 0, cost = 0
    ran.fill(0)
    for (const i of active) {
      let start = 0, near = false
      for (let e = waits.start[i]; e < waits.start[i + 1]; e++) {
        const p = waits.list[e]
        if (finish[p] > start) start = finish[p]
        if (ran[p]) near = true
      }
      const step = steps[i]
      let live = state[i] === RUN
      if (state[i] === MAYBE) {
        const from = forecast.cause[i]
        // Past runs say how often an input moves by itself. An edit is not that.
        const odds = from >= 0 && forecast.reason[from] === why.edited ? 1 : step.moves ?? 1
        live = (from < 0 || ran[from] === 1 || near) && next() < odds
      }
      if (live) {
        ran[i] = 1
        const known = step.samples?.length ?? 0, few = known < enough && stray.length >= enough
        if (known) start += few ? usual[i] * stray[next() * stray.length | 0] : step.samples[next() * known | 0]
        if (step.costs?.length) cost += step.costs[next() * step.costs.length | 0]
      }
      finish[i] = start
      if (start > end) end = start
    }
    times[r] = end; costs[r] = cost
  }
  times.sort(); costs.sort()
  const range = list => ({ low: list[rounds * .1 | 0], middle: list[rounds * .5 | 0], high: list[Math.min(rounds - 1, rounds * .9 | 0)] })
  return { time: range(times), cost: range(costs), untimed, unpriced }
}

// The effects a new run repeats in the world outside the workspace.
export const effects = (graph, { state }) => graph.steps.flatMap((step, i) =>
  step.tier === "irreversible" && (state[i] === RUN || state[i] === MAYBE) ? [i] : [])
