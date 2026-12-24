import * as Schema from "effect/Schema"
import { researchFlow } from "./research.ts"

const Text = Schema.String.check(Schema.isPattern(/^(?=.*[\p{L}\p{N}])[^\p{Cc}\p{Zl}\p{Zp}]+$/u), Schema.isMaxLength(400))
const realDate = (value: string) => {
  const time = Date.parse(value + "T00:00:00Z")
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
}
const Day = Schema.String.check(Schema.isPattern(/^[1-9]\d{3}-\d{2}-\d{2}$/), Schema.makeFilter(value => realDate(value) || "Use a real calendar date."))
// 100 deals at the maximum amount total 1e15 minor units, below Number.MAX_SAFE_INTEGER.
const Amount = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10000000000000 }))
const Deal = Schema.Struct({
  id: Text, name: Text, owner: Text, stage: Schema.Literals(["prospect", "qualified", "proposal", "commit", "won", "lost"]),
  amount: Amount, originalCloseDate: Day, closeDate: Day, lastActivity: Day, nextStep: Schema.NullOr(Text)
})
export const Data = Schema.Struct({
  asOf: Day, currency: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/)),
  staleAfterDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 365 })),
  deals: Schema.Array(Deal).check(Schema.isMinLength(1), Schema.isMaxLength(100))
})

type Code = "duplicate-id" | "future-activity" | "past-close" | "slipped" | "stale" | "no-next-step"
const key = (value: string) => value.normalize("NFKC").replace(/\p{Cf}/gu, "").trim().replace(/\s+/g, " ").toLowerCase()
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const days = (from: string, to: string) => (Date.parse(to + "T00:00:00Z") - Date.parse(from + "T00:00:00Z")) / 86400000
const span = (value: number) => value + (value === 1 ? " day" : " days")

/** Each at-risk deal counts once, however many reasons it has. Unverified deals stay out of every amount. */
export function assess({ asOf, staleAfterDays, deals }: typeof Data.Type) {
  const reviewed = deals.map(deal => {
    const open = deal.stage !== "won" && deal.stage !== "lost"
    const reasons: { code: Code, detail: string }[] = []
    const add = (code: Code, detail: string) => { reasons.push({ code, detail }) }
    if (deals.filter(other => key(other.id) === key(deal.id)).length > 1) add("duplicate-id", "deal ID is listed twice")
    if (deal.lastActivity > asOf) add("future-activity", "activity " + deal.lastActivity + " is after the snapshot")
    const unverified = reasons.length > 0
    if (open) {
      const idle = days(deal.lastActivity, asOf)
      if (deal.closeDate < asOf) add("past-close", "close date " + deal.closeDate + " passed " + span(days(deal.closeDate, asOf)) + " ago")
      if (deal.closeDate > deal.originalCloseDate) {
        add("slipped", "close date slipped " + span(days(deal.originalCloseDate, deal.closeDate)) + " from " + deal.originalCloseDate)
      }
      if (idle > staleAfterDays) add("stale", "no activity for " + span(idle) + ", limit " + staleAfterDays)
      if (deal.nextStep === null) add("no-next-step", "no next step")
    }
    const decision = unverified ? "unverified" as const : !open ? "closed" as const : reasons.length ? "at-risk" as const : "clear" as const
    return { id: deal.id, name: deal.name, owner: deal.owner, stage: deal.stage, amount: deal.amount, decision, reasons }
  }).sort((a, b) => b.amount - a.amount || order(a.id, b.id) || order(a.name, b.name))
  const amount = (...decisions: string[]) => reviewed.reduce((total, deal) => decisions.includes(deal.decision) ? total + deal.amount : total, 0)
  return {
    decision: reviewed.some(deal => deal.decision === "unverified") ? "unverified" as const
      : reviewed.some(deal => deal.decision === "at-risk") ? "at-risk" as const : "clear" as const,
    openAmount: amount("clear", "at-risk"), atRiskAmount: amount("at-risk"), deals: reviewed
  }
}
export function evaluate(data: typeof Data.Type) {
  const { decision, openAmount, atRiskAmount, deals } = assess(data)
  const listed = (kind: string) => deals.filter(deal => deal.decision === kind)
  const line = (label: string, deal: typeof deals[number]) =>
    [label, deal.id, deal.name, deal.owner, deal.amount + " " + data.currency, deal.reasons.map(reason => reason.detail).join("; ")].join(" · ")
  const unverified = listed("unverified"), risky = listed("at-risk")
  return [{ unverified: "Fix the snapshot", "at-risk": "Review at-risk deals", clear: "No risks found" }[decision] + " · as of " + data.asOf,
    "At risk: " + atRiskAmount + " of " + openAmount + " " + data.currency + " minor units open · " + risky.length + " of " +
      (risky.length + listed("clear").length) + " open deals",
    ...(unverified.length ? [unverified.length + " unverified " + (unverified.length === 1 ? "record" : "records") + " left out of the amounts"] : []),
    ...unverified.map(deal => line("Unverified", deal)), ...risky.map(deal => line("At risk", deal))].join("\n")
}
export const { flow, trigger, layer, run } = researchFlow("forecast-risk", "Sales forecast risk review", Data, evaluate)
export default flow
