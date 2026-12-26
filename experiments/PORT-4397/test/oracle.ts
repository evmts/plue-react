/**
 * The second method: ask the package about every short resource, one by one.
 *
 * It shares nothing with the search but `@smthrs/capability` itself, so the
 * two can only agree by both being right about the same policy.
 */
import { Capability, CapabilitySet, Permission } from "@smthrs/capability"
import type { Policy } from "../src/index.ts"

/** A small seeded generator, so a failure reproduces from its seed. */
export const random = (seed: number) => {
  let state = seed >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
  const below = (limit: number): number => Math.floor(next() * limit)
  const pick = <A>(values: ReadonlyArray<A>): A => values[below(values.length)]!
  return { next, below, pick }
}
export type Random = ReturnType<typeof random>

/** `c` is in no pattern: it stands for every other character. */
export const domains = {
  "fs:write": { literals: ["/", "/", "a", "b", "."], outsider: "c", length: 6 },
  "proc:spawn": { literals: ["a", "b", " "], outsider: "c", length: 5 },
  "net:get": { literals: ["a", "b", ":", "/"], outsider: "c", length: 5 }
} as const
export type Domain = keyof typeof domains

/** The kernel guide's names for a request, written as a pattern: a host, a host and port, or another scheme. */
const requestName = /^[^/: ]+(:[^/ ]+)?$|^(?!https:)[^/: ]+:\/\/[^/ ]+$/

const enumerated = new Map<Domain, ReadonlyArray<Capability.Capability>>()

/** Every resource up to the domain's length, shortest first; absolute ones for paths. */
export const every = (domain: Domain): ReadonlyArray<Capability.Capability> => {
  const known = enumerated.get(domain)
  if (known !== undefined) return known
  const { length, literals, outsider } = domains[domain]
  const symbols = [...new Set<string>(literals), outsider]
  let layer = [""]
  const all = [...layer]
  for (let size = 1; size <= length; size += 1) {
    layer = layer.flatMap((text) => symbols.map((symbol) => text + symbol))
    all.push(...layer)
  }
  // The package itself says which paths are canonical: `**` selects no other absolute path.
  const whole = new Capability.CapabilityPattern({ action: domain, resource: "**" })
  const values = all
    .filter((text) => domain === "fs:write" ? text.startsWith("/") : domain !== "net:get" || requestName.test(text))
    .map((text) => Capability.make(domain, text))
    .filter((capability) => Capability.matches(whole, capability))
  enumerated.set(domain, values)
  return values
}

export const glob = (from: Random, domain: Domain, length = 6): string => {
  const { literals } = domains[domain]
  let text = domain === "fs:write" && from.next() < 0.9 ? "/" : ""
  for (let left = from.below(length); left > 0; left -= 1) {
    const roll = from.next()
    text += roll < 0.28 ? "*" : roll < 0.38 ? "?" : from.pick(domain === "net:get" ? ["a", "a", "b", ":", "://"] : literals)
  }
  // The endings that matter in each domain: a tree, a bare command, any port.
  const ending = { "fs:write": "/**", "proc:spawn": " *", "net:get": ":*" }[domain]
  return from.next() < 0.35 ? text + ending : text
}

export const pattern = (action: Capability.PatternAction, resource: string): Capability.CapabilityPattern =>
  new Capability.CapabilityPattern({ action, resource })

export const rule = (effect: Permission.RuleEffect, action: Capability.PatternAction, resource: string) =>
  new Permission.Rule({ effect, pattern: pattern(action, resource) })

/** Sometimes everything, otherwise a random glob. Without the broad ones, few random rules ever meet. */
export const broad = (from: Random, domain: Domain, share: number, length: number): string =>
  from.next() < share ? (domain === "fs:write" ? "/**" : "**") : glob(from, domain, length)

export const policy = (from: Random, domain: Domain): Policy => {
  const selectors: ReadonlyArray<Capability.PatternAction> = {
    "fs:write": ["fs:write", "fs:write", "fs:*", "*", "fs:read"] as const,
    "proc:spawn": ["proc:spawn", "proc:spawn", "proc:*", "*"] as const,
    "net:get": ["net:get", "net:get", "net:*", "*", "net:post"] as const
  }[domain]
  const resource = () => broad(from, domain, 0.35, 6)
  const rules = (count: number) =>
    Array.from({ length: count }, () =>
      rule(from.pick(["allow", "allow", "deny", "ask"] as const), from.pick(selectors), resource()))
  const rulesets = [rules(from.below(5)), rules(from.below(3)), rules(from.below(2))]
  if (from.next() > 0.3) return { rulesets }
  const group = () => Array.from({ length: 1 + from.below(2) }, () => pattern(from.pick(selectors), resource()))
  return {
    rulesets,
    ceiling: CapabilitySet.fromGroups(Array.from({ length: 1 + from.below(2) }, group))
  }
}

/** The outcome of one operation; a written `ask` and silence count as different. */
export const outcome = (subject: Policy, capability: Capability.Capability): string => {
  if (subject.ceiling !== undefined && !CapabilitySet.allows(subject.ceiling, capability)) return "deny"
  const decision = Permission.evaluate(subject.rulesets, capability)
  if (decision !== "ask") return decision
  return subject.rulesets.some((rules) => rules.some((one) => Capability.matches(one.pattern, capability)))
    ? "ask"
    : "silent"
}

/** Every outcome `label` gives inside `claim`, with the length of its shortest resource with text in it. */
export const truth = (
  domain: Domain,
  claim: string,
  label: (capability: Capability.Capability) => string
): ReadonlyMap<string, number> => {
  const declared = pattern(domain, claim)
  const found = new Map<string, number>()
  for (const capability of every(domain)) {
    if (!Capability.matches(declared, capability)) continue
    const key = label(capability)
    const known = found.get(key)
    if (known === undefined || known === 0) found.set(key, capability.resource.length)
  }
  return found
}
