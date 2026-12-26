/**
 * The same suite, judge and candidates through today's gate and through a duel.
 * The agents and the judge are synthetic; no model is called.
 */

import { Baseline, CaseExecutor, Gate, Regression, Runner } from "@smthrs/evals"
import * as ScoreGate from "@smthrs/scorers/ScoreGate"
import { Effect } from "effect"
import * as Store from "./bench/store.ts"
import * as World from "./bench/World.ts"
import * as Duel from "./src/Duel.ts"

const world = World.graded(120)
const candidates = [["the same agent", 0], ["0.10 worse", -0.1], ["0.05 better", 0.05]] as const
const filename = Store.fresh()

const program = Effect.gen(function*() {
  for (const [version, difference] of candidates) {
    const set = World.withDrop(world, difference)
    const used = World.meter()
    const suite = yield* World.suite(set, version, used, 8)
    const agent = (side: World.Side) => World.executor(set, side, version, used)
    const batch = (side: World.Side) =>
      Runner.run(suite, { runId: side, at: "2026-01-01T00:00:00.000Z" }).pipe(
        Effect.provideService(CaseExecutor.CaseExecutor, agent(side))
      )
    console.log(`\n${version}`)

    const committed = yield* Baseline.fromRun(yield* batch("baseline"))
    const report = yield* Regression.compare(committed, yield* batch("candidate"))
    const graded = Gate.ciGrade(yield* Gate.check(report))
    console.log(`  today      exit ${graded.exitCode}, ${report.regressions.length} regressions, 120 scorer calls`)

    const options = {
      baseline: { version: "baseline", executor: agent("baseline") },
      candidate: { version, executor: agent("candidate") },
      margin: 0.05,
      maxDraws: 3000
    }
    for (const label of ["duel", "duel again"]) {
      const { draws, estimate, high, low, spent, verdict } = yield* Duel.run(suite, options)
      const { exitCode } = ScoreGate.grade(verdict)
      const range = `${estimate.toFixed(3)} (${low.toFixed(3)} to ${high.toFixed(3)})`
      const size = `${draws} draws, ${spent.scores} scorer calls`
      console.log(`  ${label.padEnd(10)} exit ${exitCode}, difference ${range}, ${size}`)
    }
  }
})

await Effect.runPromise(program.pipe(Effect.provide(Store.layer(filename))))
