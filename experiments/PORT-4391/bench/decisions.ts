/** How often each method is right, and what it costs. Prints a table and can write JSON. */

import { writeFileSync } from "node:fs"
import { cpus, loadavg } from "node:os"
import { Random } from "../src/Random.ts"
import * as Methods from "./methods.ts"
import * as World from "./World.ts"

const repeats = Number(process.argv[2] ?? 400)
const output = process.argv[3]
const { margin } = Methods.plan

const graded = World.graded(120)
const binary = World.binary(120)
const noisy = World.graded(120, { name: "graded, twice the noise", runNoise: 0.24, judgeNoise: 0.3 })
const steady = World.graded(120, { name: "graded, no noise", runNoise: 0, judgeNoise: 0 })
const flaky = World.graded(120, { name: "graded, 1% of replies unusable", judgeFailure: 0.01 })
const broken = World.graded(120, { name: "graded, bad answers break the judge", unusableBelow: 0.4 })
const large = World.graded(5000, { name: "graded, 5,000 cases" })
/** The whole drop falls on one case in ten. */
const few = World.graded(120, {
  name: "graded, one case in ten collapses",
  weights: graded.cases.map((_, index) => index % 10 === 0 ? 10 : 0)
})
/** One case goes from its usual score to the lowest one. */
const single = World.graded(120, {
  name: "graded, no noise, one case collapses",
  runNoise: 0,
  judgeNoise: 0,
  weights: graded.cases.map((_, index) => index === 0 ? 1 : 0),
  drop: 1
})

const scenarios = [
  ...[0, -margin, -2 * margin, margin].map((target) => World.withDrop(graded, target)),
  ...[0, -margin, -2 * margin].map((target) => World.withDrop(binary, target)),
  ...[noisy, flaky, broken, large].flatMap((world) => [0, -margin].map((target) => World.withDrop(world, target))),
  World.withDrop(few, -margin),
  World.withDrop(steady, 0),
  single
]

const duels = { "duel, 360 draws": 360, "duel, 3,000 draws": 3000 }

const quantile = (sorted: ReadonlyArray<number>, at: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * at))]!

const started = performance.now()
const rows = scenarios.flatMap((world) => {
  const truth = Number(World.difference(world).toFixed(4))
  // Large batches are slow and nearly noiseless, so they need fewer repeats.
  const count = world.cases.length > 1000 ? Math.ceil(repeats / 20) : repeats
  const results: Record<string, Array<Methods.Result>> = {}
  for (let repeat = 0; repeat < count; repeat++) {
    const seed = `${world.name}/${truth}/${repeat}`
    const all = {
      ...Methods.batches(world, new Random(`${seed}/batch`)),
      ...Object.fromEntries(
        Object.entries(duels).map(([method, draws]) => [method, Methods.duel(draws)(world, new Random(`${seed}/duel`))])
      )
    }
    for (const [method, result] of Object.entries(all)) (results[method] ??= []).push(result)
  }
  return Object.entries(results).map(([method, items]) => {
    const share = (code: number): number => items.filter((item) => item.exitCode === code).length / count
    const spread = (values: ReadonlyArray<number>) => {
      const sorted = [...values].sort((a, b) => a - b)
      return {
        mean: Math.round(sorted.reduce((sum, value) => sum + value, 0) / count),
        p50: quantile(sorted, 0.5),
        p95: quantile(sorted, 0.95)
      }
    }
    return {
      world: world.name,
      truth,
      method,
      repeats: count,
      pass: share(0),
      fail: share(1),
      undecided: share(5),
      scores: spread(items.map((item) => item.scores)),
      executions: spread(items.map((item) => item.executions))
    }
  })
})

const percent = (value: number): string => `${(100 * value).toFixed(1)}%`.padStart(7)
let heading = ""
for (const row of rows) {
  const title = `${row.world}: true difference ${row.truth}, ${row.repeats} repeats`
  if (title !== heading) {
    heading = title
    console.log(`\n${title}\n${"".padEnd(22)}   pass    fail  undecided  scorer calls, agent runs: mean (p95)`)
  }
  console.log(
    `${row.method.padEnd(22)}${percent(row.pass)} ${percent(row.fail)}    ${percent(row.undecided)}` +
      `  ${`${row.scores.mean} (${row.scores.p95})`.padEnd(14)} ${row.executions.mean} (${row.executions.p95})`
  )
}
const seconds = (performance.now() - started) / 1000
console.log(
  `\n${cpus().length} x ${cpus()[0]?.model}, Node ${process.version}, load ${loadavg()[0]!.toFixed(2)}, ${
    seconds.toFixed(1)
  } s`
)
if (output !== undefined) writeFileSync(output, `${JSON.stringify(rows, null, 2)}\n`)
