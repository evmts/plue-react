/** The two methods the candidate is compared with. Both use only what `@smthrs/capability` exports today. */
import { Capability, Permission } from "@smthrs/capability"
import { Option } from "effect"
import type { Policy } from "../src/index.ts"

export type Answer = "clear" | "stops" | "unknown"

const applies = (rule: Permission.Rule, action: Capability.Action): boolean =>
  Capability.matches(new Capability.CapabilityPattern({ action: rule.pattern.action, resource: "**" }), Capability.make(action, "/x")) &&
  !(action === "net:private" && rule.effect === "allow" && rule.pattern.action !== "net:private")

const claimsOf = (declared: string): ReadonlyArray<Capability.CapabilityPattern> =>
  Option.toArray(Capability.parsePattern(declared)).flatMap((claim) =>
    Capability.Action.literals
      .filter((action) =>
        Capability.matches(new Capability.CapabilityPattern({ action: claim.action, resource: "**" }), Capability.make(action, "/x")))
      .map((action) => new Capability.CapabilityPattern({ action, resource: claim.resource }))
  )

type Covers = (rule: Capability.CapabilityPattern, claim: Capability.CapabilityPattern) => boolean

/** Clear when one allow covers the claim and no later rule of another effect might touch it. */
const settledBy = (policy: Policy, claim: Capability.CapabilityPattern, covers: Covers): Permission.RuleEffect | undefined => {
  const action = claim.action as Capability.Action
  const settle = (rules: ReadonlyArray<Permission.Rule>): Permission.RuleEffect | undefined => {
    const at = rules.findLastIndex((rule) => covers(rule.pattern, claim))
    const effect = at < 0 ? "ask" : rules[at]!.effect
    return rules.slice(at + 1).some((rule) => rule.effect !== effect && Capability.mayOverlap(rule.pattern, claim))
      ? undefined
      : effect
  }
  const configured = (policy.rulesets[0] ?? []).filter((rule) => applies(rule, action))
  const denies = configured.some((rule) => rule.effect === "deny" && Capability.mayOverlap(rule.pattern, claim))
  // A configured deny outranks every later ruleset, so an answer needs configured policy settled first.
  const first = denies ? settle(configured) : "ask"
  return first === "deny" || first === undefined ? first : settle(policy.rulesets.flat().filter((rule) => applies(rule, action)))
}

const combine = (answers: ReadonlyArray<Answer>): Answer =>
  answers.includes("stops") ? "stops" : answers.length === 0 || answers.includes("unknown") ? "unknown" : "clear"

/** Option 1: the package's own `subsumes` and `mayOverlap`. */
export const today = (policy: Policy, declared: string): Answer =>
  combine(claimsOf(declared).map((claim) => {
    const effect = settledBy(policy, claim, Capability.subsumes)
    return effect === undefined ? "unknown" : effect === "allow" ? "clear" : "stops"
  }))

/** Whether one glob covers another, reading the inner `*` as text only a `*` covers. Sound, not complete. */
const coversGlob = (outer: string, inner: string): boolean => {
  let reached = new Set([0])
  const close = (from: Set<number>) => {
    for (const at of from) if (outer[at] === "*") from.add(at + 1)
    return from
  }
  close(reached)
  for (const unit of inner) {
    const next = new Set<number>()
    for (const at of reached) {
      if (outer[at] === "*") next.add(at)
      else if (unit !== "*" && (outer[at] === "?" || (unit !== "?" && outer[at] === unit))) next.add(at + 1)
    }
    reached = close(next)
  }
  return reached.has(outer.length)
}

const covers: Covers = (rule, claim) =>
  Capability.subsumes(rule, claim) ||
  (coversGlob(rule.resource, claim.resource) &&
    // `npm *` also selects `npm`, so covering its text alone is not enough.
    (!claim.resource.endsWith(" *") || rule.resource.endsWith(" *") || coversGlob(rule.resource, claim.resource.slice(0, -2))))

const fills = ["", "a", "a/a", "/a", ".a"]
/** Operations a careful person would try: every glob in sight with its wildcards filled in, joined to the claim, and crossed with each other. */
export const probes = (policy: Policy, claim: Capability.CapabilityPattern): ReadonlyArray<Capability.Capability> => {
  const texts = [claim.resource, ...policy.rulesets.flat().map((rule) => rule.pattern.resource)]
  const prefix = claim.resource.slice(0, Math.max(0, claim.resource.search(/[*?]/)))
  const found = new Set<string>()
  for (const text of texts) {
    for (const fill of fills) {
      const filled = text.replaceAll("**", "*").replaceAll("*", fill).replaceAll("?", "a")
      found.add(filled)
      found.add(prefix + filled)
      found.add(prefix + filled.replace(/^\//, ""))
      if (text.endsWith(" *")) found.add(filled.trimEnd())
    }
  }
  // Where two rules meet: the text one starts with, then the text another ends with.
  const starts = new Set(texts.map((text) => text.slice(0, Math.max(0, text.search(/[*?]/)))))
  const tails = new Set(texts.map((text) => text.slice(text.search(/[^*?]*$/))))
  for (const start of starts) { for (const tail of tails) for (const fill of ["", "a", "a/a"]) found.add(start + fill + tail) }
  return [...found].filter((resource) => resource.length <= Capability.maxResourceLength)
    .map((resource) => Capability.make(claim.action as Capability.Action, resource))
    .filter((capability) => Capability.matches(claim, capability))
}

/** A lint for declarations in a form the kernel never names: a relative path, or a host with a path. */
export const looksDead = (declared: string): boolean =>
  /^fs:[^:]*:[^/*?]/.test(declared) || /^net:(get|post):(http:\/\/)?[^/]*\//.test(declared)

/** Option 2: a better glob cover, then sampled operations through `evaluate`. Never clears on samples alone. */
export const improved = (
  policy: Policy,
  declared: string,
  real: (capability: Capability.Capability) => boolean = () => true
): Answer =>
  combine(claimsOf(declared).map((claim) => {
    const effect = settledBy(policy, claim, covers)
    if (effect === "allow") return "clear"
    const stop = probes(policy, claim).find((probe) => real(probe) && Permission.evaluate(policy.rulesets, probe) !== "allow")
    return stop === undefined ? "unknown" : "stops"
  }))
