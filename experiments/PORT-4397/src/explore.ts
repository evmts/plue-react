/**
 * An exhaustive search over every resource a set of operations contains.
 *
 * An ordered policy is a product of glob automata. Walking that product
 * breadth first visits resources shortest first and visits each reachable
 * combination of matched rules once, so an outcome the walk does not meet is
 * an outcome no resource has. Two rules keep the product small:
 *
 * - a rule whose glob has reached its trailing `*` matches whatever follows,
 *   so every earlier rule it overrides stops being tracked;
 * - once no remaining rule can change the outcome, the rules are dropped and
 *   the walk only looks for one resource that ends there.
 *
 * The walk stops at `maxWork` and says so. It never reports an unfinished
 * search as complete.
 */
import type { Permission } from "@smthrs/capability"
import { ANY, compile, DEAD, type Glob, type Naming, STAR } from "./glob.ts"

/** One rule, already known to apply to the action under search. */
export interface SearchRule {
  readonly effect: Permission.RuleEffect
  readonly resource: string
  /** In `rulesets[0]`, whose effective denial no later ruleset can lift. */
  readonly configured: boolean
}

/** One policy: rules in evaluation order, and any-of groups that must all match. */
export interface SearchPolicy {
  readonly rules: ReadonlyArray<SearchRule>
  readonly ceiling: ReadonlyArray<ReadonlyArray<string>>
}

/** What to search. */
export interface Search {
  /** Any-of groups of globs a resource must satisfy to be in the set. */
  readonly within: ReadonlyArray<ReadonlyArray<string>>
  readonly policies: ReadonlyArray<SearchPolicy>
  /** When present, only resources at least one of these globs selects. */
  readonly touching?: ReadonlyArray<string> | undefined
  /** Which resources operations of this action can have. */
  readonly naming: Naming
  /**
   * How finely outcomes are told apart. `decision` needs the fewest states.
   * `silence` also separates a written `ask` from no rule at all. `rule`
   * separates every rule that settles an `ask` or a `deny`.
   */
  readonly detail: "decision" | "silence" | "rule"
  /** Globs already proven to select the whole set. */
  readonly proven: ReadonlySet<string>
  readonly maxLength: number
  readonly maxWork: number
}

/** The shortest resource with one outcome, and each policy's decision for it. */
export interface Example {
  readonly resource: string
  readonly decisions: ReadonlyArray<Permission.RuleEffect>
}

/** Every outcome found, and whether the search finished. */
export interface Explored {
  readonly examples: ReadonlyArray<Example>
  readonly complete: boolean
  readonly states: number
  readonly work: number
}

/** A decision, or `silent`: the default `ask` of a resource no rule selects. */
type Effect = Permission.RuleEffect | "silent"

const decisionOf = (effect: Effect): Permission.RuleEffect => effect === "silent" ? "ask" : effect

/** What a policy has settled so far, given the resource read so far. */
interface Side {
  /** Effect of the last rule already certain to match. */
  readonly effect: Effect
  /** The first live rule that could still override `effect`. */
  readonly floor: number
  /** Configured policy currently settles on `deny`. */
  readonly veto: boolean
  /** The first live configured rule that could still change `veto`. */
  readonly vetoFloor: number
  /** Ceiling groups not yet certain to match. */
  readonly open: ReadonlyArray<number>
  /** The rule behind a certain `ask` or `deny`; {@link NO_RULE} for silence or an `allow`. */
  readonly by: number
  /** The configured rule behind `veto`. */
  readonly vetoBy: number
}

const NO_RULE = -1
const CEILING = -2

interface State {
  /** Live positions, one integer per (glob, position), ascending. */
  readonly items: ReadonlyArray<number>
  readonly sides: ReadonlyArray<Side>
  readonly open: ReadonlyArray<number>
  readonly touched: boolean
  /** Where the resource so far stands in the naming automaton. */
  readonly name: number
  readonly depth: number
  readonly parent: State | undefined
  readonly unit: number
}

const letters = Array.from("abcdefghijklmnopqrstuvwxyz0123456789-_", (x) => x.charCodeAt(0))

/** A code unit outside `taken`: it stands for every unit neither a live glob nor the naming singles out. */
const other = (taken: ReadonlySet<number>): number => {
  for (const letter of letters) if (!taken.has(letter)) return letter
  // No naming singles out a unit past ASCII, and a glob is too short to name them all.
  let unit = 161
  while (taken.has(unit)) unit += 1
  return unit
}

const textOf = (state: State): string => {
  const units: Array<string> = []
  for (let at: State | undefined = state; at?.parent !== undefined; at = at.parent) {
    units.push(String.fromCharCode(at.unit))
  }
  return units.reverse().join("")
}

/** Searches the set for one shortest resource per outcome. */
export const explore = (search: Search): Explored => {
  const { detail, maxWork, naming, policies, proven } = search
  const perRule = detail === "rule"
  const globs: Array<Glob> = []
  const start: Array<number> = []
  const ids = new Map<string, number>()
  const elementAt: Array<number> = []
  const globAt: Array<number> = []
  const intern = (text: string): number => {
    const known = ids.get(text)
    if (known !== undefined) return known
    const glob = compile(text)
    const id = globs.push(glob) - 1
    ids.set(text, id)
    start.push(elementAt.length)
    // One slot past the last element: the accepting position.
    for (let position = 0; position <= glob.elements.length; position += 1) {
      elementAt.push(glob.elements[position] ?? Number.NaN)
      globAt.push(id)
    }
    return id
  }
  const sideGlobs = policies.map((policy) => policy.rules.map((rule) => intern(rule.resource)))
  const ceilings = policies.map((policy) => policy.ceiling.map((group) => group.map(intern)))
  const within = search.within.map((group) => group.map(intern))
  const touching = search.touching === undefined ? undefined : new Set(search.touching.map(intern))
  /** The rules of each policy that use each glob, so a step costs what is live, not what is written. */
  const rulesOf = sideGlobs.map((at) => {
    const table = globs.map((): Array<number> => [])
    for (const [rule, id] of at.entries()) table[id]!.push(rule)
    return table
  })

  /** Accepting positions: the end, and the bare-command position. */
  const ends = (item: number): boolean => {
    const id = globAt[item]!
    const position = item - start[id]!
    return position === globs[id]!.elements.length || position === globs[id]!.bare
  }

  /** Adds a position and, at a `*`, the position after it. A trailing `*` settles the glob. */
  const enter = (item: number, into: Set<number>, settled: Set<number>): void => {
    if (elementAt[item] !== STAR) {
      into.add(item)
      return
    }
    const id = globAt[item]!
    if (item - start[id]! === globs[id]!.elements.length - 1) settled.add(id)
    else into.add(item).add(item + 1)
  }

  let work = 0
  let states = 0

  const stillOpen = (
    groups: ReadonlyArray<ReadonlyArray<number>>,
    open: ReadonlyArray<number>,
    settled: ReadonlySet<number>
  ) => open.filter((group) => !groups[group]!.some((id) => settled.has(id)))
  const reachable = (
    groups: ReadonlyArray<ReadonlyArray<number>>,
    open: ReadonlyArray<number>,
    live: ReadonlySet<number>
  ) => open.every((group) => groups[group]!.some((id) => live.has(id)))
  const meetsTouching = (selected: ReadonlySet<number>): boolean => {
    if (touching === undefined) return true
    for (const id of selected) if (touching.has(id)) return true
    return false
  }

  /** One policy after more of the resource, with the globs it still needs added to `wanted`. */
  const advance = (
    index: number,
    side: Side,
    settled: ReadonlySet<number>,
    live: ReadonlySet<number>,
    wanted: Set<number>
  ): Side => {
    const rules = policies[index]!.rules
    const last = rules.length
    const constant = (effect: Effect, by: number): Side => ({
      effect,
      floor: last,
      veto: false,
      vetoFloor: last,
      open: [],
      by: perRule && effect !== "allow" ? by : NO_RULE,
      vetoBy: NO_RULE
    })
    const open = stillOpen(ceilings[index]!, side.open, settled)
    if (!reachable(ceilings[index]!, open, live)) return constant("deny", CEILING)
    let top = NO_RULE
    let vetoTop = NO_RULE
    for (const id of settled) {
      for (const rule of rulesOf[index]![id]!) {
        if (rule >= side.floor && rule > top) top = rule
        if (rule >= side.vetoFloor && rule > vetoTop && rules[rule]!.configured) vetoTop = rule
      }
    }
    const effect: Effect = top === NO_RULE ? side.effect : rules[top]!.effect
    const by = top === NO_RULE ? side.by : top
    const veto = vetoTop === NO_RULE ? side.veto : rules[vetoTop]!.effect === "deny"
    const vetoBy = vetoTop === NO_RULE ? side.vetoBy : vetoTop
    const from = top === NO_RULE ? side.floor : top + 1
    const vetoFrom = vetoTop === NO_RULE ? side.vetoFloor : vetoTop + 1
    // Move each floor to the rule it really waits on, so equal futures compare equal.
    let floor = last
    let vetoFloor = last
    let agrees = true
    let vetoCanLift = false
    let vetoCanStart = false
    for (const id of live) {
      for (const rule of rulesOf[index]![id]!) {
        if (rule >= from) {
          if (rule < floor) floor = rule
          if (rules[rule]!.effect !== effect) agrees = false
        }
        if (rule >= vetoFrom && rules[rule]!.configured) {
          if (rule < vetoFloor) vetoFloor = rule
          if (rules[rule]!.effect === "deny") vetoCanStart = true
          else vetoCanLift = true
        }
      }
    }
    if (veto && !vetoCanLift) return constant("deny", vetoBy)
    if (effect === "deny" && agrees) return constant("deny", by)
    const vetoMatters = veto || vetoCanStart
    if (!vetoMatters) vetoFloor = last
    for (const group of open) { for (const id of ceilings[index]![group]!) wanted.add(id) }
    if (!vetoMatters && agrees) return { ...constant(effect, by), open }
    for (const id of live) {
      if (rulesOf[index]![id]!.some((rule) => rule >= floor || (rule >= vetoFloor && rules[rule]!.configured))) {
        wanted.add(id)
      }
    }
    return {
      effect,
      floor,
      veto,
      vetoFloor,
      open,
      by: perRule && effect !== "allow" ? by : NO_RULE,
      vetoBy: perRule && veto ? vetoBy : NO_RULE
    }
  }

  /**
   * Folds newly settled globs into the state and drops every position that no
   * longer matters. `known` adds globs proven to select the whole set: they
   * settle rules, never membership of the set itself.
   */
  const settle = (
    moved: Set<number>,
    settled: ReadonlySet<number>,
    from: Pick<State, "sides" | "open" | "touched">,
    next: { readonly name: number; readonly depth: number; readonly parent: State | undefined; readonly unit: number },
    known: ReadonlySet<number> = settled
  ): State | undefined => {
    // Within one glob the last reached `*` absorbs everything before it.
    const lastStar = new Map<number, number>()
    for (const item of moved) {
      const id = globAt[item]!
      if (elementAt[item] === STAR && item > (lastStar.get(id) ?? -1)) lastStar.set(id, item)
    }
    const live = new Set<number>()
    for (const item of moved) {
      const id = globAt[item]!
      if (settled.has(id) || item < (lastStar.get(id) ?? -1)) moved.delete(item)
      else live.add(id)
    }
    const open = stillOpen(within, from.open, settled)
    if (!reachable(within, open, live)) return undefined
    const touched = from.touched || meetsTouching(known)
    if (!touched && !meetsTouching(live)) return undefined
    const wanted = new Set<number>(open.flatMap((group) => within[group]!))
    if (!touched) { for (const id of live) if (touching!.has(id)) wanted.add(id) }
    const sides = from.sides.map((side, index) => advance(index, side, known, live, wanted))
    const items = [...moved].filter((item) => wanted.has(globAt[item]!)).sort((left, right) => left - right)
    return { items, sides, open, touched, ...next }
  }

  const keyOf = (state: State): string =>
    `${state.name};${state.touched ? 1 : 0};${state.open.join()};${
      state.sides.map((side) =>
        [side.effect, side.floor, side.veto ? 1 : 0, side.vetoFloor, side.by, side.vetoBy, ...side.open].join()
      ).join("|")
    };${state.items.join()}`

  const examples = new Map<string, Example>()
  /** Outcomes already shown by a resource with some text in it. */
  const shown = new Set<string>()

  /** The outcome that every resource ending beyond this state shares, if there is one. */
  const constantOutcome = (state: State): string | undefined =>
    state.sides.every((side, index) =>
        side.floor === policies[index]!.rules.length && side.vetoFloor === policies[index]!.rules.length &&
        !side.veto && side.open.length === 0
      )
      ? state.sides.map((side) => `${side.effect}:${side.by}`).join()
      : undefined

  /** Records the outcome of the resource that ends here, when it is in the set. */
  const record = (state: State): void => {
    if (!naming.ends(state.name)) return
    const matched = new Set<number>()
    for (const item of state.items) if (ends(item)) matched.add(globAt[item]!)
    const meets = (groups: ReadonlyArray<ReadonlyArray<number>>, open: ReadonlyArray<number>) =>
      open.every((group) => groups[group]!.some((id) => matched.has(id)))
    if (!meets(within, state.open)) return
    if (!state.touched && !meetsTouching(matched)) return
    const labels: Array<string> = []
    const decisions = state.sides.map((side, index): Permission.RuleEffect => {
      const rules = policies[index]!.rules
      const at = sideGlobs[index]!
      let { effect, veto, by, vetoBy } = side
      for (let rule = side.floor; rule < rules.length; rule += 1) {
        if (matched.has(at[rule]!)) {
          effect = rules[rule]!.effect
          by = rule
        }
      }
      for (let rule = side.vetoFloor; rule < rules.length; rule += 1) {
        if (rules[rule]!.configured && matched.has(at[rule]!)) {
          veto = rules[rule]!.effect === "deny"
          vetoBy = rule
        }
      }
      const outside = !meets(ceilings[index]!, side.open)
      const decision: Effect = outside || veto ? "deny" : effect
      const cause = decision === "allow" ? NO_RULE : outside ? CEILING : veto ? vetoBy : by
      labels.push(`${decision}:${perRule ? cause : NO_RULE}`)
      return decisionOf(decision)
    })
    const outcome = labels.join()
    // An operation on empty text is real but unreadable; prefer a longer example when one exists.
    if (shown.has(outcome) || (examples.has(outcome) && state.depth === 0)) return
    examples.set(outcome, { resource: textOf(state), decisions })
    if (state.depth > 0) shown.add(outcome)
  }

  const everyOpen = (groups: ReadonlyArray<unknown>) => groups.map((_, index) => index)
  const first = new Set<number>()
  const certain = new Set<number>()
  for (const id of ids.values()) enter(start[id]!, first, certain)
  const known = new Set([...certain, ...[...ids].flatMap(([text, id]) => proven.has(text) ? [id] : [])])
  const root = settle(first, certain, {
    sides: policies.map((_, index) => ({
      effect: detail === "decision" ? "ask" : "silent",
      floor: 0,
      veto: false,
      vetoFloor: 0,
      open: everyOpen(ceilings[index]!),
      by: NO_RULE,
      vetoBy: NO_RULE
    })),
    open: everyOpen(within),
    touched: false
  }, { name: naming.start, depth: 0, parent: undefined, unit: 0 }, known)
  if (root === undefined) return { examples: [], complete: true, states, work }

  // The start is left out: text may lead back to it, and that text is a better example than none.
  const seen = new Set<string>()
  const queue: Array<State> = [root]
  for (let head = 0; head < queue.length; head += 1) {
    const state = queue[head]!
    states += 1
    record(state)
    const settledOutcome = constantOutcome(state)
    if (settledOutcome !== undefined && shown.has(settledOutcome)) continue
    // No resource is longer than the package accepts.
    if (state.depth >= search.maxLength) continue

    const byUnit = new Map<number, Array<number>>()
    const always: Array<number> = []
    for (const item of state.items) {
      const element = elementAt[item]!
      if (element === STAR || element === ANY) always.push(item)
      else if (!Number.isNaN(element)) {
        const bucket = byUnit.get(element)
        if (bucket === undefined) byUnit.set(element, [item])
        else bucket.push(item)
      }
    }
    const units = new Set([...byUnit.keys(), ...naming.units])
    for (const unit of [other(units), ...units]) {
      const name = naming.step(state.name, unit)
      if (name === DEAD) continue
      const literal = byUnit.get(unit) ?? []
      work += always.length + literal.length + 1
      const moved = new Set<number>()
      const settled = new Set<number>()
      for (const item of always) {
        if (elementAt[item] === STAR) moved.add(item).add(item + 1)
        else enter(item + 1, moved, settled)
      }
      for (const item of literal) enter(item + 1, moved, settled)
      const next = settle(moved, settled, state, { name, depth: state.depth + 1, parent: state, unit })
      if (next === undefined) continue
      const key = keyOf(next)
      if (seen.has(key)) continue
      seen.add(key)
      queue.push(next)
    }
    if (work > maxWork) return { examples: [...examples.values()], complete: head + 1 === queue.length, states, work }
  }
  return { examples: [...examples.values()], complete: true, states, work }
}
