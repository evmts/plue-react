import * as Schema from "effect/Schema"
import { researchFlow } from "./research.ts"

const Text = Schema.String.check(Schema.isMaxLength(200), Schema.isPattern(/^[^\s\p{C}](?:[^\p{C}\p{Zl}\p{Zp}]*[^\s\p{C}])?$/u))
const whole = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))
// Rates are basis points: 100 is 1%.
export const Data = Schema.Struct({
  canaryRevision: Text, controlRevision: Text, window: Text,
  slices: Schema.Array(Text).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
  minRequests: whole(100, 1000000000),
  budgets: Schema.Struct({
    maxErrorBps: whole(0, 10000), maxErrorIncreaseBps: whole(0, 10000),
    maxP95Ms: whole(1, 600000), maxP95IncreasePercent: whole(0, 1000)
  }),
  metrics: Schema.Array(Schema.Struct({
    slice: Text, role: Schema.Literals(["canary", "control"]), revision: Text, window: Text,
    requests: whole(0, 1000000000), errors: whole(0, 1000000000), p95Ms: whole(0, 600000)
  })).check(Schema.isMaxLength(40))
})
const percent = (errors: number, requests: number) => (errors / requests * 100).toFixed(2) + "%"

export function assess(data: typeof Data.Type) {
  const { budgets } = data
  const reasons: string[] = []
  if (data.canaryRevision === data.controlRevision) reasons.push("Canary and control name the same revision")
  if (new Set(data.slices).size !== data.slices.length) reasons.push("List each slice once")
  for (const slice of new Set(data.metrics.map(metric => metric.slice))) {
    if (!data.slices.includes(slice)) reasons.push(slice + " has metrics but is not a listed slice")
  }
  const slices = [...new Set(data.slices)].map(slice => {
    const problems: string[] = []
    const read = (role: "canary" | "control", revision: string) => {
      const found = data.metrics.filter(metric => metric.slice === slice && metric.role === role)
      const metric = found[0]
      if (!metric) {
        problems.push("missing " + role + " metrics")
        return undefined
      }
      const before = problems.length
      if (found.length > 1) problems.push(found.length + " " + role + " records; supply one")
      if (metric.revision !== revision) problems.push(role + " measured " + metric.revision + ", expected " + revision)
      if (metric.window !== data.window) problems.push(role + " window is " + metric.window + ", expected " + data.window)
      if (metric.errors > metric.requests) problems.push(role + " errors exceed requests")
      if (metric.requests < data.minRequests) problems.push(role + " has " + metric.requests + " of " + data.minRequests + " required requests")
      return problems.length === before ? metric : undefined
    }
    const canary = read("canary", data.canaryRevision)
    const control = read("control", data.controlRevision)
    if (canary && control) {
      // Exact integer comparisons; the products exceed the safe integer range.
      const [ce, cr, te, tr] = [canary.errors, canary.requests, control.errors, control.requests].map(BigInt) as [bigint, bigint, bigint, bigint]
      const scale = BigInt(10000)
      if (ce * scale > BigInt(budgets.maxErrorBps) * cr) {
        problems.push("error rate " + percent(canary.errors, canary.requests) + " exceeds " + budgets.maxErrorBps / 100 + "%")
      }
      if ((ce * tr - te * cr) * scale > BigInt(budgets.maxErrorIncreaseBps) * cr * tr) {
        problems.push("error rate rose from " + percent(control.errors, control.requests) + " to " + percent(canary.errors, canary.requests) +
          "; allowed increase is " + budgets.maxErrorIncreaseBps / 100 + " points")
      }
      if (canary.p95Ms > budgets.maxP95Ms) problems.push("p95 " + canary.p95Ms + " ms exceeds " + budgets.maxP95Ms + " ms")
      if (canary.p95Ms * 100 > control.p95Ms * (100 + budgets.maxP95IncreasePercent)) {
        problems.push("p95 rose from " + control.p95Ms + " to " + canary.p95Ms + " ms; allowed increase is " + budgets.maxP95IncreasePercent + "%")
      }
    }
    return { slice, healthy: problems.length === 0, reasons: problems, canary, control }
  })
  const healthy = reasons.length === 0 && slices.every(item => item.healthy)
  return { decision: healthy ? "healthy" as const : "blocked" as const, reasons, slices }
}

export function evaluate(data: typeof Data.Type) {
  const { decision, reasons, slices } = assess(data)
  return [
    (decision === "healthy" ? "Healthy" : "Blocked") + " · " + data.canaryRevision + " vs " + data.controlRevision + " · " + data.window,
    ...reasons.map(reason => "Evidence · " + reason),
    ...slices.map(item => item.canary && item.control && item.healthy
      ? item.slice + " · within budget · errors " + percent(item.canary.errors, item.canary.requests) + " vs " +
        percent(item.control.errors, item.control.requests) + " · p95 " + item.canary.p95Ms + " vs " + item.control.p95Ms + " ms"
      : item.slice + " · " + item.reasons.join("; ")),
    decision === "healthy" ? "Next: a person decides whether to promote." : "Next: keep the control serving, then fix or re-measure the canary."
  ].join("\n")
}

export const { flow, trigger, layer, run } = researchFlow("canary-health", "Canary health gate", Data, evaluate)
export default flow
