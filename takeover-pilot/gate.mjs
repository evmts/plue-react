// Pure scoring for the takeover pilot. Thresholds were fixed before the first measured run.
export const LEVELS = [1, 4, 16]
export const TAKEOVERS = 100
export const P95_LIMIT_MS = 200

/** Nearest-rank percentile, so the answer is always a measured sample. */
export function percentile(values, p) {
  if (!values.length || values.some(v => !Number.isFinite(v))) throw new Error("Percentiles need finite samples.")
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)]
}

export const median = values => percentile(values, 0.5)

/**
 * Classify commits from the tab's ordered log.
 *   held:  committed after the takeover handler ran and before the person resumed.
 *   stale: sent before that takeover, but committed after the person resumed.
 *   gap:   committed between the physical press and the handler (part of latency, not a late write).
 * `log` holds {type: "press"|"takeover"|"resume"|"commit", t, id?}; `issued` maps a write id to its send time.
 */
export function classify(log, issued) {
  const out = { held: [], stale: [], gap: [], commits: 0 }
  let owner = "agents", press = null, lastPress = null
  for (const e of log) {
    if (e.type === "press") { if (owner === "agents") press = e.t }
    else if (e.type === "takeover") { owner = "person"; lastPress = press ?? e.t; press = null }
    else if (e.type === "resume") { owner = "agents"; press = null }
    else if (e.type === "commit") {
      out.commits++
      if (!issued.has(e.id)) throw new Error("Unattributed agent commit: " + e.id)
      if (owner === "person") out.held.push(e.id)
      else if (press !== null) out.gap.push(e.id)
      else if (lastPress !== null && issued.get(e.id) < lastPress) out.stale.push(e.id)
    }
  }
  return out
}

/** Apply the owner's rule. `prototype` stays absent when the baseline already passes. */
export function decide(baseline, prototype) {
  for (const n of LEVELS) {
    const row = baseline.find(r => r.agents === n)
    if (!row || row.takeovers < TAKEOVERS) return { verdict: "INCOMPLETE", reason: `Need ${TAKEOVERS} takeovers with ${n} agents.` }
    if (!row.valid) return { verdict: "INCOMPLETE", reason: `Invalid run with ${n} agents.` }
  }
  const late = rows => rows.reduce((n, r) => n + r.lateWrites, 0)
  const at16 = rows => rows.find(r => r.agents === 16)?.p95
  const slow = at16(baseline) > P95_LIMIT_MS, writes = late(baseline)
  if (!slow && !writes) return { verdict: "KILL", reason: "The baseline already passes." }
  if (!prototype) return { verdict: "PROTOTYPE_REQUIRED", reason: slow ? "Baseline p95 is over the limit." : "Baseline accepted a late write." }
  if (LEVELS.some(n => !(prototype.find(r => r.agents === n)?.takeovers >= TAKEOVERS && prototype.find(r => r.agents === n).valid))) {
    return { verdict: "INCOMPLETE", reason: "The prototype run is incomplete." }
  }
  // The owner's rule names 16 agents only for the baseline, so the prototype must pass at every level.
  return prototype.every(r => r.p95 <= P95_LIMIT_MS) && late(prototype) === 0
    ? { verdict: "GO", reason: "The baseline fails and the prototype passes." }
    : { verdict: "KILL", reason: "The prototype misses a target." }
}
