// Run records observe the events a run already emits. Nothing here schedules,
// executes or replays a step. The caller supplies the clock, IDs and storage.
import { walk } from "./flow.mjs"

export const limits = Object.freeze({ steps: 500, runs: 20, evals: 50, text: 20000, criteria: 16 })

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]
const rotr = (x, n) => (x >>> n) | (x << (32 - n))

// SHA-256 as hex. Recording happens inside a synchronous emit, where
// crypto.subtle cannot be awaited.
export function digest(text) {
  const bytes = new TextEncoder().encode(text)
  const size = (((bytes.length + 8) >> 6) + 1) << 6
  const data = new Uint8Array(size)
  data.set(bytes)
  data[bytes.length] = 0x80
  const view = new DataView(data.buffer)
  view.setUint32(size - 8, Math.floor(bytes.length / 0x20000000))
  view.setUint32(size - 4, (bytes.length << 3) >>> 0)
  const h = Uint32Array.of(0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19)
  const w = new Uint32Array(64)
  for (let offset = 0; offset < size; offset += 64) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) {
        w[i] = view.getUint32(offset + i * 4)
      } else {
        const x = w[i - 15], y = w[i - 2]
        w[i] = w[i - 16] + (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) + w[i - 7] + (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10))
      }
    }
    let [a, b, c, d, e, f, g, last] = h
    for (let i = 0; i < 64; i++) {
      const t1 = (last + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0
      last = g
      g = f
      f = e
      e = (d + t1) | 0
      d = c
      c = b
      b = a
      a = (t1 + t2) | 0
    }
    h[0] += a
    h[1] += b
    h[2] += c
    h[3] += d
    h[4] += e
    h[5] += f
    h[6] += g
    h[7] += last
  }
  return Array.from(h, word => word.toString(16).padStart(8, "0")).join("")
}

const shapes = [
  /pm[sb]_[a-f0-9]{24}(?:\.|%2e)[A-Za-z0-9_-]{32,64}/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+\/=-]{8,}/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g
]

// Applied before hashing as well as before storing, so a digest never
// identifies a credential either.
export function scrub(text, secrets = []) {
  let clean = String(text)
  const known = secrets.filter(secret => typeof secret === "string" && secret.trim()).map(secret => secret.trim())
  for (const secret of known.sort((a, b) => b.length - a.length)) clean = clean.replaceAll(secret, "[redacted]")
  for (const shape of shapes) clean = clean.replaceAll(shape, "[redacted]")
  return clean
}

const label = value => typeof value === "string" && value.length > 0 && value.length <= 200
const nodesOf = flow => [flow.trigger, ...walk(flow.steps)]

// One entry per node in canvas order. `id` survives edits elsewhere in the
// flow: it comes from the kind, the output key (or the name when a step has
// no key) and the occurrence among equals. `definition` follows the step's
// own settings.
export function stepIds(flow) {
  const seen = new Map(), last = flow.steps.at(-1)
  return nodesOf(flow).map((step, index) => {
    const settings = Object.keys(step).filter(key => key !== "lists" && step[key] !== undefined).sort()
      .map(key => [key, step[key]])
    const base = step.kind + "\n" + (step.key ? "k" + step.key : "n" + step.name)
    const nth = seen.get(base) ?? 0
    seen.set(base, nth + 1)
    return {
      index,
      id: index ? digest(base + "\n" + nth).slice(0, 16) : "trigger",
      kind: step.kind,
      definition: digest(JSON.stringify([settings, step.lists?.length ?? 0])).slice(0, 16),
      result: step === last
    }
  })
}

const phases = new Map([["running", "active"], ["writing", "active"], ["waiting", "active"], ["decision", "active"],
  ["done", "done"], ["failed", "failed"], ["stopped", "stopped"]])

export const initial = Object.freeze({ phase: "pending", passes: 0, failures: 0, decisions: 0,
  decision: null, output: null, error: null, provenance: null })

// The latest event decides a step's phase, as it does for a trace row.
// Provenance belongs to one completed pass and never carries over.
export function advance(state, status, { value = null, provenance = null } = {}) {
  const phase = phases.get(status)
  if (!phase) return state
  const next = { ...state, phase, provenance: null }
  if (status === "decision") {
    next.decisions++
    next.decision = value
  }
  if (phase === "done") {
    next.passes++
    next.output = value
    next.provenance = provenance
  }
  if (phase === "failed") {
    next.failures++
    next.error = value
  }
  return next
}

// A step never observed was skipped only if the run completed without it.
export function settle(state, completed) {
  if (state.phase === "pending") return completed ? "skipped" : "pending"
  if (state.phase === "done") return state.provenance?.kind ?? "executed"
  return state.phase === "failed" ? "failed" : "stopped"
}

const settled = new Set(["completed", "failed", "skipped"])
const outcomeClass = outcome => ["executed", "cache-hit", "reused"].includes(outcome) ? "completed" : outcome

// A hit is recorded only from an explicit, well-formed claim on a done event.
function claim(supplied, runId, secrets) {
  const ref = value => label(value) ? scrub(value, secrets) : null
  const key = ref(supplied?.key), from = ref(supplied?.runId)
  if (supplied?.kind === "cache-hit" && key) {
    return { kind: "cache-hit", key, ...(from && from !== runId ? { runId: from } : {}), verified: false }
  }
  if (supplied?.kind === "reused" && from && from !== runId) return { kind: "reused", runId: from, verified: false }
  return null
}

// Accepts the live shape from run.mjs ({ step, status, text }) and the saved
// shape from playback.mjs ({ index, name, status, text }).
export function startRecord(flow, {
  runId,
  flowId = flow.name,
  mode,
  capture = false,
  secrets = [],
  now = Date.now,
  limits: custom
} = {}) {
  const max = { ...limits, ...custom }
  if (!label(runId) || !label(flowId)) throw new TypeError("A run record needs a run ID and a flow ID.")
  const nodes = nodesOf(flow)
  if (nodes.length > max.steps) throw new RangeError("The flow has too many steps to record.")
  const ids = stepIds(flow), states = nodes.map(() => initial), startedAt = now()
  let dropped = 0, rejected = 0, record

  const valueOf = text => {
    if (typeof text !== "string") return null
    const clean = scrub(text, secrets)
    return { digest: digest(clean), length: clean.length,
      ...(capture === true && clean.length <= max.text ? { text: clean } : {}) }
  }

  function observe(event) {
    if (record) return false
    const status = event?.status
    const index = event?.step ? nodes.indexOf(event.step)
      : Number.isInteger(event?.index) && nodes[event.index]?.name === event.name ? event.index : -1
    if (index < 0 || !phases.has(status)) {
      dropped++
      return false
    }
    let provenance = null
    if (status === "done" && event.provenance != null) {
      provenance = claim(event.provenance, runId, secrets)
      if (!provenance) rejected++
    }
    // Streamed and progress text is transient. Only settled text is kept.
    const value = ["done", "failed", "decision"].includes(status) ? valueOf(event.text) : null
    states[index] = advance(states[index], status, { value, provenance })
    return true
  }

  function finish({ status } = {}) {
    if (record) return record
    if (!["completed", "failed", "stopped"].includes(status)) throw new TypeError("Unknown run status.")
    const steps = ids.map(({ index, id, kind, definition }) => {
      const state = states[index], outcome = settle(state, status === "completed")
      const done = outcomeClass(outcome) === "completed"
      return { id, index, kind, definition, outcome, passes: state.passes, failures: state.failures,
        decisions: state.decisions, decision: state.decision, output: done ? state.output : null,
        error: outcome === "failed" ? state.error : null, provenance: done ? state.provenance : null }
    })
    record = {
      version: 1, flowId, runId,
      mode: typeof mode === "string" && /^[a-z][a-z-]{0,31}$/.test(mode) ? mode : "unknown",
      status, startedAt, endedAt: now(), captured: capture === true, dropped, rejected,
      input: steps[0].output, result: ids.find(step => step.result)?.id ?? null, steps
    }
    return record
  }

  return { observe, finish }
}

const isRecord = record => record?.version === 1 && label(record.flowId) && label(record.runId) &&
  Array.isArray(record.steps)
const isEval = test => test?.version === 1 && label(test.flowId) && label(test.id) &&
  typeof test.input?.digest === "string" && Array.isArray(test.expect) && Array.isArray(test.criteria)

// Checks each claim that names a retained run against that run. A matching
// source verifies it. A contradicting source withdraws it. A source that is
// no longer retained leaves it unverified.
export function verifyProvenance(record, runs) {
  let rejected = record.rejected ?? 0
  const steps = record.steps.map(step => {
    const supplied = step.provenance
    if (!supplied) return step
    const source = supplied.runId && runs.find(run => run.runId === supplied.runId)
    if (!source) return { ...step, provenance: { ...supplied, verified: false } }
    const prior = source.steps.find(item => item.id === step.id)
    const genuine = prior && outcomeClass(prior.outcome) === "completed" && prior.definition === step.definition &&
      !!step.output?.digest && prior.output?.digest === step.output.digest
    if (genuine) return { ...step, provenance: { ...supplied, verified: true } }
    rejected++
    return { ...step, outcome: "executed", provenance: null }
  })
  return { ...record, rejected, steps }
}

// Newest first. `changed` marks a definition that differs from the run before.
export function stepHistory(runs, stepId) {
  const entries = runs.flatMap(run => {
    const step = run.steps.find(item => item.id === stepId)
    return step ? [{ runId: run.runId, mode: run.mode, status: run.status, startedAt: run.startedAt,
      endedAt: run.endedAt, ...step }] : []
  }).reverse()
  return entries.map((entry, i) => ({ ...entry,
    changed: i + 1 < entries.length && entries[i + 1].definition !== entry.definition }))
}

// `get(key)` and `set(key, value)` may be async. Values are plain JSON.
export function createRunStore({ get, set }, custom = {}) {
  const max = { ...limits, ...custom }
  let tail = Promise.resolve()
  // Read-modify-write cycles run one at a time, and a failed write does not
  // block the next one.
  const exclusive = task => {
    const run = tail.then(task)
    tail = run.catch(() => {})
    return run
  }
  const key = (kind, flowId) => {
    if (!label(flowId)) throw new TypeError("Unknown flow.")
    return "run-records:" + kind + ":" + flowId
  }
  const load = async (kind, flowId, valid) => {
    const data = await get(key(kind, flowId))
    return data?.version === 1 && Array.isArray(data.items) ? data.items.filter(valid) : []
  }
  const write = (kind, flowId, items) => set(key(kind, flowId), { version: 1, items })
  const newest = (items, count) => items.slice(Math.max(0, items.length - count))

  return {
    runs: flowId => load("runs", flowId, isRecord),
    evals: flowId => load("evals", flowId, isEval),
    history: async (flowId, stepId) => stepHistory(await load("runs", flowId, isRecord), stepId),
    saveRun: record => exclusive(async () => {
      if (!isRecord(record) || record.steps.length > max.steps) throw new TypeError("Not a finished run record.")
      const earlier = (await load("runs", record.flowId, isRecord)).filter(run => run.runId !== record.runId)
      const checked = verifyProvenance(record, earlier)
      await write("runs", record.flowId, newest([...earlier, checked], max.runs))
      return checked
    }),
    clearRuns: flowId => exclusive(() => write("runs", flowId, [])),
    // A saved eval is never evicted to make room for another.
    saveEval: test => exclusive(async () => {
      if (!isEval(test)) throw new TypeError("Not an eval.")
      const others = (await load("evals", test.flowId, isEval)).filter(item => item.id !== test.id)
      if (others.length >= max.evals) throw new RangeError("Eval limit reached.")
      await write("evals", test.flowId, [...others, test])
      return test
    }),
    removeEval: (flowId, id) => exclusive(async () => {
      const all = await load("evals", flowId, isEval)
      const kept = all.filter(item => item.id !== id)
      if (kept.length !== all.length) await write("evals", flowId, kept)
      return kept.length !== all.length
    })
  }
}

function criterion(supplied, known) {
  if (!["outcome", "equals", "contains"].includes(supplied?.type)) throw new TypeError("Unknown criterion.")
  const result = { type: supplied.type }
  if (supplied.step != null) {
    if (!known.has(supplied.step)) throw new TypeError("A criterion names a step outside this eval.")
    result.step = supplied.step
  }
  if (supplied.type === "contains") {
    const { value } = supplied
    if (typeof value !== "string" || !value || value.length > 1000 || scrub(value) !== value) {
      throw new TypeError("A contains criterion needs plain text without credentials.")
    }
    result.value = value
  }
  return result
}

// Turns an observed run into a test case: its input plus what each settled
// step produced. Text is present only if the run was recorded with capture.
export function asEval(record, {
  id,
  stepId = null,
  criteria = [{ type: "outcome" }, { type: "equals" }],
  now = Date.now
} = {}) {
  if (!isRecord(record) || !label(id)) throw new TypeError("An eval needs a run record and an ID.")
  if (!Array.isArray(criteria) || !criteria.length || criteria.length > limits.criteria) {
    throw new TypeError("An eval needs between 1 and " + limits.criteria + " criteria.")
  }
  if (!record.input) throw new RangeError("The run has no observed input.")
  if (stepId == null && record.status === "stopped") throw new RangeError("A stopped run has no whole-flow result.")
  const expect = record.steps
    .filter(step => step.id !== "trigger" && (stepId == null || step.id === stepId) && settled.has(outcomeClass(step.outcome)))
    .map(step => ({ id: step.id, definition: step.definition, outcome: outcomeClass(step.outcome), output: step.output }))
  if (!expect.length) throw new RangeError("No settled step to save.")
  const known = new Set(expect.map(step => step.id))
  return {
    version: 1, id, flowId: record.flowId, runId: record.runId, createdAt: now(),
    scope: stepId == null ? "flow" : "step", stepId, status: record.status, input: record.input,
    result: record.result, expect, criteria: criteria.map(item => criterion(item, known))
  }
}

const inconclusive = reason => ({ verdict: "inconclusive", reason })
const decided = pass => ({ verdict: pass ? "pass" : "fail" })

function judge(check, want, got) {
  if (!got) return inconclusive("missing")
  if (got.outcome === "cache-hit" || got.outcome === "reused") return inconclusive("reused")
  const seen = outcomeClass(got.outcome)
  if (!settled.has(seen)) return inconclusive("unsettled")
  if (check.type === "outcome") return decided(seen === want.outcome)
  if (check.type === "equals") {
    if (want.outcome !== "completed") return null
    if (seen !== "completed") return decided(false)
    if (!want.output?.digest || !got.output?.digest) return inconclusive("redacted")
    return decided(want.output.digest === got.output.digest)
  }
  if (seen !== "completed") return decided(false)
  if (typeof got.output?.text !== "string") return inconclusive("redacted")
  return decided(got.output.text.includes(check.value))
}

// Judges a freshly observed record against a saved eval. It reads both and
// runs nothing. Anything it cannot decide from the records is inconclusive.
export function compareEval(test, record) {
  if (!isEval(test) || !isRecord(record) || test.flowId !== record.flowId) {
    throw new TypeError("An eval compares against a run record of the same flow.")
  }
  const fresh = new Map(record.steps.map(step => [step.id, step])), checks = []
  for (const check of test.criteria) {
    if (check.type === "outcome" && !check.step && test.scope === "flow") {
      checks.push({ type: "status", step: null,
        ...(record.status === "stopped" ? inconclusive("unsettled") : decided(record.status === test.status)) })
    }
    const targets = test.expect.filter(want => check.step ? want.id === check.step
      : check.type !== "contains" || test.scope === "step" || want.id === test.result)
    if (!targets.length) checks.push({ type: check.type, step: check.step ?? null, ...inconclusive("missing") })
    for (const want of targets) {
      const got = fresh.get(want.id), verdict = judge(check, want, got)
      if (verdict) {
        checks.push({ type: check.type, step: want.id, changed: !!got && got.definition !== want.definition, ...verdict })
      }
    }
  }
  const sameInput = record.input?.digest === test.input.digest
  const verdict = !sameInput || !checks.length ? "inconclusive"
    : checks.some(check => check.verdict === "fail") ? "fail"
    : checks.some(check => check.verdict === "inconclusive") ? "inconclusive" : "pass"
  return { evalId: test.id, runId: record.runId, verdict, ...(sameInput ? {} : { reason: "input" }), checks }
}
