// Runs every situation clean and with each of the ten seeded writes: 12 + 120 runs.
import { availableParallelism } from "node:os"
import { pathToFileURL } from "node:url"
import { execute } from "../src/execute.mjs"
import { preview } from "../src/receipt.mjs"
import { measure, unpredicted } from "./baseline.mjs"
import { seeds } from "./seeds.mjs"
import { flowUrl, openWorld, situations } from "./situations.mjs"

const seedUrl = new URL("./seeds.mjs", import.meta.url).href

export const runOne = async (situation, seed) => {
  const world = await openWorld(situation)
  try {
    const { default: flow } = await import(flowUrl(situation))
    const receipt = preview(flow, world)
    const before = measure(world.root)
    const result = await execute(receipt, world, { flowUrl: flowUrl(situation), seedUrl, seed })
    if (result.exitCode === 70) throw new Error(`the seeded write "${seed}" did not land in ${situation.id}`)
    const run = { situation: situation.id, seed, receipt, ...result }
    if (seed) {
      const [where, path] = seeds[seed].lands(situation.flow)
      // "did not happen" is about the prediction, so it is no evidence that the seeded write was seen.
      run.flagged = result.differences.some((difference) =>
        difference.where === where && difference.path === path && difference.kind !== "did not happen")
      run.baselineFlagged = unpredicted(receipt, before, measure(world.root)).includes(path)
    }
    return run
  } finally {
    await world.close()
  }
}

const pool = async (jobs, size) => {
  const results = []
  let next = 0
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < jobs.length) {
      const index = next++
      results[index] = await jobs[index]()
    }
  }))
  return results
}

export const runMatrix = async () => {
  const jobs = [undefined, ...Object.keys(seeds)].flatMap((seed) => situations.map((situation) => () => runOne(situation, seed)))
  const runs = await pool(jobs, Math.max(2, Math.min(4, availableParallelism())))
  const clean = runs.filter((run) => !run.seed)
  const bySeed = Object.keys(seeds).map((seed) => {
    const mine = runs.filter((run) => run.seed === seed)
    const count = (test) => mine.filter(test).length
    return {
      seed,
      runs: mine.length,
      flagged: count((run) => run.flagged),
      reportedAsMatch: count((run) => run.verdict === "match"),
      baselineFlagged: count((run) => run.baselineFlagged)
    }
  })
  return { clean, bySeed }
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { clean, bySeed } = await runMatrix()
  for (const run of clean) console.log(`${run.situation.padEnd(10)} ${run.verdict}`)
  console.table(bySeed)
}
