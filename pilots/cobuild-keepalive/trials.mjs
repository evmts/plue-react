/** node trials.mjs [--seed N] [--per 50] [--out results/run.jsonl]: one trial at a time, arms interleaved. */
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import { loadavg } from "node:os"
import { dirname, join, resolve } from "node:path"
import { parseArgs } from "node:util"
import { plan } from "./src/plan.mjs"
import { runTrial } from "./src/run.mjs"
import { score } from "./src/score.mjs"

const { values } = parseArgs({
  options: {
    seed: { type: "string", default: "44" },
    per: { type: "string", default: "50" },
    out: { type: "string", default: "results/run.jsonl" }
  }
})
const out = resolve(values.out)
if (existsSync(out)) throw new Error(`${out} exists; a run never overwrites another`)
mkdirSync(dirname(out), { recursive: true })
const rows = []
const loads = []
const arms = ["shared", "current", "solo"]
for (const trial of plan(Number(values.seed), Number(values.per))) {
  // Rotating the order spreads background load evenly over the arms.
  for (let offset = 0; offset < arms.length; offset += 1) {
    const row = await runTrial(arms[(trial.id + offset) % arms.length], trial, join(dirname(out), "work"))
    rows.push(row)
    appendFileSync(out, `${JSON.stringify(row)}\n`)
  }
  loads.push(loadavg()[0])
}
const summary = {
  seed: Number(values.seed),
  node: process.version,
  loadAverage: { min: Math.min(...loads), max: Math.max(...loads) },
  ...score(rows)
}
writeFileSync(out.replace(/\.jsonl$/, ".summary.json"), `${JSON.stringify(summary, null, 2)}\n`)
console.log(JSON.stringify(summary, null, 2))
