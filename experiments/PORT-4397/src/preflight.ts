/**
 * Questions about every operation a policy covers, answered before one runs.
 *
 * `Permission.evaluate` decides one operation someone already holds. These
 * functions decide sets: will this policy stop anything a flow declared, what
 * does this edit change, and which grants are missing. Each answer is either a
 * concrete operation with the rule behind it, replayed through the package's
 * own `evaluate` before it is returned, or the statement that no such
 * operation exists.
 *
 * The set is every operation the kernel can ask about, by the names its guide
 * documents: canonical absolute paths for `fs:*`, a host without a path for
 * `net:get` and `net:post`, an origin for `net:private`, any text for the rest.
 */
import { Capability, CapabilitySet, Permission } from "@smthrs/capability"
import { Option } from "effect"
import { type Explored, explore, type SearchPolicy, type SearchRule } from "./explore.ts"
import { host, type Naming, origin, path, text as anyText } from "./glob.ts"

/** What `GrantStore.check` consults: ordered rulesets, configured policy first, and a ceiling. */
export interface Policy {
  readonly rulesets: ReadonlyArray<ReadonlyArray<Permission.Rule>>
  readonly ceiling?: CapabilitySet.CapabilitySet | undefined
}

/** Why a decision came out as it did. */
export type Cause =
  | { readonly kind: "rule"; readonly ruleset: number; readonly index: number; readonly rule: Permission.Rule }
  /** No rule matched, so the default `ask` applies. */
  | { readonly kind: "silence" }
  | { readonly kind: "ceiling" }
  /** The path is not canonical, so no rule alone settles it. */
  | { readonly kind: "path" }

/** One decision and its cause. */
export interface Explanation {
  readonly decision: Permission.RuleEffect
  readonly cause: Cause
}

/** One way a declared set stops, shown by the shortest operation that does. */
export interface Stop extends Explanation {
  readonly actions: ReadonlyArray<Capability.Action>
  readonly example: Capability.Capability
}

/**
 * What a policy does with one declared capability.
 *
 * - `clear`: every operation it names is allowed.
 * - `stops`: at least one operation asks or is denied; `stops` shows them.
 * - `undecided`: the search ran out of work and found no stop. Not a clearance.
 * - `nothing`: it names no operation the kernel can ask about, such as a relative
 *   path or a URL with a path, so it permits none and the run is refused.
 * - `unreadable`: the package cannot parse it, so execution would drop it.
 */
export interface Claim {
  readonly declared: string
  readonly status: "clear" | "stops" | "undecided" | "nothing" | "unreadable"
  /** One entry per rule first found to stop something, shortest example first. */
  readonly stops: ReadonlyArray<Stop>
  readonly states: number
  readonly work: number
}

/** A run may start unattended when `clear` is true. */
export interface Report {
  readonly clear: boolean
  readonly claims: ReadonlyArray<Claim>
}

/** One kind of change, shown by the shortest operation that changes that way. */
export interface Change {
  readonly from: Explanation
  readonly to: Explanation
  readonly actions: ReadonlyArray<Capability.Action>
  readonly example: Capability.Capability
}

/** Every kind of change between two policies. `complete` false means more may exist. */
export interface Difference {
  readonly changes: ReadonlyArray<Change>
  readonly complete: boolean
  readonly states: number
}

/** One missing grant, and everything that adding it would change. */
export interface Grant {
  readonly pattern: Capability.CapabilityPattern
  /** An operation that still asks when this grant alone is left out. */
  readonly needed: Capability.Capability
  /** Written `ask` or `deny` rules this grant would answer, not only silence. */
  readonly overrides: ReadonlyArray<Change>
}

/**
 * The grants that answer every `ask` configured policy leaves, and what stays
 * stopped after them: denials, and any `ask` written in a later ruleset.
 */
export interface Repair {
  readonly grants: ReadonlyArray<Grant>
  /**
   * Where to insert them in configured policy, as an index into `rulesets[0]`.
   * There they decide every operation exactly as they would in a ruleset after
   * it, so no configured denial is lifted. Appending is often wrong: the last
   * match wins. Absent when no single position does that.
   */
  readonly at?: number | undefined
  readonly remaining: Report
}

/** Search limits. */
export interface Options {
  /** Position moves one action may cost before the answer is `undecided`. Default 500,000. */
  readonly maxWork?: number | undefined
  /** `text` for a host that names its own network operations some other way. Default `kernel`. */
  readonly naming?: "kernel" | "text" | undefined
}

/** The search and the package disagree about an operation. Nothing it reported can be trusted. */
export class ModelMismatch extends Error {
  override readonly name = "ModelMismatch"
}

const defaultMaxWork = 500_000
const actions = Capability.Action.literals

const selected = new Map<Capability.PatternAction, ReadonlySet<Capability.Action>>()
/** The actions a selector covers, asked of the package's matcher. */
const actionsOf = (selector: Capability.PatternAction): ReadonlySet<Capability.Action> => {
  const known = selected.get(selector)
  if (known !== undefined) return known
  const pattern = new Capability.CapabilityPattern({ action: selector, resource: "**" })
  const found = new Set(actions.filter((action) => Capability.matches(pattern, Capability.make(action, "x"))))
  selected.set(selector, found)
  return found
}

/** `evaluate` skips a broad allow for `net:private`: that action needs its own grant. */
const applies = (rule: Permission.Rule, action: Capability.Action): boolean =>
  actionsOf(rule.pattern.action).has(action) &&
  !(action === "net:private" && rule.effect === "allow" && rule.pattern.action !== "net:private")

/** Decides one operation with the package, and names the rule or the silence behind it. */
export const explain = (policy: Policy, capability: Capability.Capability): Explanation => {
  if (policy.ceiling !== undefined && !CapabilitySet.allows(policy.ceiling, capability)) {
    return { decision: "deny", cause: { kind: "ceiling" } }
  }
  const decision = Permission.evaluate(policy.rulesets, capability)
  let configured: Cause = { kind: "silence" }
  let last: Cause = { kind: "silence" }
  for (const [ruleset, rules] of policy.rulesets.entries()) {
    for (const [index, rule] of rules.entries()) {
      if (!applies(rule, capability.action) || !Capability.matches(rule.pattern, capability)) continue
      last = { kind: "rule", ruleset, index, rule }
      if (ruleset === 0) configured = last
    }
  }
  const cause = configured.kind === "rule" && configured.rule.effect === "deny" ? configured : last
  const expected = cause.kind === "rule" ? cause.rule.effect : "ask"
  return { decision, cause: expected === decision ? cause : { kind: "path" } }
}

/** Replays one found operation through the package. Exported so a test can show it refuses. */
export const confirm = (
  policy: Policy,
  example: Capability.Capability,
  decision: Permission.RuleEffect
): Explanation => {
  const explanation = explain(policy, example)
  if (explanation.decision !== decision || explanation.cause.kind === "path") {
    throw new ModelMismatch(
      `search found ${decision} for ${Capability.format(example)}; the package decides ${explanation.decision}`
    )
  }
  return explanation
}

const searchRules = (policy: Policy, action: Capability.Action): ReadonlyArray<SearchRule> =>
  policy.rulesets.flatMap((ruleset, index) =>
    ruleset.filter((rule) => applies(rule, action)).map((rule) => ({
      effect: rule.effect,
      resource: rule.pattern.resource,
      configured: index === 0
    }))
  )

const searchPolicy = (policy: Policy, action: Capability.Action): SearchPolicy => ({
  rules: searchRules(policy, action),
  ceiling: (policy.ceiling?.groups ?? []).map((group) =>
    group.filter((pattern) => actionsOf(pattern.action).has(action)).map((pattern) => pattern.resource)
  )
})

const namingOf = (action: Capability.Action, options: Options): Naming => {
  if (action.startsWith("fs:")) return path
  if (options.naming === "text") return anyText
  return action === "net:get" || action === "net:post" ? host : action === "net:private" ? origin : anyText
}

/** Globs the package itself proves to cover `resource`, so this is never weaker than `subsumes`. */
const provenFor = (
  policies: ReadonlyArray<SearchPolicy>,
  action: Capability.Action,
  resource: string
): ReadonlySet<string> => {
  const set = new Capability.CapabilityPattern({ action, resource })
  const globs = new Set(policies.flatMap((policy) => [
    ...policy.rules.map((rule) => rule.resource),
    ...policy.ceiling.flat()
  ]))
  return new Set([...globs].filter((glob) =>
    Capability.subsumes(new Capability.CapabilityPattern({ action, resource: glob }), set)
  ))
}

const causeKey = (cause: Cause): string => cause.kind === "rule" ? `rule:${cause.ruleset}:${cause.index}` : cause.kind

/** The shorter resource, but one with text in it before an empty one. */
const clearer = (left: Capability.Capability, right: Capability.Capability): Capability.Capability =>
  left.resource.length === 0 || (right.resource.length > 0 && right.resource.length < left.resource.length)
    ? right
    : left

const checkClaim = (policy: Policy, declared: string, options: Options): Claim => {
  const parsed = Capability.parsePattern(declared)
  if (Option.isNone(parsed)) return { declared, status: "unreadable", stops: [], states: 0, work: 0 }
  const claim = parsed.value
  const stops = new Map<string, { -readonly [K in keyof Stop]: Stop[K] }>()
  // Actions whose rules are the same share one search: `*` is 21 actions and usually three searches.
  const searched = new Map<string, Explored>()
  let found = 0
  let complete = true
  let states = 0
  let work = 0
  for (const action of actionsOf(claim.action)) {
    const compiled = searchPolicy(policy, action)
    const naming = namingOf(action, options)
    const key = JSON.stringify([naming.id, compiled])
    let result = searched.get(key)
    if (result === undefined) {
      const search = {
        within: [[claim.resource]],
        policies: [compiled],
        naming,
        proven: provenFor([compiled], action, claim.resource),
        maxLength: Capability.maxResourceLength,
        maxWork: options.maxWork ?? defaultMaxWork
      }
      result = explore({ ...search, detail: "rule" })
      states += result.states
      work += result.work
      if (!result.complete) {
        // Naming every rule was too much work. Deciding needs far fewer states.
        const decided = explore({ ...search, detail: "decision" })
        states += decided.states
        work += decided.work
        result = { ...decided, examples: [...result.examples, ...decided.examples] }
      }
      searched.set(key, result)
    }
    complete &&= result.complete
    found += result.examples.length
    for (const { decisions, resource } of result.examples) {
      const example = Capability.make(action, resource)
      if (!Capability.matches(claim, example)) {
        throw new ModelMismatch(`search left the declared set at ${Capability.format(example)}`)
      }
      const explanation = confirm(policy, example, decisions[0]!)
      if (explanation.decision === "allow") continue
      const known = stops.get(causeKey(explanation.cause))
      if (known === undefined) {
        stops.set(causeKey(explanation.cause), { ...explanation, actions: [action], example })
        continue
      }
      if (!known.actions.includes(action)) known.actions = [...known.actions, action]
      known.example = clearer(known.example, example)
    }
  }
  return {
    declared,
    status: stops.size > 0 ? "stops" : !complete ? "undecided" : found === 0 ? "nothing" : "clear",
    stops: [...stops.values()].sort((left, right) => left.example.resource.length - right.example.resource.length),
    states,
    work
  }
}

/**
 * Decides whether a policy lets a run do everything it declared.
 *
 * The engine enforces a flow's declaration as its ceiling, so a run can only
 * ask for operations inside it: `clear` means no operation of the run can end
 * in `permission_required` or a policy denial. A stop is an operation the
 * declaration permits, which the run may or may not reach.
 */
export const preflight = (policy: Policy, declared: ReadonlyArray<string>, options: Options = {}): Report => {
  const claims = declared.map((text) => checkClaim(policy, text, options))
  return { clear: claims.every((claim) => claim.status === "clear"), claims }
}

const ruleText = (rule: SearchRule): string => `${rule.configured ? 1 : 0}${rule.effect} ${rule.resource}`

/** The rules outside a longest common subsequence: an operation none of them selects cannot change. */
const changedRules = (before: ReadonlyArray<SearchRule>, after: ReadonlyArray<SearchRule>): ReadonlyArray<string> => {
  let head = 0
  while (head < before.length && head < after.length && ruleText(before[head]!) === ruleText(after[head]!)) head += 1
  let tail = 0
  while (
    tail < before.length - head && tail < after.length - head &&
    ruleText(before.at(-1 - tail)!) === ruleText(after.at(-1 - tail)!)
  ) tail += 1
  const left = before.slice(head, before.length - tail)
  const right = after.slice(head, after.length - tail)
  const common = Array.from({ length: left.length + 1 }, () => new Uint16Array(right.length + 1))
  for (let i = left.length - 1; i >= 0; i -= 1) {
    for (let j = right.length - 1; j >= 0; j -= 1) {
      common[i]![j] = ruleText(left[i]!) === ruleText(right[j]!)
        ? common[i + 1]![j + 1]! + 1
        : Math.max(common[i + 1]![j]!, common[i]![j + 1]!)
    }
  }
  const changed: Array<string> = []
  let i = 0
  let j = 0
  while (i < left.length || j < right.length) {
    if (i < left.length && j < right.length && ruleText(left[i]!) === ruleText(right[j]!)) {
      i += 1
      j += 1
    } else if (j >= right.length || (i < left.length && common[i + 1]![j]! >= common[i]![j + 1]!)) {
      changed.push(left[i]!.resource)
      i += 1
    } else {
      changed.push(right[j]!.resource)
      j += 1
    }
  }
  return [...new Set(changed)]
}

/** Above this many changed rules, one search covers them together instead of one search each. */
const separateSearches = 64

/**
 * Finds every kind of decision change between two policies, over every
 * operation or only the declared ones. An empty, complete difference proves
 * the two policies decide alike.
 */
export const diff = (
  before: Policy,
  after: Policy,
  options: Options & { readonly within?: ReadonlyArray<string> | undefined } = {}
): Difference => {
  const maxWork = options.maxWork ?? defaultMaxWork
  const claims = (options.within ?? ["*:**"]).flatMap((text) => Option.toArray(Capability.parsePattern(text)))
  const changes = new Map<string, { -readonly [K in keyof Change]: Change[K] }>()
  let complete = true
  let states = 0
  for (const claim of claims) {
    for (const action of actionsOf(claim.action)) {
      const policies = [searchPolicy(before, action), searchPolicy(after, action)]
      const sameCeiling = JSON.stringify(policies[0]!.ceiling) === JSON.stringify(policies[1]!.ceiling)
      const changed = changedRules(policies[0]!.rules, policies[1]!.rules)
      if (sameCeiling && changed.length === 0) continue
      const touchings = !sameCeiling
        ? [undefined]
        : changed.length > separateSearches
        ? [changed]
        : changed.map((resource) => [resource])
      for (const touching of touchings) {
        const result = explore({
          within: [[claim.resource]],
          policies,
          touching,
          naming: namingOf(action, options),
          detail: "silence",
          proven: provenFor(policies, action, claim.resource),
          maxLength: Capability.maxResourceLength,
          maxWork
        })
        complete &&= result.complete
        states += result.states
        for (const { decisions, resource } of result.examples) {
          const example = Capability.make(action, resource)
          const from = confirm(before, example, decisions[0]!)
          const to = confirm(after, example, decisions[1]!)
          if (from.decision === to.decision) continue
          const key = `${from.decision}:${causeKey(from.cause)}>${to.decision}:${causeKey(to.cause)}`
          const known = changes.get(key)
          if (known === undefined) {
            changes.set(key, { from, to, actions: [action], example })
            continue
          }
          if (!known.actions.includes(action)) known.actions = [...known.actions, action]
          known.example = clearer(known.example, example)
        }
      }
    }
  }
  return { changes: [...changes.values()], complete, states }
}

const allowing = (patterns: ReadonlyArray<Capability.CapabilityPattern>): ReadonlyArray<Permission.Rule> =>
  patterns.map((pattern) => new Permission.Rule({ effect: "allow", pattern }))

/** The policy with grants directly after configured policy, where a configured deny and every later rule still win. */
const withGrants = (policy: Policy, patterns: ReadonlyArray<Capability.CapabilityPattern>): Policy => ({
  ...policy,
  rulesets: [policy.rulesets[0] ?? [], allowing(patterns), ...policy.rulesets.slice(1)]
})

/** The last place inside configured policy that proves equal to directly after it: the end, or just before a deny. */
const placement = (
  policy: Policy,
  patterns: ReadonlyArray<Capability.CapabilityPattern>,
  options: Options
): number | undefined => {
  const configured = policy.rulesets[0] ?? []
  const target = withGrants(policy, patterns)
  const places = [...configured.flatMap((rule, index) => rule.effect === "deny" ? [index] : []), configured.length]
  return places.reverse().find((at) => {
    const inserted = [...configured.slice(0, at), ...allowing(patterns), ...configured.slice(at)]
    const difference = diff(target, { ...policy, rulesets: [inserted, ...policy.rulesets.slice(1)] }, options)
    return difference.complete && difference.changes.length === 0
  })
}

/** An operation that asks under `policy` and is allowed under `full`. */
const askOnlyIn = (
  policy: Policy,
  full: Policy,
  declared: ReadonlyArray<string>,
  options: Options
): Capability.Capability | undefined =>
  preflight(policy, declared, options).claims.flatMap((claim) => claim.stops)
    .find((stop) => stop.decision === "ask" && explain(full, stop.example).decision === "allow")?.example

/**
 * Finds a set of grants, taken from the declarations, that answers every `ask`
 * configured policy leaves, with none that could be left out. Denials are
 * reported, never answered.
 */
export const grants = (policy: Policy, declared: ReadonlyArray<string>, options: Options = {}): Repair => {
  const candidates = new Map<string, Capability.CapabilityPattern>()
  for (const claim of preflight(policy, declared, options).claims) {
    const parsed = Capability.parsePattern(claim.declared)
    if (Option.isNone(parsed)) continue
    for (const stop of claim.stops) {
      if (stop.decision !== "ask") continue
      for (const action of stop.actions) {
        const pattern = new Capability.CapabilityPattern({ action, resource: parsed.value.resource })
        candidates.set(Capability.format(pattern), pattern)
      }
    }
  }
  let kept = [...candidates.values()]
  const needed = new Map<Capability.CapabilityPattern, Capability.Capability>()
  for (const candidate of [...kept]) {
    const without = kept.filter((pattern) => pattern !== candidate)
    const ask = askOnlyIn(withGrants(policy, without), withGrants(policy, kept), declared, options)
    if (ask === undefined) kept = without
    else needed.set(candidate, ask)
  }
  return {
    grants: kept.map((pattern) => ({
      pattern,
      needed: needed.get(pattern)!,
      overrides: diff(policy, withGrants(policy, [pattern]), options).changes.filter((change) =>
        change.from.cause.kind === "rule"
      )
    })),
    at: kept.length === 0 ? undefined : placement(policy, kept, options),
    remaining: preflight(withGrants(policy, kept), declared, options)
  }
}
