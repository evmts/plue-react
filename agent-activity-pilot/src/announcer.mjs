/**
 * What a screen reader is told, and when. Pure: the caller passes the clock and events,
 * and puts what comes back in a live region. No policy here can touch focus.
 *
 * An announcement is `{ level, text, ids }`: `assertive` interrupts, `polite` waits its
 * turn, and `ids` are the events it tells.
 */
import { isCritical } from "./traces.mjs"

/** Hold a failure or approval request this long, so ones that land together are told together. */
export const CRITICAL_BATCH_MS = 400
/** Tell everything else at most this often. */
export const DIGEST_MS = 30_000

/** A rough reading time: 180 words a minute, plus half a second. An estimate, not a measurement. */
export const speechMs = (text) => 500 + text.split(/\s+/).filter(Boolean).length * (60_000 / 180)

const sentence = (event) =>
  event.kind === "failed" ? `${event.agent} failed: ${event.text}.`
    : event.kind === "needs_you" ? `${event.agent} needs you: approve ${event.text}?`
    : event.kind === "started" ? `${event.agent} working.`
    : event.kind === "done" ? `${event.agent} done.`
    : event.kind === "resolved" ? `${event.agent} approved.`
    : `${event.agent} working: ${event.text}.`

const once = () => {
  const seen = new Set()
  return (event) => !seen.has(event.id) && seen.add(event.id) !== undefined
}

/** The baseline: one status region that says every event as it lands. */
export function basicPolicy() {
  const fresh = once()
  return {
    push: (event) => fresh(event) ? [{ level: "polite", text: sentence(event), ids: [event.id] }] : [],
    dueAt: () => undefined,
    flush: () => [],
  }
}

/** An ablation: drops progress and groups nothing. It shows how much of the fall is only that. */
export function noProgressPolicy() {
  const basic = basicPolicy()
  return { ...basic, push: (event) => event.kind === "progress" ? [] : basic.push(event) }
}

/**
 * The grouped policy.
 *
 * - A failure or approval request is told within `criticalBatchMs` of landing. The wait is
 *   counted from the first one held and never extended, so a stream of them can't starve it.
 *   Every one is named: a critical group is never cut to a count.
 * - It interrupts, unless the last critical group is probably still being read; then it
 *   queues, because a second interruption would cut the first failure off.
 * - Starts, finishes and answers are told as one sentence per `digestMs`, latest state per
 *   agent. Progress alone is never told; the visible toasts still show it.
 */
export function groupedPolicy({ criticalBatchMs = CRITICAL_BATCH_MS, digestMs = DIGEST_MS } = {}) {
  const fresh = once()
  let critical = []
  let criticalDue
  let routine = new Map()
  let digestDue
  let readingUntil = Number.NEGATIVE_INFINITY

  const flush = (now) => {
    const out = []
    if (criticalDue !== undefined && now >= criticalDue) {
      const text = critical.map(sentence).join(" ")
      out.push({ level: now < readingUntil ? "polite" : "assertive", text, ids: critical.map(({ id }) => id) })
      readingUntil = Math.max(now, readingUntil) + speechMs(text)
      critical = []
      criticalDue = undefined
    }
    if (digestDue !== undefined && now >= digestDue) {
      const last = [...routine.values()]
      const names = (kind) => last.filter((event) => event.kind === kind).map(({ agent }) => agent).join(", ")
      const text = [["Done", "done"], ["Approved", "resolved"], ["Working", "started"]]
        .filter(([, kind]) => names(kind) !== "")
        .map(([word, kind]) => `${word}: ${names(kind)}.`)
        .join(" ")
      if (text !== "") out.push({ level: "polite", text, ids: last.map(({ id }) => id) })
      routine = new Map()
      digestDue = undefined
    }
    return out
  }

  return {
    push(event, now) {
      // Anything already due goes first, so a late timer can't hold a failure behind a new event.
      const out = flush(now)
      if (!fresh(event) || event.kind === "progress") return out
      if (isCritical(event)) {
        critical.push(event)
        criticalDue ??= now + criticalBatchMs
        // Its failure or question replaces what the digest was going to say about it.
        routine.delete(event.agent)
      } else {
        routine.delete(event.agent)
        routine.set(event.agent, event)
        digestDue ??= now + digestMs
      }
      return out
    },
    /** When to call `flush` next, or undefined when nothing is held. */
    dueAt: () => {
      const due = Math.min(criticalDue ?? Infinity, digestDue ?? Infinity)
      return due === Infinity ? undefined : due
    },
    flush,
  }
}

export const POLICIES = Object.freeze({ basic: basicPolicy, noProgress: noProgressPolicy, grouped: groupedPolicy })

/** Runs a whole trace through a policy on a simulated clock. */
export function simulate(events, policy, endMs) {
  const told = []
  const at = (now, list) => list.forEach((entry) => told.push({ ...entry, at: now }))
  const drain = (limit) => {
    for (let due = policy.dueAt(); due !== undefined && due <= limit; due = policy.dueAt()) at(due, policy.flush(due))
  }
  for (const event of events) {
    drain(event.t)
    at(event.t, policy.push(event, event.t))
  }
  drain(endMs)
  return told
}
