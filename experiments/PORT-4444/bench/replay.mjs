/**
 * What the recorded lanes themselves show. No simulation: every number is a
 * verdict, a dollar or a second the rig measured and printed.
 *
 *   node bench/replay.mjs [--rig <swebench package>] [--orders 1000]
 *
 * 1. How the rig's own reading of two lanes behaves when nothing changed.
 * 2. When the sequential reading would have stopped each recorded comparison,
 *    over random orders of its 43 pairs. The lanes ran hours apart, so no coin
 *    protects the time key here; r94 to r95 shows what that costs.
 */
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { assess, intervals, observe } from "../lib/experiment.mjs"
import { ledgerRows } from "../lib/ledger.mjs"
import { stream } from "../lib/random.mjs"
import { LANE_BILL, PUBLISHED, recordedLanes, RIG, SAME_CONFIGURATION } from "../lib/recorded.mjs"
import { standingNeeds } from "./methods.mjs"
import { history } from "./world.mjs"

const { values } = parseArgs({
  options: { rig: { type: "string", default: RIG }, orders: { type: "string", default: "1000" } }
})
const { compare } = await import(pathToFileURL(join(values.rig, "compare-runs.mjs")).href)
const lanes = recordedLanes(values.rig)
const needs = standingNeeds(history(lanes))
const ids = [...lanes.get("r90").keys()]

for (const [name, printed] of Object.entries(PUBLISHED)) {
  const runs = [...lanes.get(name).values()]
  const resolved = runs.filter((run) => run.resolved).length
  const sum = (key) => runs.reduce((total, run) => total + run[key], 0)
  const agrees = resolved === printed.resolved
    && (runs[0].usd === undefined || (Math.abs(sum("usd") - printed.usd) <= 0.05 && sum("seconds") === printed.seconds))
  if (!agrees) throw new Error(`replay.mjs: ${name} does not add up to the totals its report prints`)
}
console.log(`${Object.keys(PUBLISHED).length} recorded lanes parsed; each adds up to its report's printed totals`)

const billed = Object.values(LANE_BILL)
console.log(
  `the programme's ten lanes: $${billed.reduce((sum, lane) => sum + lane.usd, 0).toFixed(2)},`
    + ` ${(billed.reduce((sum, lane) => sum + (lane.minutes ?? 0), 0) / 60).toFixed(1)} h of wall clock`
    + ` (r90's is not recorded)`
)

console.log("\nSame configuration, two lanes, read by the rig's own compare-runs.mjs:")
const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "port-4444-replay-"))
const write = (name) => {
  const path = join(scratch, `${name}.jsonl`)
  const rows = [...lanes.get(name)].flatMap(([id, run]) =>
    ledgerRows(id, { ...run, usd: run.usd ?? 0, seconds: run.seconds ?? 0 })
  )
  writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`)
  return path
}
let alarms = 0
let comparisons = 0
for (const [index, before] of SAME_CONFIGURATION.entries()) {
  for (const after of SAME_CONFIGURATION.slice(index + 1)) {
    const { criteria, gained, lost } = compare({ baselinePath: write(before), rerunPath: write(after) })
    comparisons += 1
    if (criteria.noRegression.met === false) alarms += 1
    console.log(
      `  ${before} to ${after}: ${gained.length} gained, ${lost.length} lost;`
        + ` "no verdict lost": ${criteria.noRegression.met ? "yes" : "NO"}`
    )
  }
}
console.log(`  ${alarms} of ${comparisons} identical pairs are reported as a regression`)

const still = ids.filter((id) => new Set(SAME_CONFIGURATION.map((name) => lanes.get(name).get(id).resolved)).size === 1)
const priced = SAME_CONFIGURATION.filter((name) => lanes.get(name).get(ids[0]).usd !== undefined)
const spend = (chosen) =>
  chosen.reduce((sum, id) => sum + priced.reduce((part, name) => part + lanes.get(name).get(id).usd, 0), 0)
console.log(
  `  ${still.length} of ${ids.length} instances never moved across the four; they took`
    + ` ${(100 * spend(still) / spend(ids)).toFixed(0)}% of the money`
)

console.log("\nRecorded comparisons, read pair by pair in random order:")
const median = (list) => list.length === 0 ? undefined : [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)]
for (
  const [before, after, note] of [
    ["r90", "r91", "the programme that failed"],
    ["r91", "r92", "the surgery"],
    ["r95", "r95repl", "the REPL, first draw; its report settled 'cheaper'"],
    ["r92", "r94", "nothing changed"],
    ["r94", "r95", "nothing changed"]
  ]
) {
  const pairs = ids.map((id) => ({ id, baseline: lanes.get(before).get(id), candidate: lanes.get(after).get(id) }))
  const whole = observe(pairs)
  const spans = intervals(whole)
  const calls = { resolved: [], cost: [], time: [] }
  const sides = { resolved: new Set(), cost: new Set(), time: new Set() }
  const dollars = { resolved: [], cost: [], time: [] }
  const orders = Number(values.orders)
  for (let order = 0; order < orders; order += 1) {
    const uniform = stream(order, before, after)
    const shuffled = pairs.map((pair) => [uniform(), pair]).sort((x, y) => x[0] - y[0]).map(([, pair]) => pair)
    const open = new Set(Object.keys(calls))
    let usd = 0
    for (let count = 1; count <= shuffled.length && open.size > 0; count += 1) {
      const { baseline, candidate } = shuffled[count - 1]
      usd += baseline.usd + candidate.usd
      const { keys } = assess(observe(shuffled.slice(0, count)), needs, ids.length)
      for (const key of open) {
        if (!keys[key].better && !keys[key].worse) continue
        calls[key].push(count)
        dollars[key].push(usd)
        sides[key].add(keys[key].better ? "better" : "worse")
        open.delete(key)
      }
    }
  }
  const describe = (key) =>
    calls[key].length === 0
      ? `${key} never called`
      : `${key} ${[...sides[key]].join("/")} in ${(100 * calls[key].length / orders).toFixed(0)}% of orders,`
        + ` median pair ${median(calls[key])} ($${median(dollars[key]).toFixed(0)})`
  console.log(`  ${before} to ${after} (${note})`)
  console.log(`    ${["resolved", "cost", "time"].map(describe).join("; ")}`)
  console.log(
    `    all 43: cost ${spans.cost.low.toFixed(2)}x to ${spans.cost.high.toFixed(2)}x,`
      + ` time ${spans.time.low.toFixed(2)}x to ${spans.time.high.toFixed(2)}x, ${whole.wins} won, ${whole.losses} lost`
  )
}
