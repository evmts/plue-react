/**
 * The same `grep` calls through today's default peer, the improved one, the
 * indexed one and, where `rg` is installed, the native one. Every answer is
 * compared with the first, and a difference fails the run. Times are ms.
 *
 *   node bench/search.ts <root> [rounds] [peer,peer] [how many of the calls]
 */
import { isDeepStrictEqual } from "node:util"
import { NativeSearch, PortableSearch, type SearchService } from "../src/base.ts"
import * as FastPortableSearch from "../src/FastPortableSearch.ts"
import * as IndexedSearch from "../src/IndexedSearch.ts"
import { grep, scratch, services, settle } from "../test/support.ts"
import { type Cost, load, spread, timed } from "./measure.ts"

const [root, rounds = "5", only = "today,native,improved,indexed", some = "6"] = process.argv.slice(2)
if (root === undefined) throw new Error("usage: node bench/search.ts <root> [rounds] [peers] [calls]")
const index = IndexedSearch.makeIndex(services)
const peers: Record<string, SearchService> = {
  today: PortableSearch.make(services),
  native: NativeSearch.make(services as Parameters<typeof NativeSearch.make>[0]),
  improved: FastPortableSearch.make(services),
  indexed: IndexedSearch.make(services, index)
}
const names = only.split(",")
const calls: ReadonlyArray<readonly [string, Omit<Parameters<typeof grep>[1], "root">]> = [
  ["rare name", { pattern: "validatePattern" }],
  ["absent name", { pattern: "no_such_identifier_here" }],
  ["alternation", { pattern: "(class|interface) [A-Z][a-z]+Search" }],
  ["ignoring case", { pattern: "treefingerprint", ignoreCase: true }],
  ["common word (adverse)", { pattern: "return" }],
  ["no literal at all (adverse)", { pattern: "[0-9][a-z][0-9][a-z][0-9]" }]
]
console.log(`${root}: ${load()}`)
if (names.includes("indexed")) {
  const cold = await timed(() => grep(peers["indexed"]!, { ...calls[0]![1], root }))
  console.log(`indexed, first call ever, ms: ${spread([cold.cost])}`)
  console.log(`${index.size.files} files, ${(index.size.bytes / 1e6).toFixed(1)} MB of signatures`)
  await settle()
  const target = `${scratch("index")}/index.bin`
  const saved = await timed(async () => index.save(target))
  const again = IndexedSearch.makeIndex(services)
  const loaded = await timed(async () => again.load(target))
  const first = await timed(() => grep(IndexedSearch.make(services, again), { ...calls[0]![1], root }))
  console.log(`save ${spread([saved.cost])}; load ${spread([loaded.cost])}`)
  console.log(`first call after load ${spread([first.cost])}; files reread ${again.counters.signed}`)
}
let different = 0
for (const [label, call] of calls.slice(0, Number(some))) {
  const costs: Record<string, Array<Cost>> = {}
  let expected: unknown
  let summary = ""
  for (let round = 0; round < Number(rounds); round++) {
    // A different peer goes first each round.
    for (let turn = 0; turn < names.length; turn++) {
      const name = names[(turn + round) % names.length]!
      const { cost, value } = await timed(() => grep(peers[name]!, { ...call, root }))
      ;(costs[name] ??= []).push(cost)
      if (expected === undefined) {
        expected = value
        if (!("refused" in value)) {
          summary = `${value.matches.length} matches, ${value.filesSearched} files searched. ${value.notice ?? ""}`
        }
      } else if (!isDeepStrictEqual(value, expected)) {
        different++
        console.log(`  DIFFERENT ANSWER from ${name}`)
      }
    }
  }
  console.log(`${label}: ${JSON.stringify(call)} -> ${summary}`)
  for (const name of names) console.log(`  ${name.padEnd(9)} ${spread(costs[name]!)}`)
}
console.log(`${different} different answers; ${load()}`)
if (different > 0) process.exitCode = 1
