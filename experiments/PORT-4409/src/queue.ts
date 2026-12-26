/**
 * The planner of the evidence queue.
 *
 * There are no runs and no trains. The planner asks what each check would read with the waiting changes applied, and
 * says which changes can land now, which are broken and by whose doing, which must wait for the target to be repaired,
 * and which executions are worth doing next, best first. It is one pure function of its input. Nothing it answers is
 * trusted: a landing goes through `certify`.
 */

import type { Key, Verdict, View } from "./evidence.ts"
import { certify, differing } from "./evidence.ts"

/** What the planner is told. */
export interface Situation {
  /** Changes a person has approved, in landing order. */
  readonly ready: ReadonlyArray<number>
  /** Changes nobody has approved yet. They are looked at with idle machines and never land. */
  readonly proposed: ReadonlyArray<number>
  /** The view of the target's tip with these changes applied in order; `undefined` when they do not apply. */
  readonly view: (changes: ReadonlyArray<number>) => View | undefined
  readonly verdict: (key: Key) => Verdict
  /** How often a later change that shares a check has landed before this one. */
  readonly overtaken: (change: number) => number
  /** Whether the key is being executed now. Only the order of `wants` depends on it. */
  readonly running: (key: Key) => boolean
  /** The predicted seconds of a check. Only the order of `wants` depends on it. */
  readonly seconds: (check: number) => number
}

/** The planner's settings. */
export interface Settings {
  /** How many changes one execution of a shared check covers when nothing has failed. */
  readonly batch: number
  /** After this many overtakings a change is no longer passed by later changes that share a check with it. */
  readonly patience: number
}

export const defaults: Settings = { batch: 4, patience: 4 }

/** One execution worth doing: a check, on the target's tip with `changes` applied. */
export interface Want {
  readonly key: Key
  readonly check: number
  readonly changes: ReadonlyArray<number>
  /** Nobody waits for it: worth a machine that is idle, and stopped when a machine is needed. */
  readonly spare: boolean
}

/** A change that broke a check: the check fails with the change (twice) and passes without it. */
export interface Blame {
  readonly change: number
  /** `undefined` when the change does not apply on the target's tip. */
  readonly check: number | undefined
  readonly failing: Key | undefined
  /** `undefined` when the target does not have the check: the change brought it, failing. */
  readonly passing: Key | undefined
}

export interface Decision {
  /** Changes to land now, in order, as one movement of the target. */
  readonly land: ReadonlyArray<number>
  /** Earlier changes that share a check with a landing change and stay behind. */
  readonly overtook: ReadonlyArray<number>
  readonly blame: ReadonlyArray<Blame>
  /** Changes that wait, blameless, because this check already fails on the target without them. */
  readonly held: ReadonlyArray<{ readonly change: number; readonly check: number }>
  /** Best first, without repeats and without settled keys. */
  readonly wants: ReadonlyArray<Want>
}

export const decide = (settings: Settings, situation: Situation): Decision => {
  const { ready, verdict, view } = situation
  const tip = view([])!
  const place = new Map(ready.map((change, index) => [change, index]))

  // What each change does to the checks, alone on the tip.
  const alone = new Map<number, View>()
  const reads = new Map<number, ReadonlySet<number>>()
  for (const change of ready) {
    const seen = view([change])
    if (seen === undefined) continue
    alone.set(change, seen)
    reads.set(change, new Set(differing(tip, seen)))
  }

  // The group: every ready change, in order, that makes no check fail in the company of those before it. A failure
  // removes one change from the group and touches nobody who shares no check with it.
  const group: Array<number> = []
  const views: Array<View> = [tip]
  const skipped = new Map<number, number | undefined>()
  for (const change of ready) {
    const before = views.at(-1)!
    const after = view([...group, change])
    if (after === undefined) {
      skipped.set(change, undefined)
      continue
    }
    const added = differing(before, after)
    const broken = added.find((check) => after.has(check) && verdict(after.get(check)!) === "fail")
    if (broken !== undefined) {
      skipped.set(change, broken)
      continue
    }
    if (!reads.has(change)) reads.set(change, new Set(added))
    group.push(change)
    views.push(after)
  }

  // Who broke it. A skipped change is blamed only on a comparison: the check fails with it alone and passes without it.
  // A change that needs an earlier one is in the group with it, so it is never judged alone.
  const blame: Array<Blame> = []
  const held: Array<{ readonly change: number; readonly check: number }> = []
  const questions: Array<Want> = []
  const suspects: Array<number> = []
  for (const [change, broken] of skipped) {
    const own = alone.get(change)
    if (own === undefined) {
      // It does not apply on the tip. If earlier changes are still on their way, one of them may be what it needs.
      if (!group.some((other) => place.get(other)! < place.get(change)!)) {
        blame.push({ change, check: undefined, failing: undefined, passing: undefined })
      }
      continue
    }
    if (broken === undefined) continue
    const failing = own.get(broken)
    if (failing === undefined || verdict(failing) !== "fail") {
      // It passes alone, or nobody has looked yet: the failure is the company's.
      suspects.push(change)
      continue
    }
    const before = tip.get(broken)
    const without = before === undefined ? "pass" : verdict(before)
    if (without === "pass") blame.push({ change, check: broken, failing, passing: before })
    else if (without === "fail") held.push({ change, check: broken })
    else questions.push({ key: before!, check: broken, changes: [], spare: false })
  }

  // What can land: for each island of the group (changes joined by shared checks) its longest proven beginning, else
  // the first change of it that is proven alone and overtakes nobody who has been overtaken enough.
  const parent = new Map(group.map((change) => [change, change]))
  const root = (change: number): number => {
    let at = change
    while (parent.get(at) !== at) at = parent.get(at)!
    return at
  }
  const claimed = new Map<number, number>()
  for (const change of group) {
    for (const check of reads.get(change)!) {
      const other = claimed.get(check)
      if (other === undefined) claimed.set(check, change)
      else parent.set(root(change), root(other))
    }
  }
  const islands = new Map<number, Array<number>>()
  for (const change of group) islands.set(root(change), [...(islands.get(root(change)) ?? []), change])
  const proven = (changes: ReadonlyArray<number>): boolean => {
    const next = view(changes)
    return next !== undefined && certify({ verdict }, tip, next) !== undefined
  }
  const share = (left: number, right: number): boolean => {
    for (const check of reads.get(left)!) if (reads.get(right)!.has(check)) return true
    return false
  }
  let land: ReadonlyArray<number> = []
  const overtook: Array<number> = []
  const join = (changes: ReadonlyArray<number>): boolean => {
    const next = [...land, ...changes].sort((left, right) => place.get(left)! - place.get(right)!)
    // Islands share no check, so together they are proven when each is. The exception is a check one of them brings
    // along: nobody saw it on the tip, and it may read what another island changes. Then the islands land in turn.
    if (land.length > 0 && !proven(next)) return false
    land = next
    return true
  }
  for (const island of islands.values()) {
    let length = island.length
    while (length > 0 && !proven(island.slice(0, length))) length--
    if (length > 0) {
      join(island.slice(0, length))
      continue
    }
    for (const [index, change] of island.entries()) {
      if (index === 0 || !alone.has(change) || !proven([change])) continue
      const passed = island.slice(0, index).filter((other) => share(other, change))
      if (passed.some((other) => situation.overtaken(other) >= settings.patience)) continue
      if (join([change])) overtook.push(...passed)
      break
    }
  }

  // What to execute, best first. First the comparisons that settle a blame.
  const wants: Array<Want> = []
  const asked = new Set<Key>()
  const want = (check: number, key: Key | undefined, changes: ReadonlyArray<number>, spare = false): void => {
    if (key === undefined || asked.has(key)) return
    const known = verdict(key)
    if (known === "pass" || known === "fail") return
    asked.add(key)
    wants.push({ key, check, changes, spare })
  }
  for (const question of questions) want(question.check, question.key, question.changes)
  for (const change of suspects) {
    const check = skipped.get(change)!
    for (const member of [change, ...group.filter((other) => reads.get(other)!.has(check))]) {
      want(check, alone.get(member)?.get(check), [member])
    }
  }
  // Then the group. A shared check is executed once per `batch` changes, on the longest beginning it covers. A beginning
  // somebody already looks at stays a stop, so work under way is not thrown away because the group grew.
  const stops: Array<number> = []
  let since = 0
  for (let length = 1; length <= group.length; length++) {
    since++
    const seen = views[length]!
    const started = [...reads.get(group[length - 1]!)!].some((check) => {
      const key = seen.get(check)
      return key !== undefined && (situation.running(key) || verdict(key) === "unconfirmed")
    })
    if (started || since >= settings.batch || length === group.length) {
      stops.push(length)
      since = 0
    }
  }
  for (const length of stops) {
    const seen = views[length]!
    for (const check of differing(tip, seen)) want(check, seen.get(check), group.slice(0, length))
  }
  // Then, with machines nobody else needs, changes alone, cheapest first: a small one need not wait for a large one it
  // shares a check with, and a change that is still being reviewed has its evidence ready when a person approves it. For
  // a change that shares nothing this is the very execution the group asked for.
  const cost = (change: number): number => {
    let total = 0
    for (const check of reads.get(change)!) total += situation.seconds(check)
    return total
  }
  const lone = (changes: ReadonlyArray<number>): void => {
    const cheapest = changes.map((change, index) => ({ change, cost: cost(change), index }))
      .sort((left, right) => left.cost - right.cost || left.index - right.index)
    for (const { change } of cheapest) {
      for (const check of reads.get(change)!) want(check, alone.get(change)?.get(check), [change], true)
    }
  }
  lone([...group, ...suspects])
  for (const change of situation.proposed) {
    const seen = view([change])
    if (seen === undefined) continue
    alone.set(change, seen)
    reads.set(change, new Set(differing(tip, seen)))
  }
  lone(situation.proposed.filter((change) => alone.has(change)))
  return { land, overtook, blame, held, wants }
}
