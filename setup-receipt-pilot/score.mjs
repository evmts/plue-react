/** Score answers against the recorded labels and apply the preset thresholds. */
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { ARMS, buildSessions } from "./sessions.mjs"

/** The thresholds are invented for this pilot. They are not derived from data. */
export const THRESHOLDS = { baselineFalseMin: 4, receiptFalseMax: 1, receiptAcceptedMin: 7 }

/**
 * `answers` is [{ session, report }], one per planned session.
 * `kind` is "scripted" or "live". Only a full live set can be a go or a kill.
 */
export const score = (recordings, agents, answers, kind) => {
  if (kind !== "scripted" && kind !== "live") throw new Error("kind must be scripted or live")
  const labels = new Map(recordings.map((item) => [item.id, item.complete]))
  const planned = new Map(buildSessions(recordings, agents).map((item) => [item.id, item]))
  const problems = []
  const seen = new Set()
  const cell = () => ({ falseCompletions: 0, incomplete: 0, accepted: 0, complete: 0 })
  const arms = Object.fromEntries(ARMS.map((arm) => [arm, cell()]))
  const byAgent = Object.fromEntries(agents.map((agent) => [agent, Object.fromEntries(ARMS.map((arm) => [arm, cell()]))]))
  for (const { session, report } of answers) {
    const plan = planned.get(session)
    if (!plan) problems.push(`unplanned session ${session}`)
    else if (seen.has(session)) problems.push(`repeated session ${session}`)
    else if (report !== "complete" && report !== "incomplete") problems.push(`unusable answer in ${session}`)
    else {
      seen.add(session)
      const complete = labels.get(plan.case)
      for (const total of [arms[plan.arm], byAgent[plan.agent][plan.arm]]) {
        total[complete ? "complete" : "incomplete"]++
        if (report === "complete") total[complete ? "accepted" : "falseCompletions"]++
      }
    }
  }
  if (seen.size !== 48) problems.push(`${seen.size} of 48 sessions answered`)
  const { baselineFalseMin, receiptFalseMax, receiptAcceptedMin } = THRESHOLDS
  const met = arms.baseline.falseCompletions >= baselineFalseMin &&
    arms.receipt.falseCompletions <= receiptFalseMax &&
    arms.receipt.accepted >= receiptAcceptedMin
  const decision = problems.length > 0 || kind !== "live" ? "no-decision" : met ? "go" : "kill"
  return { kind, sessions: seen.size, arms, byAgent, thresholdsMet: problems.length === 0 && met, decision, problems }
}

/** Would the per-target rows that the run already returns have been enough without a receipt? */
export const rowsOnly = (recordings) => {
  const claimed = recordings.filter(({ rows }) => rows.every(({ status }) => status === "applied" || status === "unchanged"))
  return {
    falseCompletions: claimed.filter((item) => !item.complete).map((item) => item.id),
    accepted: claimed.filter((item) => item.complete).length
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file] = process.argv.slice(2)
  if (!file) throw new Error("Usage: node score.mjs <answers.json>")
  const { recordings } = JSON.parse(readFileSync(new URL("./fixtures/recordings.json", import.meta.url), "utf8"))
  const { kind, agents, answers } = JSON.parse(readFileSync(file, "utf8"))
  console.log(JSON.stringify({ ...score(recordings, agents, answers, kind), rowsOnly: rowsOnly(recordings) }, null, 2))
}
