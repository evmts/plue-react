import { walk } from "./flow.mjs"
import { startRecord, createRunStore, stepIds, scrub } from "./run-records.mjs"

// Keep the inspector available when storage is full or disabled. A failed
// write stays in this tab and must be clearly identified in the history UI.
const temporary = new Map()
const storage = createRunStore({
  get(key) {
    if (temporary.has(key)) return temporary.get(key)
    try { return JSON.parse(localStorage.getItem(key) ?? "null") }
    catch { return null }
  },
  set(key, value) {
    try {
      if (value?.items.length) localStorage.setItem(key, JSON.stringify(value))
      else localStorage.removeItem(key)
      temporary.delete(key)
    } catch { temporary.set(key, value) }
  }
})

const pending = new Map()
function serialize(family, fn) {
  const previous = pending.get(family) ?? Promise.resolve()
  const next = previous.then(fn, fn).finally(() => {
    if (pending.get(family) === next) pending.delete(family)
  })
  pending.set(family, next)
  return next
}

export function beginHistory(flow, { family, variant }, mode, capture, secrets, notify, inputs = {}) {
  const runId = crypto.randomUUID()
  let recorder
  try {
    recorder = startRecord(flow, { runId, flowId: family,
      mode, capture, secrets, now: Date.now })
  } catch {
    notify("History unavailable for this run.")
    return { runId, event() {}, finish() {} }
  }
  const timings = new Map()
  const nodes = [flow.trigger, ...walk(flow.steps)]
  return {
    runId,
    event(step, status, text, provenance) {
      const now = Date.now()
      const first = timings.get(step)?.first ?? now
      timings.set(step, { first, last: now, active: timings.has(step) || status !== "done" })
      // The trace shows free text when both free text and named fields
      // are supplied. An eval must still distinguish changes to either.
      if (step === flow.trigger && status === "done" && Object.keys(inputs).length) {
        const fields = Object.keys(inputs).sort().map(key => [key, scrub(inputs[key].trim(), secrets)])
        text = JSON.stringify({ input: scrub(text, secrets), fields })
      }
      recorder.observe({ step, status, text, provenance })
    },
    // `evidence` holds what the trace measured: version, timeline, usage and scores.
    finish(status, evidence = {}) {
      const record = recorder.finish({ status })
      const elapsed = nodes.map(node => {
        const timing = timings.get(node)
        return timing?.active ? timing.last - timing.first : null
      })
      serialize(family, () => storage.saveRun({ ...record, ...evidence, elapsed, variant: scrub(variant, secrets) }))
        .catch(() => notify("Could not save this run to history."))
    }
  }
}

function namedSteps(flow) {
  const nodes = [flow.trigger, ...walk(flow.steps)]
  return stepIds(flow).map(item => ({ ...item, name: nodes[item.index].name }))
}

export function stepRef(flow, selected) {
  return namedSteps(flow)[[flow.trigger, ...walk(flow.steps)].indexOf(selected)]
}

export function clearRecords(family) {
  return serialize(family, async () => {
    await storage.clearRuns(family)
    for (const item of await storage.evals(family)) await storage.removeEval(family, item.id)
  })
}

export async function saveEval(store, item) {
  // Comparisons need reference digests only. Expired runs must not live on
  // as copies of captured inputs or outputs in saved evals.
  const minimal = value => value && ({ digest: value.digest, length: value.length })
  item = { ...item, input: minimal(item.input),
    expect: item.expect.map(step => ({ ...step, output: minimal(step.output) })) }
  await serialize(store.family, () => storage.saveEval(item))
  store.evals.unshift(evalView(item, store.names))
}

export async function removeEval(store, item) {
  await serialize(store.family, () => storage.removeEval(store.family, item.raw.id))
  store.evals.splice(store.evals.indexOf(item), 1)
}

export async function recordsFor(flow, family) {
  await pending.get(family)?.catch(() => {})
  const names = new Map(namedSteps(flow).map(item => [item.id, item]))
  const runs = (await storage.runs(family)).reverse().map(raw => runView(raw, names))
  const evals = (await storage.evals(family)).reverse().map(raw => evalView(raw, names))
  return { runs, evals, family, names, get temporary() { return [...temporary.keys()].some(key => key.endsWith(":" + family)) } }
}

const sources = { executed: "Fresh", "cache-hit": "From cache", reused: "Reused" }

function runView(raw, names) {
  const steps = raw.steps.map(step => {
    const current = names.get(step.id)
    const reused = !!step.provenance
    const source = sources[step.outcome]
    const from = step.provenance?.runId?.slice(0, 8)
    return {
      id: step.id, name: current?.name ?? `${step.kind} · former step ${step.index + 1}`,
      changed: current && current.definition !== step.definition,
      status: source ? "completed" : step.outcome, reused,
      source: source ? source + (from ? " · #" + from : "") + (reused && !step.provenance.verified ? " · unverified" : "") : "No result",
      ms: raw.elapsed?.[step.index], text: step.error?.text ?? step.output?.text,
      decision: step.decision?.text, passes: step.passes
    }
  })
  const result = steps.find(item => item.id === raw.result)
  const reused = steps.find(step => step.reused)
  return {
    raw, steps, number: raw.runId.slice(0, 8), mode: raw.mode, status: raw.status,
    variant: raw.variant, started: raw.startedAt, ms: raw.endedAt - raw.startedAt,
    text: result?.text, source: reused?.source ?? "New run", reused: !!reused
  }
}

function evalView(raw, names) {
  return {
    raw, number: raw.runId.slice(0, 8),
    value: raw.criteria.find(item => item.type === "contains")?.value,
    step: raw.stepId ? names.get(raw.stepId) ?? { id: raw.stepId, name: "Former step" } : null
  }
}
