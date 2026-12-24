import * as Schema from "effect/Schema"
import { researchFlow } from "./research.ts"

const Text = Schema.String.check(Schema.isPattern(/^(?=.*[\p{L}\p{N}])[^\p{Cc}\p{Zl}\p{Zp}]+$/u), Schema.isMaxLength(400))
const realDate = (value: string) => {
  const time = Date.parse(value + "T00:00:00Z")
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
}
const Day = Schema.String.check(Schema.isPattern(/^[1-9]\d{3}-\d{2}-\d{2}$/), Schema.makeFilter(value => realDate(value) || "Use a real calendar date."))
const Commitment = Schema.Struct({
  id: Text, action: Text, status: Schema.Literals(["open", "closed"]),
  owner: Schema.optional(Text), due: Schema.optional(Day)
})
export const Data = Schema.Struct({
  asOf: Day, commitments: Schema.Array(Commitment).check(Schema.isMinLength(1), Schema.isMaxLength(100))
})

type Reason = "duplicate-id" | "overdue" | "unowned" | "undated"
const key = (value: string) => value.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().replace(/\s+/g, " ").toLowerCase()
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const days = (from: string, to: string) => (Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000

/** Work due on `asOf` is on track. Records that share an ID are all unverified, whatever status they claim. */
export function assess({ asOf, commitments }: typeof Data.Type) {
  const seen = new Map<string, number>()
  for (const { id } of commitments) seen.set(key(id), (seen.get(key(id)) ?? 0) + 1)
  const items = commitments.map(({ id, action, status, owner, due }) => {
    const reasons: Reason[] = []
    const daysOverdue = status === "open" && due !== undefined && due < asOf ? days(due, asOf) : 0
    if (seen.get(key(id)) !== 1) reasons.push("duplicate-id")
    if (daysOverdue) reasons.push("overdue")
    if (status === "open" && owner === undefined) reasons.push("unowned")
    if (status === "open" && due === undefined) reasons.push("undated")
    const decision = reasons.includes("duplicate-id") ? "unverified" as const : status === "closed" ? "closed" as const
      : reasons.length ? "follow-up" as const : "on-track" as const
    return { id, action, owner: owner ?? null, due: due ?? null, daysOverdue, decision, reasons }
  }).sort((a, b) => order(a.due ?? "9999-99-99", b.due ?? "9999-99-99") || order(a.id, b.id) || order(a.action, b.action))
  const verified = items.filter(item => item.decision !== "unverified")
  return {
    decision: items.some(item => item.decision === "unverified") ? "unverified" as const
      : items.some(item => item.decision === "follow-up") ? "follow-up" as const : "on-track" as const,
    items,
    counts: {
      open: verified.filter(item => item.decision !== "closed").length,
      closed: verified.filter(item => item.decision === "closed").length,
      overdue: verified.filter(item => item.reasons.includes("overdue")).length,
      unowned: verified.filter(item => item.reasons.includes("unowned")).length,
      undated: verified.filter(item => item.reasons.includes("undated")).length,
      unverified: items.length - verified.length
    }
  }
}
export function evaluate(data: typeof Data.Type) {
  const { decision, items, counts } = assess(data)
  const next = { unverified: "Resolve duplicate IDs", "follow-up": "Follow up", "on-track": "On track" }[decision]
  const actions: Record<Reason, string> = {
    "duplicate-id": "duplicate ID, keep one record", overdue: "ask for a new date or completion",
    unowned: "assign an owner", undated: "set a due date"
  }
  return [next + " · as of " + data.asOf,
    [counts.open + " open", counts.closed + " closed", counts.overdue + " overdue", counts.unowned + " unowned", counts.undated + " undated",
      ...(counts.unverified ? [counts.unverified + " unverified"] : [])].join(" · "),
    ...items.filter(item => item.decision !== "closed").map(item => [
      item.id, item.action, item.owner ?? "No owner", item.due ? "due " + item.due : "No due date",
      ...(item.daysOverdue ? [item.daysOverdue + (item.daysOverdue === 1 ? " day overdue" : " days overdue")] : []),
      item.reasons.length ? "Next: " + item.reasons.map(reason => actions[reason]).join("; ") : "On track"
    ].join(" · "))].join("\n")
}
export const { flow, trigger, layer, run } = researchFlow("meeting-commitments", "Meeting commitment tracker", Data, evaluate)
export default flow
