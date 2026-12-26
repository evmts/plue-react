/** The repository's own flow declarations under policies the repository documents or ships. */
import { Capability, Permission } from "@smthrs/capability"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { type Policy, preflight } from "../src/index.ts"
import { improved, looksDead, today } from "./today.ts"

const root = process.argv[2] ?? join(import.meta.dirname, "../../../.smithers/flows")
const declared = new Map<string, Set<string>>()
for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
  if (!entry.isFile() || !/\.(ts|vibe)$/.test(entry.name) || /test|fixture/.test(entry.parentPath + entry.name)) continue
  const path = join(entry.parentPath, entry.name)
  for (const [, body] of readFileSync(path, "utf8").matchAll(/\bcapabilities:\s*\[([^\]]*)\]/g)) {
    for (const [, text] of body!.matchAll(/["'`]([^"'`]+)["'`]/g)) {
      if (text!.includes("${")) continue
      // Another field of the same name, or a declaration execution drops.
      if (Capability.parsePattern(text!)._tag === "None") {
        console.log(`not a capability: ${text} (${path.slice(root.length + 1)})`)
        continue
      }
      const uses = declared.get(text!) ?? new Set()
      declared.set(text!, uses.add(path.slice(root.length + 1)))
    }
  }
}

const rule = (effect: Permission.RuleEffect, text: string) => {
  const parsed = Capability.parsePattern(text)
  if (parsed._tag === "None") throw new Error(`unreadable rule ${text}`)
  return new Permission.Rule({ effect, pattern: parsed.value })
}
const allow = (text: string) => rule("allow", text)
const deny = (text: string) => rule("deny", text)
const guards = ["/w/.git", "/w/.git/**", "/w/.flows", "/w/.flows/**"].map((path) => deny(`fs:*:${path}`))
const policies: Record<string, Policy> = {
  // `packages/smithers/src/suggest/SuggestFlow.ts` `rules("/w")`, in its order.
  "shipped suggest rules": { rulesets: [[allow("fs:*:/w"), allow("fs:*:/w/**"), allow("net:*:**"), allow("model:*:**"), ...guards]] },
  "allow everything, two guards": { rulesets: [[allow("*:**"), allow("net:private:**"), ...guards]] },
  "declaration pasted as allows": { rulesets: [[...declared.keys()].map(allow)] },
  "declaration pasted, then guards": { rulesets: [[...[...declared.keys()].map(allow), ...guards]] }
}

console.log(`${declared.size} distinct declarations from ${new Set([...declared.values()].flatMap((uses) => [...uses])).size} files`)
const kernelNames = (capability: Capability.Capability) => {
  const { action, resource } = capability
  if (action.startsWith("fs:")) return resource.startsWith("/")
  return !/^net:(get|post)$/.test(action) || !resource.replace(/^http:\/\//, "").includes("/")
}
const differences: Array<string> = []
let most = 0
/** Clearances of a declaration the kernel can match nothing with. */
const hollow = { today: 0, improved: 0 }
const rows: Record<string, Record<string, number>> = {}
for (const [name, policy] of Object.entries(policies)) {
  const row = { "today clear": 0, "today stops": 0, "today unknown": 0, "improved clear": 0, "improved stops": 0, "improved unknown": 0, "improved nothing": 0, "search clear": 0, "search stops": 0, "search nothing": 0, "search undecided": 0 }
  for (const text of declared.keys()) {
    const first = today(policy, text)
    row[`today ${first}`] += 1
    const second = looksDead(text) ? "nothing" : improved(policy, text, kernelNames)
    row[`improved ${second}`] += 1
    const { status, work } = preflight(policy, [text]).claims[0]!
    most = Math.max(most, work)
    if (status === "nothing" && first === "clear") hollow.today += 1
    if (status === "nothing" && second === "clear") hollow.improved += 1
    if (second !== status) differences.push(`${name}: ${text}: improved ${second}, search ${status}`)
    if (status !== "unreadable") row[`search ${status}`] += 1
  }
  rows[name] = row
}
for (const [name, row] of Object.entries(rows)) console.log(name.padEnd(33), JSON.stringify(row).replaceAll('"', ""))

console.log(`\nWhere the improved method and the search differ: ${differences.length}`)
for (const line of differences) console.log(`  ${line}`)

console.log("\nCalled clear, though the kernel can match nothing:", hollow)
console.log(`Most work any of them took: ${most} of the default 500000`)
console.log("\nDeclarations that permit nothing, under any policy:")
const open = policies["allow everything, two guards"]!
for (const [text, uses] of declared) {
  if (preflight(open, [text]).claims[0]!.status === "nothing") console.log(`  ${text}  (${uses.size} file${uses.size > 1 ? "s" : ""}: ${[...uses][0]})`)
}
