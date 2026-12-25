/** Do two arms list the same flows, descriptions and fields for the same tree? Usage: parity.ts <real|grove:N|path> */
import * as path from "node:path"
import { list } from "./client.ts"
import { build } from "./workload.ts"

const [tree = "real"] = process.argv.slice(2)
const root = tree === "real" || tree.startsWith("grove:") ? build(tree).root : path.resolve(tree)
const project = path.dirname(path.dirname(root))
const listings = new Map<string, ReadonlyMap<string, string>>()
for (const arm of ["original", "improved", "live"]) {
  const { open } = await import(new URL(`../arms/${arm}.ts`, import.meta.url).href) as typeof import("../arms/original.ts")
  const served = await open({ root, project })
  listings.set(arm, await list(served))
}
const original = listings.get("original")!
let differences = 0
for (const arm of ["improved", "live"]) {
  const other = listings.get(arm)!
  for (const name of new Set([...original.keys(), ...other.keys()])) {
    if (original.get(name) === other.get(name)) continue
    differences++
    console.log(`${arm} ${name}\n  original ${original.get(name) ?? "absent"}\n  ${arm.padEnd(8)} ${other.get(name) ?? "absent"}`)
  }
}
console.log(JSON.stringify({ tree, flows: original.size, differences }))
process.exit(0)
