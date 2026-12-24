import * as Schema from "effect/Schema"
import { researchFlow } from "./research.ts"

const Text = Schema.String.check(Schema.isMaxLength(200), Schema.isPattern(/^[^\s\p{C}](?:[^\p{C}\p{Zl}\p{Zp}]*[^\s\p{C}])?$/u))
const Run = Schema.Struct({
  runId: Text, test: Text, environment: Text, revision: Text,
  result: Schema.Literals(["passed", "failed", "skipped", "cancelled"])
})
export const Data = Schema.Struct({
  asOf: Text,
  maxDays: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
  runs: Schema.Array(Run).check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  requests: Schema.Array(Schema.Struct({
    test: Text, environment: Text, revision: Text, owner: Schema.optional(Text), expires: Schema.optional(Text)
  })).check(Schema.isMaxLength(20))
})
const day = (value: string | undefined) => {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  const time = Date.parse(value + "T00:00:00Z")
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time / 86400000 : undefined
}
const blanket = (test: string) => /^(all|any|\.[*+])$|[*]{2}|(^|[\s/:.])[*]$/i.test(test)
const nobody = (owner: string) => /^(none|nobody|unknown|unassigned|tbd|todo|n\/?a|[^\p{L}\p{N}]+)$/iu.test(owner)
const scope = (item: { test: string, environment: string, revision: string }) =>
  JSON.stringify([item.test, item.environment, item.revision])

export function assess(data: typeof Data.Type) {
  const today = day(data.asOf)
  const idCounts = new Map<string, number>()
  for (const run of data.runs) idCounts.set(run.runId, (idCounts.get(run.runId) ?? 0) + 1)
  const tally = (key: string) => {
    const runs = data.runs.filter(run => scope(run) === key)
    return {
      runs,
      passed: runs.filter(run => run.result === "passed").length,
      failed: runs.filter(run => run.result === "failed").length,
      duplicates: [...new Set(runs.filter(run => idCounts.get(run.runId)! > 1).map(run => run.runId))]
    }
  }
  const requests = data.requests.map(request => {
    const { runs, passed, failed, duplicates } = tally(scope(request))
    const expiry = day(request.expires)
    const reasons: string[] = []
    if (blanket(request.test)) reasons.push("Name one exact test, not a pattern")
    if (data.requests.filter(other => scope(other) === scope(request)).length > 1) reasons.push("Keep one request for this test")
    if (duplicates.length) reasons.push("Resolve duplicate run IDs: " + duplicates.join(", "))
    if (!runs.length) reasons.push("No runs match this test, environment and revision")
    else if (!failed) reasons.push("No failure recorded; nothing to quarantine")
    else if (!passed) reasons.push("Never passed here; fix the failure instead of quarantining it")
    if (!request.owner || nobody(request.owner)) reasons.push("Name an owner")
    if (today === undefined) reasons.push("Set asOf to a real YYYY-MM-DD date")
    if (expiry === undefined) reasons.push("Set expires to a real YYYY-MM-DD date")
    else if (today !== undefined && expiry <= today) reasons.push("Expiry must be after " + data.asOf)
    else if (today !== undefined && expiry > today + data.maxDays) reasons.push("Expiry exceeds the " + data.maxDays + "-day limit")
    return {
      ...request, passed, failed, reasons,
      decision: reasons.length ? "rejected" as const : "proposed" as const
    }
  })
  const requested = new Set(data.requests.map(scope))
  const unrequested = [...new Set(data.runs.map(scope))].filter(key => !requested.has(key)).flatMap(key => {
    const { runs, passed, failed, duplicates } = tally(key)
    const { test, environment, revision } = runs[0]!
    return passed && failed && !duplicates.length ? [{ test, environment, revision, passed, failed }] : []
  })
  const proposed = requests.filter(request => request.decision === "proposed").length
  return { decision: proposed ? "propose" as const : "hold" as const, proposed, requests, unrequested }
}

export function evaluate(data: typeof Data.Type) {
  const { proposed, requests, unrequested } = assess(data)
  const where = (item: { test: string, environment: string, revision: string }) =>
    [item.test, item.environment, item.revision].join(" · ")
  const counts = (item: { passed: number, failed: number }) => item.passed + " passed, " + item.failed + " failed"
  return [
    proposed ? "Proposed " + proposed + " of " + requests.length + " quarantines for review" : "Hold · no quarantine proposed",
    ...requests.map(item => item.decision === "proposed"
      ? "Quarantine until " + item.expires + " · " + where(item) + " · " + counts(item) + " · Owner: " + item.owner
      : "Rejected · " + where(item) + " · " + item.reasons.join("; ")),
    ...unrequested.map(item => "Also mixed · " + where(item) + " · " + counts(item) + " · Assign an owner and expiry"),
    "Every other test keeps blocking."
  ].join("\n")
}

export const { flow, trigger, layer, run } = researchFlow("flake-quarantine", "Flaky test quarantine", Data, evaluate)
export default flow
