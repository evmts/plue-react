import { Capability, Permission } from "@smthrs/capability"
import { describe, expect, test } from "vitest"
import { type Claim, diff, type Explanation, grants, type Policy, preflight } from "../src/index.ts"
import { broad, type Domain, domains, every, glob, outcome, pattern, policy, random, rule, truth } from "./oracle.ts"

const cases = Number(process.env.ORACLE_CASES ?? 400)

const outcomeOf = (explanation: Explanation): string =>
  explanation.decision === "ask" && explanation.cause.kind === "silence" ? "silent" : explanation.decision

/** Disagreements between one preflight and the enumerated truth. */
const disagreements = (domain: Domain, claim: Claim, facts: ReadonlyMap<string, number>): ReadonlyArray<string> => {
  const limit = domains[domain].length
  const found = new Map<string, number>()
  for (const stop of claim.stops) {
    const key = outcomeOf(stop)
    const known = found.get(key)
    const length = stop.example.resource.length
    // As in `truth`: an example with text in it is preferred to the empty resource.
    if (!known || (length > 0 && length < known)) found.set(key, length)
  }
  const wrong: Array<string> = []
  for (const [key, length] of facts) {
    if (key === "allow") continue
    if (found.get(key) !== length) wrong.push(`${key}: enumeration has length ${length}, search ${found.get(key)}`)
  }
  for (const [key, length] of found) {
    if (length <= limit && facts.get(key) !== length) wrong.push(`${key}: search invented length ${length}`)
  }
  const stops = [...facts.keys()].some((key) => key !== "allow")
  if (stops && claim.status !== "stops") wrong.push(`status ${claim.status} despite a stop`)
  if (claim.status === "nothing" && facts.size > 0) wrong.push("nothing, yet the set has members")
  if (claim.status === "undecided") wrong.push("undecided")
  return wrong
}

/** Runs seeded cases, deciding with `asked` and enumerating with `actual`. */
const compare = (domain: Domain, seed: number, change: (policy: Policy) => Policy) => {
  const tally = { cases: 0, clear: 0, stops: 0, nothing: 0, wrong: [] as Array<string> }
  for (let index = 0; index < cases; index += 1) {
    const from = random(seed + index)
    const actual = policy(from, domain)
    const resource = broad(from, domain, 0.4, 4)
    const claim = preflight(change(actual), [Capability.format(pattern(domain, resource))]).claims[0]!
    const facts = truth(domain, resource, (capability) => outcome(actual, capability))
    tally.cases += 1
    if (claim.status === "clear" || claim.status === "stops" || claim.status === "nothing") tally[claim.status] += 1
    const wrong = disagreements(domain, claim, facts)
    if (wrong.length > 0) tally.wrong.push(`seed ${seed + index}: ${wrong.join("; ")}`)
  }
  return tally
}

const same = (subject: Policy): Policy => subject

describe.each(["fs:write", "proc:spawn", "net:get"] as const)("%s, against every short resource", (domain) => {
  test("the enumeration is not trivial", () => {
    expect(every(domain).length).toBeGreaterThan(500)
  })

  test("preflight finds exactly the stops that exist, each at its shortest length", () => {
    const tally = compare(domain, 1_000, same)
    expect(tally.wrong).toEqual([])
    // Both answers must occur often, or agreement would prove little.
    expect(tally.stops).toBeGreaterThan(cases / 10)
    expect(tally.clear).toBeGreaterThan(cases / 50)
  })

  test("diff finds exactly the kinds of change that exist", () => {
    let changed = 0
    let unchanged = 0
    for (let index = 0; index < cases; index += 1) {
      const from = random(50_000 + index)
      const before = policy(from, domain)
      const rules = [...before.rulesets[0]!]
      const at = from.below(rules.length + 1)
      const edit = from.below(3)
      if (edit === 0) rules.splice(at, 1)
      // A new last rule over text the policy already talks about, or over fresh text: the edits people make.
      else if (edit === 1) {
        const written = before.rulesets.flat().map((one) => one.pattern.resource)
        rules.push(rule(from.pick(["allow", "deny"]), domain, from.pick([...written, glob(from, domain, 3)])))
      }
      else rules.reverse()
      const after: Policy = { ...before, rulesets: [rules, ...before.rulesets.slice(1)] }
      const resource = broad(from, domain, 0.7, 4)
      const difference = diff(before, after, { within: [Capability.format(pattern(domain, resource))] })
      expect(difference.complete).toBe(true)
      const facts = truth(domain, resource, (capability) => `${outcome(before, capability)}>${outcome(after, capability)}`)
      const expected = [...facts.keys()].filter((key) => {
        const [left, right] = key.replaceAll("silent", "ask").split(">")
        return left !== right
      })
      const found = difference.changes.map((change) => ({
        key: `${outcomeOf(change.from)}>${outcomeOf(change.to)}`,
        length: change.example.resource.length
      }))
      const seed = 50_000 + index
      for (const key of expected) expect(found.map((one) => one.key), `seed ${seed}`).toContain(key)
      for (const one of found) {
        if (one.length <= domains[domain].length) expect(expected, `seed ${seed}`).toContain(one.key)
      }
      if (expected.length > 0) changed += 1
      else unchanged += 1
    }
    expect(changed).toBeGreaterThan(cases / 10)
    expect(unchanged).toBeGreaterThan(cases / 10)
  })

  test("grants answer every ask, lift no denial, and decide the same where they are placed", () => {
    let placed = 0
    for (let index = 0; index < cases / 4; index += 1) {
      const seed = 90_000 + index
      const from = random(seed)
      const subject: Policy = { rulesets: policy(from, domain).rulesets }
      const resource = broad(from, domain, 0.4, 4)
      const repair = grants(subject, [Capability.format(pattern(domain, resource))])
      const added = repair.grants.map((grant) => new Permission.Rule({ effect: "allow", pattern: grant.pattern }))
      const later: Policy = { rulesets: [subject.rulesets[0]!, added, ...subject.rulesets.slice(1)] }
      const facts = truth(domain, resource, (capability) => {
        const kept = subject.rulesets.slice(1).some((rules) =>
          rules.some((one) => one.effect === "ask" && Capability.matches(one.pattern, capability)))
        const change = `${outcome(subject, capability)}>${outcome(later, capability)}`
        return change === "ask>ask" && kept ? "an ask in a later ruleset" : change
      })
      for (const key of facts.keys()) {
        expect(["deny>deny", "allow>allow", "ask>allow", "silent>allow", "an ask in a later ruleset"], `seed ${seed}`)
          .toContain(key)
      }
      if (repair.at === undefined) continue
      placed += 1
      const inserted: Policy = {
        rulesets: [subject.rulesets[0]!.toSpliced(repair.at, 0, ...added), ...subject.rulesets.slice(1)]
      }
      const moved = truth(domain, "**", (capability) =>
        String(Permission.evaluate(later.rulesets, capability) === Permission.evaluate(inserted.rulesets, capability)))
      expect([...moved.keys()], `seed ${seed}`).toEqual(["true"])
    }
    expect(placed).toBeGreaterThan(cases / 40)
  })

  // Negative controls: the oracle must notice a wrong answer about the same policy.
  test.each([
    ["rules read in reverse order", (subject: Policy) => ({
      ...subject,
      rulesets: subject.rulesets.map((rules) => [...rules].reverse())
    })],
    ["the configured veto ignored", (subject: Policy) => ({ ...subject, rulesets: [[], ...subject.rulesets] })],
    ["the ceiling ignored", (subject: Policy) => ({ rulesets: subject.rulesets })]
  ])("negative control: %s is caught", (_, change) => {
    // More than a stray case, so the control does not pass or fail by the seed.
    expect(compare(domain, 1_000, change).wrong.length).toBeGreaterThan(cases / 100)
  })
})
