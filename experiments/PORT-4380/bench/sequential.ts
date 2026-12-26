/** The session on the same draws, without the Runner around it. `test/decide.test.ts` checks both paths agree. */
import { type Batch, commit, open, type Options, type Outcome, plan, type State } from "../src/session.ts"
import { settled, type World } from "./worlds.ts"

export const outcomeOf = (world: World, seed: number) => {
  const nextRuns = world.next.map(() => 0)
  const oldRuns = world.next.map(() => 0)
  return (planned: { readonly case: number; readonly both: boolean }): Outcome => {
    const next = settled(world, seed, "next", planned.case, nextRuns[planned.case]!++)
    if (next.answer === "right" && !planned.both) return { next: 1, runs: next.runs }
    const old = settled(world, seed, "old", planned.case, oldRuns[planned.case]!++)
    return {
      next: next.answer === "right" ? 1 : 0,
      old: old.answer === "right" ? 1 : 0,
      faulted: next.answer === "error" && old.answer === "error",
      runs: next.runs + old.runs
    }
  }
}

export const sequential = (world: World, seed: number, options: Partial<Options> = {}, onBatch?: (batch: Batch, outcomes: ReadonlyArray<Outcome>) => void): State => {
  const state = open({ cases: world.next.map((_, index) => `case-${String(index).padStart(2, "0")}`), ...options })
  const outcome = outcomeOf(world, seed)
  for (let batch = plan(state); batch !== undefined; batch = plan(state)) {
    const outcomes = batch.trials.map(outcome)
    commit(state, batch, outcomes)
    onBatch?.(batch, outcomes)
  }
  return state
}
