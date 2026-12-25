/** The package as it ships: record a baseline, run again, compare, gate. The CLI passes no tolerances, so neither does this. */
import { Effect, Layer } from "effect"
import { Baseline, CaseExecutor, Gate, Regression, Runner, type Suite } from "../../../packages/smithers/agent/evals/src/index.ts"
import { agent } from "../demo/fake.ts"
import { answer, type Arm, type World } from "./worlds.ts"

const at = "2026-01-01T00:00:00.000Z"
const run = (suite: Suite.Suite, world: World, seed: number, arm: Arm, trials: number, from = 0) =>
  Runner.run(suite, { runId: `${arm}-${from}`, at, trials }).pipe(
    Effect.provide(Layer.succeed(CaseExecutor.CaseExecutor)(agent((name, nth) => answer(world, seed, arm, Number(name.slice(5)), nth + from))))
  )

/** `reruns`: how many times a red or undecided result is tried again, which is what a red that may be noise invites. */
export const original = (suite: Suite.Suite, world: World, seed: number, trials: number, reruns = 0) =>
  Effect.gen(function*() {
    let kept: Baseline.Baseline | undefined
    let best = -1
    for (let recording = 0; recording < world.recordings; recording++) {
      const recorded = yield* run(suite, world, seed, "recorded", trials, recording * trials)
      const baseline = yield* Baseline.fromRun(recorded)
      const total = baseline.records.reduce((sum, record) => sum + record.score, 0)
      if (total > best) [kept, best] = [baseline, total]
    }
    const committed = yield* Baseline.load(Baseline.write(kept!))
    for (let attempt = 0;; attempt++) {
      const result = yield* run(suite, world, seed, "next", trials, attempt * trials)
      const { exitCode } = Gate.ciGrade(yield* Gate.check(yield* Regression.compare(committed, result)))
      if (exitCode === 0 || attempt === reruns) return { exit: exitCode, runs: (attempt + 1) * trials * suite.cases.length }
    }
  })
