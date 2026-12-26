/** Three methods on identical policies, graded by asking `evaluate` about every short resource. */
import { Capability } from "@smthrs/capability"
import { type Policy, preflight } from "../src/index.ts"
import { type Domain, domains, every, glob, outcome, pattern, policy, random, truth } from "../test/oracle.ts"
import { type Answer, improved, today } from "./today.ts"

const cases = Number(process.argv[2] ?? 2_000)
const real = (domain: Domain) => {
  const names = new Set(every(domain).map((capability) => capability.resource))
  // Longer resources cannot be graded here, so a probe past the limit is dropped rather than counted wrong.
  return (capability: Capability.Capability) =>
    capability.resource.length <= domains[domain].length && names.has(capability.resource)
}
const methods: Record<string, (subject: Policy, declared: string, domain: Domain) => Answer> = {
  "1 today (subsumes, mayOverlap)": (subject, declared) => today(subject, declared),
  "2 improved (glob cover, probes)": (subject, declared, domain) => improved(subject, declared, reals[domain]),
  "3 candidate (search)": (subject, declared) => {
    const { status } = preflight(subject, [declared]).claims[0]!
    return status === "clear" || status === "stops" ? status : "unknown"
  }
}
const reals = Object.fromEntries((Object.keys(domains) as Array<Domain>).map((domain) => [domain, real(domain)])) as Record<
  Domain,
  ReturnType<typeof real>
>

const tally = Object.fromEntries(Object.keys(methods).map((name) => [name, { right: 0, unknown: 0, falseClear: 0, falseStop: 0 }]))
const total = { clear: 0, stops: 0, longer: 0 }
for (const domain of Object.keys(domains) as Array<Domain>) {
  for (let index = 0; index < cases; index += 1) {
    const from = random(700_000 + index)
    // The first two methods have no ceiling to consult, so none is given to any of them.
    const subject: Policy = { rulesets: policy(from, domain).rulesets }
    const resource = from.next() < 0.5 ? from.pick(subject.rulesets.flat().map((rule) => rule.pattern.resource).concat("**")) : glob(from, domain, 4)
    const facts = truth(domain, resource, (capability) => outcome(subject, capability))
    if (facts.size === 0) continue
    const declared = Capability.format(pattern(domain, resource))
    const expected = [...facts.keys()].some((key) => key !== "allow") ? "stops" : "clear"
    // A stop longer than the enumeration would make its "clear" wrong. The replayed example settles it.
    const claim = preflight(subject, [declared]).claims[0]!
    if (expected === "clear" && claim.stops.every((stop) => stop.example.resource.length > domains[domain].length) && claim.stops.length > 0) {
      total.longer += 1
      continue
    }
    total[expected] += 1
    for (const [name, method] of Object.entries(methods)) {
      const answer = method(subject, declared, domain)
      const row = tally[name]!
      if (answer === expected) row.right += 1
      else if (answer === "unknown") row.unknown += 1
      else if (answer === "clear") row.falseClear += 1
      else row.falseStop += 1
    }
  }
}
console.log(`graded: ${total.clear} clear, ${total.stops} stops; ${total.longer} left out (the only stop is longer than the enumeration)`)
console.table(tally)
