/**
 * Wall-clock time through the real stack: `Runner.run` and `Duel.run` with the
 * same suite, the same `Rubric` scorer and the same number of agent runs in
 * flight. An agent run sleeps 40 ms and a judge call 10 ms in place of a model.
 */

import { CaseExecutor, Runner } from "@smthrs/evals"
import { Effect } from "effect"
import { cpus, loadavg } from "node:os"
import * as Duel from "../src/Duel.ts"
import * as Methods from "./methods.ts"
import * as Store from "./store.ts"
import * as World from "./World.ts"

const repeats = Number(process.argv[2] ?? 7)
const inFlight = 16
const world = World.graded(120)

const batch = (seed: string, side: World.Side, set: World.World, trials: number, used: World.Meter) =>
  World.suite(set, `${seed}/${side}`, used, inFlight).pipe(
    Effect.flatMap((suite) => Runner.run(suite, { runId: seed, at: "2026-01-01T00:00:00.000Z", trials })),
    Effect.provideService(CaseExecutor.CaseExecutor, World.executor(set, side, seed, used))
  )

const methods = {
  "today": (seed: string, set: World.World, used: World.Meter) => batch(seed, "candidate", set, 1, used),
  "fixed size, 3 trials": (seed: string, set: World.World, used: World.Meter) =>
    Effect.andThen(batch(seed, "baseline", set, 3, used), batch(seed, "candidate", set, 3, used)),
  "duel": (seed: string, set: World.World, used: World.Meter) =>
    World.suite(set, seed, used).pipe(
      Effect.flatMap((suite) =>
        Duel.run(suite, {
          baseline: { version: "baseline", executor: World.executor(set, "baseline", seed, used) },
          candidate: { version: seed, executor: World.executor(set, "candidate", seed, used) },
          margin: Methods.plan.margin,
          maxDraws: 3000,
          // A draw runs two agents.
          concurrency: inFlight / 2
        })
      ),
      Effect.provide(Store.layer(Store.fresh()))
    )
}

const middle = (values: ReadonlyArray<number>): number => [...values].sort((a, b) => a - b)[values.length >> 1]!
const range = (values: ReadonlyArray<number>): string =>
  `${Math.round(Math.min(...values))} to ${Math.round(Math.max(...values))}`

console.log("candidate            method                 median ms (range)        scorer calls  agent runs")
for (const [label, target] of [["equal", 0], ["worse by 0.1", -0.1]] as const) {
  const set = World.withDrop(world, target)
  const seen = Object.fromEntries(Object.keys(methods).map((name) => [name, [] as Array<World.Meter & { ms: number }>]))
  for (let repeat = 0; repeat < repeats; repeat++) {
    // One of each per round, so that machine noise falls on all of them.
    for (const [name, method] of Object.entries(methods)) {
      const used = World.meter(40, 10)
      const start = performance.now()
      await Effect.runPromise(method(`${label}/${repeat}`, set, used) as Effect.Effect<unknown, unknown>)
      seen[name]!.push({ ...used, ms: performance.now() - start })
    }
  }
  for (const [name, runs] of Object.entries(seen)) {
    const times = runs.map((run) => run.ms)
    console.log(
      `${label.padEnd(20)} ${name.padEnd(22)} ${`${Math.round(middle(times))} (${range(times)})`.padEnd(24)} ${
        String(middle(runs.map((run) => run.scores))).padEnd(13)
      } ${middle(runs.map((run) => run.executions))}`
    )
  }
}
const machine = `${cpus().length} x ${cpus()[0]?.model}, Node ${process.version}`
console.log(`\n${repeats} rounds, ${machine}, load ${loadavg()[0]!.toFixed(2)}`)
