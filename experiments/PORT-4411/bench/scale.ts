/**
 * One arm at one size with calls that do nothing: does the plan build, how
 * large is it, and what does the engine take to walk it?
 *
 *   node bench/scale.ts <arm> <members> <width> <memory|sqlite> <scratch directory> <output.jsonl>
 */
import { Graph } from "@smthrs/flow"
import { appendFileSync, mkdirSync, statSync } from "node:fs"
import { type Arm, declare, measure, memory, sqlite } from "./harness.ts"
import { empty } from "./inputs.ts"

const [arm, members, width, engine, scratch, output] = process.argv.slice(2) as [Arm, string, string, string, string, string]
const input = empty(Number(members), Number(width))
const row: Record<string, unknown> = { arm, members: input.cards.length, width: input.width, engine }
mkdirSync(scratch, { recursive: true })
const file = `${scratch}/${arm}-${members}-${width}-${process.pid}.db`
await measure(arm, empty(8, 2), memory)
try {
  const began = performance.now()
  row.nodes = Graph.nodes(Graph.build(declare(arm, input), { input: null })).length
  row.buildMs = Math.round(performance.now() - began)
  const seen = await measure(arm, input, engine === "memory" ? memory : sqlite(file))
  row.runMs = Math.round(seen.makespan)
  row.calls = seen.calls
  row.peak = seen.peak
  row.settled = Object.keys(seen.value as object).length
  if (engine === "sqlite") row.databaseBytes = statSync(file).size
} catch (error) {
  const refusal = error as { readonly code?: string; readonly message?: string }
  row.refused = refusal.code ?? String(refusal.message ?? error).slice(0, 200)
}
appendFileSync(output, `${JSON.stringify(row)}\n`)
console.log(JSON.stringify(row))
