/** Cost of one answer as the policy grows, with the counts that do not depend on machine load. */
import { Permission, Capability } from "@smthrs/capability"
import { readFileSync } from "node:fs"
import { diff, type Policy, preflight } from "../src/index.ts"
import { rule } from "../test/oracle.ts"

const load = () => readFileSync("/proc/loadavg", "utf8").split(" ").slice(0, 3).join(" ")
/** Median and range of nine runs after three warm-up runs; five without one for the slow adverse cases. */
const time = (run: () => unknown, repeats = 9): string => {
  for (let index = 0; index < 3; index += 1) if (repeats > 5) run()
  const all = Array.from({ length: repeats }, () => {
    const started = performance.now()
    run()
    return performance.now() - started
  }).sort((left, right) => left - right)
  return `${all[repeats >> 1]!.toFixed(2)} [${all[0]!.toFixed(2)}, ${all.at(-1)!.toFixed(2)}]`
}

/** Per project: allow the tree, deny its secrets anywhere below, allow one command, ask before one subcommand. */
const policyOf = (count: number): Policy => ({
  rulesets: [Array.from({ length: count }, (_, index) => {
    const project = `project-${Math.floor(index / 4)}`
    return [
      rule("allow", "fs:write", `/w/${project}/**`),
      rule("deny", "fs:write", `/w/${project}/**/.env*`),
      rule("allow", "proc:spawn", `${project} *`),
      rule("ask", "proc:spawn", `${project} * --publish*`)
    ][index % 4]!
  })]
})
console.log("load", load())
const rows = [16, 64, 256, 1_024].map((rules) => {
  const policy = policyOf(rules)
  const one = ["fs:write:/w/project-0/**", "proc:spawn:project-0 *"]
  const all = ["fs:write:/w/**", "proc:spawn:**"]
  const swapped: Policy = { rulesets: [policy.rulesets[0]!.with(0, policy.rulesets[0]![1]!).with(1, policy.rulesets[0]![0]!)] }
  const count = (declared: ReadonlyArray<string>, key: "states" | "work") =>
    preflight(policy, declared).claims.reduce((sum, claim) => sum + claim[key], 0)
  const operation = Capability.make("fs:write", "/w/project-0/src/a.ts")
  return {
    rules,
    "narrow ms": time(() => preflight(policy, one)),
    "narrow states": count(one, "states"),
    "broad ms": time(() => preflight(policy, all)),
    "broad states": count(all, "states"),
    "broad work": count(all, "work"),
    "broad status": [...new Set(preflight(policy, all).claims.map((claim) => claim.status))].join(),
    "diff ms": time(() => diff(policy, swapped)),
    "1000 evaluate ms": time(() => {
      for (let index = 0; index < 1_000; index += 1) Permission.evaluate(policy.rulesets, operation)
    })
  }
})
console.table(rows)

console.log("adverse: `*a` then n `?`, a pattern whose deterministic automaton needs about 2^n states")
console.table([4, 8, 12, 40].map((n) => {
  const hole = "?".repeat(n)
  const policy: Policy = { rulesets: [[rule("allow", "proc:spawn", "**"), rule("deny", "proc:spawn", `*a${hole}b`), rule("allow", "proc:spawn", `*a${hole}?`)]] }
  const claim = preflight(policy, [`proc:spawn:*a${hole}*`]).claims[0]!
  return { n, status: claim.status, states: claim.states, work: claim.work, ms: time(() => preflight(policy, [`proc:spawn:*a${hole}*`]), 5) }
}))
console.log("load", load())
