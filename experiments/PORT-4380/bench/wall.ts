/**
 * node bench/wall.ts [seeds]: how long a person would wait. Derived, not measured live: run times are drawn from a
 * lognormal with the median (7.8 s) and 90th percentile (24.3 s) of the 368 graded trials committed in
 * apps/mvp/evals/results, eight at a time, each batch finishing before the next begins.
 */
import { draw } from "../demo/fake.ts"
import { sequential } from "./sequential.ts"
import { worlds } from "./worlds.ts"

const seeds = Number(process.argv[2] ?? 1000)
const spread = Math.log(24.3 / 7.8) / 1.2816
const seconds = (...key: ReadonlyArray<string | number>): number =>
  7.8 * Math.exp(spread * Math.sqrt(-2 * Math.log(1 - draw(...key, "a"))) * Math.cos(2 * Math.PI * draw(...key, "b")))
/** When the last job ends if each free worker takes the next one. */
const makespan = (jobs: ReadonlyArray<number>, workers: number): number => {
  const free = Array<number>(workers).fill(0)
  for (const job of jobs) free[free.indexOf(Math.min(...free))]! += job
  return Math.max(...free)
}
const show = (name: string, times: Array<number>): void => {
  times.sort((left, right) => left - right)
  const at = (share: number) => (times[Math.floor(share * (seeds - 1))]! / 60).toFixed(1)
  console.log(`  ${name.padEnd(18)} median ${at(0.5)} min, p90 ${at(0.9)} min`)
}

for (const world of worlds.filter(({ name }) => ["nothing changed", "one case collapses to 0", "one case drops to 1 in 2"].includes(name))) {
  console.log(world.name)
  for (const trials of [1, 3]) {
    show(`fixed, ${trials} trial${trials === 1 ? "" : "s"}`, Array.from({ length: seeds }, (_, seed) =>
      Array.from({ length: trials }, (_, nth) => makespan(world.next.map((_, index) => seconds(seed, nth, index)), 8)).reduce((sum, time) => sum + time, 0)))
  }
  show("sequential", Array.from({ length: seeds }, (_, seed) => {
    let total = 0
    let batches = 0
    sequential(world, seed, {}, ({ trials }, outcomes) => {
      const jobs = trials.map(({ both }, index) => {
        const next = seconds(seed, "next", batches, index)
        if (outcomes[index]!.old === undefined) return next
        const old = seconds(seed, "old", batches, index)
        return both ? Math.max(next, old) : next + old
      })
      total += makespan(jobs, trials.some(({ both }) => both) ? 4 : 8)
      batches++
    })
    return total
  }))
}
