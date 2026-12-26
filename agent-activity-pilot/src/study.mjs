/** The five-session plan and its scoring. A session is `complete` only when a person did all of it in real time. */
import { quizFor } from "./quiz.mjs"
import { TRACE_NAMES } from "./traces.mjs"

export const PARTICIPANTS = Object.freeze(["P1", "P2", "P3", "P4", "P5"])
export const SCHEMA = 1
/** Imagined thresholds, from the assignment. */
export const PASS_SCORE = 13
export const GO_GAIN = 2
export const KILL_GAIN = 1

/**
 * Six parts: three traces with one policy, then three with the other. Policy order, name set
 * and trace order alternate by participant. Five people can't balance two orders, so P5 repeats
 * P1's policy order.
 */
export function planFor(participant) {
  const at = PARTICIPANTS.indexOf(participant)
  if (at < 0) throw new Error(`Unknown participant ${participant}`)
  const policies = at % 2 === 0 ? ["basic", "grouped"] : ["grouped", "basic"]
  const forms = at % 4 < 2 ? ["A", "B"] : ["B", "A"]
  const traces = TRACE_NAMES.map((_, index) => TRACE_NAMES[(index + at) % TRACE_NAMES.length])
  return policies.flatMap((policy, block) => traces.map((trace) => ({ policy, trace, form: forms[block] })))
}

/** Why a session file can't count, or an empty list. Scores are always worked out again from the answers. */
export function problemsWith(session) {
  const out = []
  if (session?.schema !== SCHEMA) return ["not a session file"]
  if (!PARTICIPANTS.includes(session.participant)) return ["unknown participant"]
  if (session.automated !== false) out.push("driven by automation")
  if (session.speed !== 1) out.push("not run in real time")
  if (typeof session.screenReader !== "string" || session.screenReader.trim() === "") out.push("no screen reader named")
  const plan = planFor(session.participant)
  if (session.parts?.length !== plan.length) return [...out, "unfinished"]
  plan.forEach((part, index) => {
    const got = session.parts[index]
    if (["policy", "trace", "form"].some((field) => got[field] !== part[field])) out.push(`part ${index + 1} is out of plan`)
    else if (quizFor(part.trace, part.form).some(({ id }) => typeof got.answers?.[id] !== "string")) out.push(`part ${index + 1} has blank answers`)
  })
  return out
}

export function scoreSession(session) {
  const right = { basic: 0, grouped: 0 }
  let agentFocusMoves = 0
  for (const { policy, trace, form, answers, focus = [] } of session.parts) {
    right[policy] += quizFor(trace, form).filter(({ id, answer }) => answers[id] === answer).length
    if (policy === "grouped") agentFocusMoves += focus.filter(({ cause }) => cause === "agent").length
  }
  return { participant: session.participant, ...right, gain: right.grouped - right.basic, agentFocusMoves }
}

const mean = (list) => list.reduce((sum, value) => sum + value, 0) / list.length

/**
 * `NOT_RUN` until all five count. Go needs every person at 13 of 15 or better with the grouped
 * policy, a mean gain of 2 or more, and no focus moved by an agent. A mean gain of 1 or less is a kill.
 */
export function decide(sessions) {
  const refused = sessions.map((session) => ({ participant: session?.participant ?? null, problems: problemsWith(session) })).filter(({ problems }) => problems.length > 0)
  const counted = sessions.filter((session) => problemsWith(session).length === 0)
  const people = new Set(counted.map(({ participant }) => participant))
  if (people.size !== counted.length) throw new Error("Two session files name the same participant")
  const scores = counted.map(scoreSession)
  if (people.size < PARTICIPANTS.length) return { verdict: "NOT_RUN", counted: people.size, needed: PARTICIPANTS.length, scores, refused }
  const gain = mean(scores.map((score) => score.gain))
  const verdict = gain <= KILL_GAIN ? "KILL"
    : gain >= GO_GAIN && scores.every(({ grouped, agentFocusMoves }) => grouped >= PASS_SCORE && agentFocusMoves === 0) ? "GO"
    : "INCONCLUSIVE"
  return { verdict, counted: people.size, needed: PARTICIPANTS.length, meanGain: gain, scores, refused }
}
