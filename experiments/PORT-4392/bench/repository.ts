/**
 * What the radar adds to an edit in this repository, and what one search by
 * hand with the improved peer costs beside it. Each sampled definition is
 * renamed in its own file, in memory. Nothing is written. Times are ms.
 *
 *   node bench/repository.ts [edits] [seed]
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { effect, repository } from "../src/base.ts"
import * as FastPortableSearch from "../src/FastPortableSearch.ts"
import * as IndexedSearch from "../src/IndexedSearch.ts"
import { definitions, make } from "../src/Stranded.ts"
import { grep, random, services, settle } from "../test/support.ts"
import { at, type Cost, load, spread, timed } from "./measure.ts"

const { Effect } = effect
const [edits = "40", seed = "5"] = process.argv.slice(2)
const root = repository.replace(/\/$/, "")
const index = IndexedSearch.makeIndex(services)
const radar = make(services, index, root)
const after = (file: string, before: string, now: string) =>
  timed(() => Effect.runPromise(radar.after(file, before, now)))

console.log(`${root}: ${load()}`)
const cold = await after(join(root, "none.ts"), "export const nothingAtAll = 1\n", "")
console.log(`first edit, building the index: ${spread([cold.cost])}; ${index.size.files} files`)
await settle()

const look = index.look({ root: join(root, "packages/smithers"), hidden: true, globs: ["*.ts", "!*.test.ts"] })
const { files } = await Effect.runPromise(IndexedSearch.driven(look))
const next = random(Number(seed))
const radarCosts: Array<Cost> = []
const handCosts: Array<Cost> = []
const bodyCosts: Array<Cost> = []
const slowest: Array<readonly [number, string]> = []
while (radarCosts.length < Number(edits)) {
  const file = files[Math.floor(next() * files.length)]!
  const text = readFileSync(file, "utf8")
  const names = [...definitions(file, text)].filter(([, kind]) => kind === "top").map(([name]) => name)
  if (names.length === 0) continue
  const name = names[Math.floor(next() * names.length)]!
  const spelled = new RegExp(`(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`, "g")
  const { cost } = await after(file, text, text.replace(spelled, () => `${name}Renamed`))
  radarCosts.push(cost)
  slowest.push([cost.wall, `${name} in ${file.slice(root.length + 1)}`])
  // An edit that removes no definition asks the index nothing.
  bodyCosts.push((await after(file, text, `${text}\n`)).cost)
  if (radarCosts.length % 8 === 0) {
    const search = FastPortableSearch.make(services)
    handCosts.push((await timed(() => grep(search, { pattern: name, fixedStrings: true, hidden: true, root }))).cost)
  }
}
const walls = radarCosts.map((cost) => cost.wall)
console.log(`  edit that removes a definition  ${spread(radarCosts)}; p90 ${at(walls, 0.9).toFixed(0)}`)
console.log(`  edit that removes none          ${spread(bodyCosts)}`)
console.log(`  improved, one search by hand    ${spread(handCosts)}`)
slowest.sort((left, right) => right[0] - left[0])
for (const [wall, where] of slowest.slice(0, 3)) console.log(`  slowest: ${wall.toFixed(0)} for ${where}`)
console.log(load())
