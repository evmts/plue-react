/**
 * What it costs to learn, after each edit, who still uses a removed name.
 *
 * `indexed` is the radar as shipped here. `improved` and `today` are the one
 * search an agent would have to run by hand for the same name, before it
 * reads or classifies a single hit, so both are flattered.
 *
 *   node bench/edits.ts <generated corpus> [edits] [changed files] [searches by hand: improved,today]
 */
import { readFileSync, writeFileSync } from "node:fs"
import { effect, PortableSearch, type SearchService } from "../src/base.ts"
import * as FastPortableSearch from "../src/FastPortableSearch.ts"
import * as IndexedSearch from "../src/IndexedSearch.ts"
import { make } from "../src/Stranded.ts"
import { services, settle } from "../test/support.ts"
import type { Planted } from "./corpus.ts"
import { type Cost, load, spread, timed } from "./measure.ts"

const { Effect } = effect
const [root, edits = "40", churn = "1000", hand = "improved,today"] = process.argv.slice(2)
if (root === undefined) throw new Error("usage: node bench/edits.ts <corpus> [edits] [changed files] [searches]")
const planted = (JSON.parse(readFileSync(`${root}.json`, "utf8")) as ReadonlyArray<Planted>).slice(0, Number(edits))
const index = IndexedSearch.makeIndex(services)
const radar = make(services, index, root)
const byHand = async (search: SearchService, name: string): Promise<Cost> => {
  const asked = {
    pattern: name,
    root,
    fixedStrings: true,
    ignoreCase: false,
    smartCase: false,
    globs: [],
    beforeContext: 0,
    afterContext: 0,
    filesWithMatches: true,
    hidden: true,
    symbols: false,
    limit: 1_000
  }
  return (await timed(() => Effect.runPromise(search.grep(asked).pipe(Effect.orDie)))).cost
}

console.log(`${root}: ${load()}`)
const first = planted[0]!
const cold = await timed(() => Effect.runPromise(radar.after(first.home, first.before, first.now)))
console.log(`first edit, building the index, ms: ${spread([cold.cost])}`)
console.log(`${index.size.files} files, ${(index.size.bytes / 1e6).toFixed(1)} MB of signatures`)
await settle()

const costs: Record<string, Array<Cost>> = { indexed: [], improved: [], today: [] }
let hit = 0
let missed = 0
let wrong = 0
for (const [at, plant] of planted.entries()) {
  const run = async () => {
    const { cost, value } = await timed(() => Effect.runPromise(radar.after(plant.home, plant.before, plant.now)))
    costs["indexed"]!.push(cost)
    const said = new Set(value.flatMap((entry) => entry.all))
    for (const file of plant.users) said.has(file) ? hit++ : missed++
    wrong += [...said].filter((file) => !plant.users.includes(file)).length
  }
  const compare = async () => {
    if (at % 8 === 0 && hand.includes("improved")) {
      costs["improved"]!.push(await byHand(FastPortableSearch.make(services), plant.name))
    }
    if (at === 0 && hand.includes("today")) {
      costs["today"]!.push(await byHand(PortableSearch.make(services), plant.name))
    }
  }
  if (at % 16 === 0) await compare().then(run)
  else await run().then(compare)
}
for (const [name, cost] of Object.entries(costs)) {
  if (cost.length > 0) console.log(`  ${name.padEnd(9)} ${spread(cost)}`)
}
console.log(`uses found ${hit}, missed ${missed}, wrongly named ${wrong}`)

// A branch switch: many files change at once behind the index's back.
const look = index.look({ root, hidden: true, globs: ["*.py", "*.rs"] })
const changed = [...(await Effect.runPromise(IndexedSearch.driven(look))).files].slice(0, Number(churn))
for (const file of changed) writeFileSync(file, `${readFileSync(file, "utf8")}\n`)
await settle()
const signed = index.counters.signed
const after = await timed(() => Effect.runPromise(radar.after(first.home, first.before, first.now)))
console.log(`first edit after ${changed.length} files changed, ms: ${spread([after.cost])}`)
console.log(`${index.counters.signed - signed} files reread; ${load()}`)
if (missed + wrong > 0) process.exitCode = 1
