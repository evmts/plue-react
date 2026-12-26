/** Usage: node src/run.ts <scratch-dir> <results-file> [workers] [every-nth-trial] */
import { mkdirSync, writeFileSync } from "node:fs"
import { bundleClient } from "./bundle.ts"
import { arms, trials } from "./plan.ts"
import { type Outcome, passes, runTrial, summarize } from "./trial.ts"

const [scratch, resultsFile, workersArg = "8", nthArg = "1"] = process.argv.slice(2)
if (scratch === undefined || resultsFile === undefined) throw new Error("scratch directory and results file required")
mkdirSync(scratch, { recursive: true })
const clientPath = await bundleClient(scratch)
const queue = trials.filter((trial) => trial.id % Number(nthArg) === 0)
  .flatMap((trial) => arms.map((arm) => ({ arm, trial })))
const outcomes: Array<Outcome> = []
const started = Date.now()
let next = 0
await Promise.all(Array.from({ length: Number(workersArg) }, async () => {
  while (next < queue.length) {
    const { arm, trial } = queue[next++]!
    outcomes.push(await runTrial(arm, trial, scratch, clientPath))
    if (outcomes.length % 50 === 0) console.error(`${outcomes.length}/${queue.length} ${Date.now() - started} ms`)
  }
}))
outcomes.sort((a, b) => a.trial.id - b.trial.id || a.arm.localeCompare(b.arm))

const summary = Object.fromEntries(arms.map((arm) => {
  const own = summarize(outcomes.filter((o) => o.arm === arm))
  return [arm, { ...own, go: passes(own) }]
}))
/** What each arm did, grouped so a difference shows without reading 900 rows. */
const cells: Record<string, number> = {}
for (const o of outcomes) {
  const landing = o.trial.boundary === "in-flight" && o.trial.provider !== "enforces-key" ? `/${o.trial.landing}` : ""
  const result = o.duplicate ? "duplicate" : o.recovered ? "recovered" : o.stopped ? "stopped" : "other"
  const cell = `${o.trial.boundary}${landing} | ${o.trial.provider} | ${o.arm} | ${result}`
  cells[cell] = (cells[cell] ?? 0) + 1
}
const abnormal = outcomes.filter((o) => o.invalid !== "" || o.conflict || o.decisions.some((d) => d._tag === "error"))
writeFileSync(resultsFile, `${JSON.stringify({ node: process.version, summary, cells, abnormal }, null, 2)}\n`)
console.log(JSON.stringify({ elapsedMs: Date.now() - started, summary, abnormal: abnormal.slice(0, 5) }, null, 2))
