/** node bench/compare.ts [seeds]: every contender on every world. Prints red / green / cannot tell, and agent runs. */
import { Effect } from "effect"
import { suiteOf } from "../demo/fake.ts"
import { verdict } from "../src/session.ts"
import { committed, fresh } from "./improved.ts"
import { original } from "./original.ts"
import { sequential } from "./sequential.ts"
import { names, type World, worlds } from "./worlds.ts"

const seeds = Number(process.argv[2] ?? 1000)
const suite = await Effect.runPromise(suiteOf("bench", names))
type Contender = (world: World, seed: number) => Promise<{ readonly exit: 0 | 1 | 5; readonly runs: number }>
const contenders: Readonly<Record<string, Contender>> = {
  "original, 1 trial": (world, seed) => Effect.runPromise(original(suite, world, seed, 1)),
  "original, 1 trial, up to 4 reruns": (world, seed) => Effect.runPromise(original(suite, world, seed, 1, 4)),
  "original, 3 trials": (world, seed) => Effect.runPromise(original(suite, world, seed, 3)),
  "improved, committed baseline": async (world, seed) => committed(world, seed),
  "improved, fresh control": async (world, seed) => fresh(world, seed),
  "sequential": async (world, seed) => {
    const state = sequential(world, seed)
    const result = verdict(state).verdict
    return { exit: result === "BLOCK" ? 1 : result === "SHIP" ? 0 : 5, runs: state.runs }
  }
}
const percent = (count: number): string => `${(100 * count / seeds).toFixed(1)}%`.padStart(6)
console.log(`${seeds} seeds, ${names.length} cases. Agent runs leave out recording a baseline.`)
for (const world of worlds) {
  console.log(`\n${world.name} (truth: ${world.truth})`)
  for (const [name, contender] of Object.entries(contenders)) {
    const exits = { 0: 0, 1: 0, 5: 0 }
    const runs: Array<number> = []
    for (let seed = 0; seed < seeds; seed++) {
      const result = await contender(world, seed)
      exits[result.exit]++
      runs.push(result.runs)
    }
    runs.sort((left, right) => left - right)
    const at = (share: number) => String(runs[Math.floor(share * (seeds - 1))]).padStart(4)
    console.log(`  ${name.padEnd(34)} red ${percent(exits[1])}  green ${percent(exits[0])}  cannot tell ${percent(exits[5])}  runs ${at(0.5)} (p90 ${at(0.9)})`)
  }
}
