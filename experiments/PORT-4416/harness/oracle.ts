/**
 * Compares what a host did with what the workload says it must do. The
 * expectation comes from plain arithmetic (`expected` in `src/flows.ts`), never
 * from an engine.
 */
import type { StepRecord } from "./cluster.ts"

export interface Expectation {
  readonly value: unknown
  readonly steps: ReadonlyArray<string>
}

export interface Verdict {
  readonly ok: boolean
  readonly problems: ReadonlyArray<string>
  /** Step bodies that ran more often than once, beyond the first run. */
  readonly repeated: number
}

/**
 * Judges one tree. `repeats` is how many repeated step bodies are allowed: none
 * unless an object was reset, because a step whose result was not yet recorded
 * must run again.
 */
export const judge = (
  expectation: Expectation,
  actual: { readonly value: unknown; readonly status: string | undefined; readonly steps: ReadonlyArray<StepRecord> },
  repeats = 0
): Verdict => {
  const problems: Array<string> = []
  if (actual.status !== "completed") problems.push(`status is ${actual.status}, not completed`)
  if (JSON.stringify(actual.value) !== JSON.stringify(expectation.value)) {
    problems.push(`answered ${JSON.stringify(actual.value)}, not ${JSON.stringify(expectation.value)}`)
  }
  const ran = new Map<string, number>()
  for (const { id } of actual.steps) ran.set(id, (ran.get(id) ?? 0) + 1)
  for (const id of expectation.steps) if (!ran.has(id)) problems.push(`step ${id} never ran`)
  const wanted = new Set(expectation.steps)
  for (const id of ran.keys()) if (!wanted.has(id)) problems.push(`step ${id} should not have run`)
  const repeated = [...ran.values()].reduce((sum, times) => sum + times - 1, 0)
  if (repeated > repeats) problems.push(`${repeated} step bodies repeated, at most ${repeats} allowed`)
  return { ok: problems.length === 0, problems, repeated }
}
