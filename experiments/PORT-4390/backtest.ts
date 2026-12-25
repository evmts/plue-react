/**
 * The check on the replays themselves: the 45 recorded benchmark runs kept what
 * the loop of their day demanded before it let an answer stand. Each version
 * replays them and is asked which answers it holds.
 *
 *   SMITHERS_BASE=<checkout> bun backtest.ts <root> [<root>...]
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { Loop } from "./loopdiff.ts"
import { recorded } from "./scenario.ts"

const path = join(process.env["SMITHERS_BASE"]!, "packages/smithers/agent/harness/test/fixtures/r97Journals.json")
const { journals } = JSON.parse(readFileSync(path, "utf8")) as { readonly journals: ReadonlyArray<{ readonly demands: ReadonlyArray<{ readonly kind: string }> }> }
const scenarios = recorded(path)
const then = journals.map((run) => run.demands.map((demand) => demand.kind))
const tally = (runs: ReadonlyArray<ReadonlyArray<string>>): string => {
  const all = runs.flat()
  const each = [...new Set(all)].sort().map((kind) => `${kind} ${all.filter((other) => other === kind).length}`)
  return `${runs.filter((kinds) => kinds.length > 0).length} runs held (${each.join(", ") || "none"})`
}
process.stdout.write(`recorded: ${tally(then)}\n`)
for (const root of process.argv.slice(2)) {
  const loop = new Loop(root)
  const now: Array<ReadonlyArray<string>> = []
  let bytes = 0
  for (const scenario of scenarios) {
    const trace = await loop.run(scenario)
    if (trace.crashed !== undefined) throw new Error(`${scenario.id}: ${trace.crashed}`)
    bytes += trace.prompts.length
    now.push(trace.steps.flatMap(({ tag }) => /^(narrow-only|narrowed|unresolved)-demanded$/.test(tag) ? [tag.replace("-demanded", "")] : []))
  }
  loop.stop()
  const same = scenarios.filter((_, index) => [...then[index]!].sort().join() === [...now[index]!].sort().join()).length
  process.stdout.write(`${root}: ${tally(now)}; the same as recorded in ${same} of ${scenarios.length} runs; ${bytes} model calls\n`)
}
