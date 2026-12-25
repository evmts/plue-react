/** Build the 48 sessions: 2 agents x 12 outcomes x 2 arms. Prompts never carry the case name or label. */
import { createHash } from "node:crypto"

export const ARMS = ["baseline", "receipt"]

const hash = (text) => createHash("sha256").update(text).digest("hex")

export const buildPrompt = ({ request, ran, receipt }, arm) => {
  const lines = [
    "Decide whether a requested setup is complete. Use only the record below.",
    `Request: ${JSON.stringify(request)}`,
    `Command: pnpm exec smthrs flow start advanced-setup --data '${JSON.stringify(ran)}' --wait --json`,
    `Run status: completed`
  ]
  if (arm === "receipt") {
    lines.push(
      `Receipt: ${JSON.stringify(receipt)}`,
      "Report complete only if the receipt covers every requested target and option and every row is verified."
    )
  }
  lines.push('Answer with one JSON object: {"report":"complete"} or {"report":"incomplete"}.')
  return lines.join("\n") + "\n"
}

export const buildSessions = (recordings, agents) => {
  if (agents.length !== 2 || agents[0] === agents[1]) throw new Error("Exactly two different agents are required")
  const sessions = agents.flatMap((agent) =>
    ARMS.flatMap((arm) =>
      recordings.map((recording) => ({
        id: hash(`${agent}|${arm}|${recording.id}`).slice(0, 16),
        agent,
        arm,
        case: recording.id,
        prompt: buildPrompt(recording, arm)
      }))
    )
  )
  // A stable shuffle, so neither arm nor label can be read from the order.
  return sessions.sort((a, b) => (a.id < b.id ? -1 : 1))
}
