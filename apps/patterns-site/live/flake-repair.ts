import * as Schema from "effect/Schema"
import { researchFlow } from "./research.ts"

const Text = Schema.String.check(Schema.isMaxLength(200), Schema.isPattern(/^[^\s\p{C}](?:[^\p{C}\p{Zl}\p{Zp}]*[^\s\p{C}])?$/u))
const whole = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))
// A session is one fresh process or CI job. Attempts after the first are retries.
export const Data = Schema.Struct({
  test: Text, environment: Text, flakyRevision: Text, candidateRevision: Text, minRuns: whole(10, 200),
  runs: Schema.Array(Schema.Struct({
    runId: Text, session: Text, attempt: whole(1, 100), test: Text, environment: Text, revision: Text,
    result: Schema.Literals(["passed", "failed", "skipped", "cancelled"])
  })).check(Schema.isMaxLength(200))
})

export function assess(data: typeof Data.Type) {
  const reasons: string[] = []
  const { runs } = data
  const list = (label: string, found: readonly { runId: string }[]) => {
    if (found.length) reasons.push(label + ": " + [...new Set(found.map(run => run.runId))].join(", "))
  }
  if (data.flakyRevision === data.candidateRevision) reasons.push("Candidate is the known flaky revision")
  list("Wrong test", runs.filter(run => run.test !== data.test))
  list("Wrong environment", runs.filter(run => run.environment !== data.environment))
  list("Wrong revision", runs.filter(run => run.revision !== data.candidateRevision))
  list("Duplicate run ID", runs.filter(run => runs.filter(other => other.runId === run.runId).length > 1))
  list("Shared session", runs.filter(run => runs.filter(other => other.session === run.session).length > 1))
  list("Retry, not an independent run", runs.filter(run => run.attempt !== 1))
  for (const result of ["failed", "skipped", "cancelled"] as const) {
    list(result[0]!.toUpperCase() + result.slice(1), runs.filter(run => run.result === result))
  }
  const passed = new Set(runs.filter(run => run.result === "passed" && run.attempt === 1 && run.test === data.test &&
    run.environment === data.environment && run.revision === data.candidateRevision).map(run => run.session)).size
  if (passed < data.minRuns) reasons.push(passed + " of " + data.minRuns + " required independent passes")
  return { decision: reasons.length ? "not-validated" as const : "validated" as const, passed, reasons }
}

export function evaluate(data: typeof Data.Type) {
  const { decision, passed, reasons } = assess(data)
  const validated = decision === "validated"
  // Chance that a test still failing 1 run in 10 would pass every run here.
  const missed = 0.9 ** passed * 100
  return [
    (validated ? "Repair evidence complete" : "Not validated") + " · " + data.test + " · " + data.environment + " · " + data.candidateRevision,
    ...(validated ? [
      passed + " independent runs passed; " + data.minRuns + " required.",
      "Limit: a test that still fails 1 run in 10 passes all " + passed + " independent runs " +
        (missed < 0.1 ? "less than 0.1" : "about " + missed.toFixed(1)) + "% of the time. This is evidence, not proof.",
      "Next: a person reviews the repair before lifting any quarantine."
    ] : [...reasons, "Next: fix the evidence or the test, then rerun in fresh sessions."])
  ].join("\n")
}

export const { flow, trigger, layer, run } = researchFlow("flake-repair", "Flaky test repair validation", Data, evaluate)
export default flow
