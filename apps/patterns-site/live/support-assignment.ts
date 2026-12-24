import * as Schema from "effect/Schema"
import { researchFlow } from "./research.ts"

const Text = Schema.String.check(Schema.isPattern(/^(?=.*[\p{L}\p{N}])[^\p{Cc}\p{Zl}\p{Zp}]+$/u), Schema.isMaxLength(400))
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000 }))
const Agent = Schema.Struct({
  id: Text, available: Schema.Boolean, load: Count, capacity: Count,
  skills: Schema.Array(Text).check(Schema.isMinLength(1), Schema.isMaxLength(30))
})
const Request = Schema.Struct({ id: Text, skill: Text, priority: Schema.Literals(["urgent", "normal", "low"]) })
export const Data = Schema.Struct({
  agents: Schema.Array(Agent).check(Schema.isMaxLength(100)),
  requests: Schema.Array(Request).check(Schema.isMinLength(1), Schema.isMaxLength(100))
})

type Reason = "assigned" | "duplicate-request" | "ambiguous-agent" | "no-skill" | "unavailable" | "no-capacity"
const key = (value: string) => value.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().replace(/\s+/g, " ").toLowerCase()
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const count = (values: readonly string[]) => {
  const totals = new Map<string, number>()
  for (const value of values) totals.set(value, (totals.get(value) ?? 0) + 1)
  return totals
}

/**
 * Requests route by priority, then supplied order. Each goes to the lowest load/capacity ratio;
 * ties go to the agent with fewer skills, then the lower ID. Capacity carries across the batch.
 */
export function assess({ agents, requests }: typeof Data.Type) {
  const agentIds = count(agents.map(agent => key(agent.id)))
  const requestIds = count(requests.map(request => key(request.id)))
  const pool = agents.map(agent => ({
    id: agent.id, key: key(agent.id), skills: new Set(agent.skills.map(key)), available: agent.available,
    capacity: agent.capacity, startingLoad: agent.load, load: agent.load, ambiguous: agentIds.get(key(agent.id)) !== 1
  }))
  const rank = { urgent: 0, normal: 1, low: 2 }
  const queue = requests.map((request, index) => ({ request, index }))
    .sort((a, b) => rank[a.request.priority] - rank[b.request.priority] || a.index - b.index)
  const assignments = queue.map(({ request }) => {
    const { id, skill, priority } = request
    const escalate = (reason: Reason) => ({ request: id, skill, priority, decision: "escalate" as const, agent: null, reason })
    if (requestIds.get(key(id)) !== 1) return escalate("duplicate-request")
    const skilled = pool.filter(agent => agent.skills.has(key(skill)))
    if (!skilled.length) return escalate("no-skill")
    const known = skilled.filter(agent => !agent.ambiguous)
    if (!known.length) return escalate("ambiguous-agent")
    const present = known.filter(agent => agent.available)
    if (!present.length) return escalate("unavailable")
    const [chosen] = present.filter(agent => agent.load < agent.capacity).sort((a, b) =>
      a.load * b.capacity - b.load * a.capacity || a.skills.size - b.skills.size || order(a.key, b.key))
    if (!chosen) return escalate("no-capacity")
    chosen.load++
    return { request: id, skill, priority, decision: "assign" as const, agent: chosen.id, reason: "assigned" as Reason }
  })
  return {
    decision: assignments.every(item => item.decision === "assign") ? "assigned" as const : "escalate" as const,
    assignments,
    agents: pool.map(({ id, startingLoad, load, capacity, ambiguous }) =>
      ({ id, startingLoad, load, capacity, assigned: load - startingLoad, ambiguous }))
  }
}
export function evaluate(data: typeof Data.Type) {
  const { assignments, agents } = assess(data)
  const assigned = assignments.filter(item => item.decision === "assign")
  const next: Record<Reason, string> = {
    assigned: "", "duplicate-request": "Duplicate request ID · merge the records",
    "ambiguous-agent": "Duplicate agent ID · keep one agent record", "no-skill": "No agent has this skill · find a specialist",
    unavailable: "Skilled agents are unavailable · arrange cover", "no-capacity": "Skilled agents are full · free capacity"
  }
  return [assigned.length + " of " + assignments.length + " requests assigned",
    ...assignments.filter(item => item.decision === "escalate")
      .map(item => ["Escalate", item.request, item.skill, item.priority, next[item.reason]].join(" · ")),
    ...assigned.map(item => ["Assign", item.request, item.skill, item.priority, item.agent].join(" · ")),
    ...agents.filter(agent => agent.assigned).map(agent => agent.id + " · load " + agent.startingLoad + " to " + agent.load + " of " + agent.capacity)
  ].join("\n")
}
export const { flow, trigger, layer, run } = researchFlow("support-assignment", "Support request assignment", Data, evaluate)
export default flow
