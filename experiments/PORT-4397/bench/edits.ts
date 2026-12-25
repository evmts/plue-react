/** Every one-step edit of a realistic policy: which method says what the edit changes? */
import { Capability, Permission } from "@smthrs/capability"
import { diff, type Policy } from "../src/index.ts"
import { pattern, rule } from "../test/oracle.ts"
import { probes } from "./today.ts"

const parse = (effect: Permission.RuleEffect, text: string) => {
  const parsed = Capability.parsePattern(text)
  if (parsed._tag === "None") throw new Error(text)
  return rule(effect, parsed.value.action, parsed.value.resource)
}
// Shapes from the kernel's policy guide, SuggestFlow's rules and the declarations of the release flows.
const base = [
  parse("allow", "fs:read:/w/**"),
  parse("deny", "fs:read:/w/**/.env*"),
  parse("allow", "fs:write:/w/dist/**"),
  parse("allow", "fs:write:/w/packages/*/dist/**"),
  parse("deny", "fs:write:/w/**/package.json"),
  parse("deny", "fs:*:/w/.git/**"),
  parse("allow", "proc:spawn:pnpm *"),
  parse("ask", "proc:spawn:pnpm publish *"),
  parse("allow", "proc:spawn:pnpm publish --dry-run *"),
  parse("allow", "proc:spawn:git *"),
  parse("ask", "proc:spawn:git push *"),
  parse("deny", "proc:spawn:git * --force*"),
  parse("allow", "net:get:registry.npmjs.org"),
  parse("allow", "net:get:*.npmjs.org")
]
const edits: Array<{ readonly name: string; readonly rules: ReadonlyArray<Permission.Rule> }> = []
for (let at = 0; at < base.length; at += 1) {
  edits.push({ name: `delete rule ${at + 1}`, rules: base.toSpliced(at, 1) })
  edits.push({ name: `repeat rule ${at + 1} at the end`, rules: [...base, base[at]!] })
  const one = base[at]!
  edits.push({
    name: `rule ${at + 1}: ** written as *`,
    rules: base.with(at, new Permission.Rule({ effect: one.effect, pattern: pattern(one.pattern.action, one.pattern.resource.replaceAll("**", "*")) }))
  })
  for (let to = at + 1; to < base.length; to += 1) {
    edits.push({ name: `swap rules ${at + 1} and ${to + 1}`, rules: base.with(at, base[to]!).with(to, base[at]!) })
  }
}

const before: Policy = { rulesets: [base] }
const tally = { edits: edits.length, change: 0, proven: 0, incomplete: 0, "probes find": 0, "probes miss": 0, "probes silent on no change": 0 }
const missed: Array<string> = []
const times: Array<number> = []
for (const edit of edits) {
  const after: Policy = { rulesets: [edit.rules] }
  const started = performance.now()
  // Every reported change was decided both ways by `evaluate` before it is returned.
  const found = diff(before, after)
  times.push(performance.now() - started)
  if (!found.complete) tally.incomplete += 1
  const seen = Capability.Action.literals.some((action) => {
    const every = pattern(action, "**")
    return [...probes(before, every), ...probes(after, every)].some((probe) =>
      Permission.evaluate(before.rulesets, probe) !== Permission.evaluate(after.rulesets, probe)
    )
  })
  if (found.changes.length > 0) {
    tally.change += 1
    tally[seen ? "probes find" : "probes miss"] += 1
    if (!seen) missed.push(`${edit.name}: ${Capability.format(found.changes[0]!.example)}`)
  } else {
    if (seen) throw new Error(`the search missed a change: ${edit.name}`)
    tally.proven += 1
    tally["probes silent on no change"] += 1
  }
}
console.log(tally)
times.sort((left, right) => left - right)
console.log(`one edit: median ${times[times.length >> 1]!.toFixed(2)} ms, slowest ${times.at(-1)!.toFixed(2)} ms`)
console.log(`changes the probes miss (first 8 of ${missed.length}):\n  ${missed.slice(0, 8).join("\n  ")}`)
