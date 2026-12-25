/**
 * Pairs the nodes of two plans exactly as `PlanDiff.diff` does, over only the
 * nodes the two plans do not visibly share.
 *
 * A run both trees list holds the same ids under the same keys, and ids are
 * unique inside a plan, so `PlanDiff`'s first pass pairs each of its nodes
 * with itself and no later pass can touch them. Leaving those runs out
 * therefore changes no answer. `test/PlanHistory.fuzz.test.ts` holds this
 * against the real `PlanDiff.diff`.
 */
import type { Binding, Run, Token } from "./Codec.ts"

/** One node of one plan, as the history lists it. */
export interface Entry extends Binding {
  readonly id: string
  readonly declaration: Token
  readonly generation: number
  readonly ordinal: number
}

/** A node of the newer plan with the older node it is the same step as. */
export interface Pair {
  readonly before: Entry
  readonly after: Entry
}

export interface Pairing {
  readonly pairs: ReadonlyArray<Pair>
  readonly added: ReadonlyArray<Entry>
  readonly removed: ReadonlyArray<Entry>
}

/** Same id and key, then same key under any id, then same id under another key. */
export const pair = (before: ReadonlyArray<Entry>, after: ReadonlyArray<Entry>): Pairing => {
  const byId = new Map(before.map((entry) => [entry.id, entry]))
  const partner = new Map<Entry, Entry>()
  const taken = new Set<Entry>()
  const take = (next: Entry, previous: Entry) => {
    partner.set(next, previous)
    taken.add(previous)
  }
  for (const next of after) {
    const previous = byId.get(next.id)
    if (previous?.key === next.key) take(next, previous)
  }
  const byKey = new Map<Token, Array<Entry>>()
  for (const previous of before) {
    if (taken.has(previous)) continue
    const same = byKey.get(previous.key)
    if (same === undefined) byKey.set(previous.key, [previous])
    else same.push(previous)
  }
  for (const next of after) {
    if (partner.has(next)) continue
    const previous = byKey.get(next.key)?.shift()
    if (previous !== undefined) take(next, previous)
  }
  for (const next of after) {
    if (partner.has(next)) continue
    const previous = byId.get(next.id)
    if (previous !== undefined && !taken.has(previous)) take(next, previous)
  }
  return {
    pairs: after.flatMap((next) => {
      const previous = partner.get(next)
      return previous === undefined ? [] : [{ before: previous, after: next }]
    }),
    added: after.filter((next) => !partner.has(next)),
    removed: before.filter((previous) => !taken.has(previous))
  }
}

/** A run with the position of its first node. */
export interface PlacedRun extends Run {
  readonly start: number
}

export const place = (runs: ReadonlyArray<Run>): ReadonlyArray<PlacedRun> => {
  let start = 0
  return runs.map((run) => {
    const placed = { ...run, start }
    start += run.count
    return placed
  })
}

export const identity = (run: Run): string => run.leaves + run.keys

/** The runs of each tree that the other does not list. */
export const unshared = (before: ReadonlyArray<PlacedRun>, after: ReadonlyArray<PlacedRun>) => {
  const inBefore = new Set(before.map(identity))
  const inAfter = new Set(after.map(identity))
  return {
    before: before.filter((run) => !inAfter.has(identity(run))),
    after: after.filter((run) => !inBefore.has(identity(run)))
  }
}

/**
 * Whether the steps two plans share come in a different order.
 *
 * Shared runs stand for all their nodes; every other paired node stands for
 * itself. Added and removed nodes are skipped, so inserting a step is not a
 * reorder.
 */
export const reordered = (
  before: ReadonlyArray<PlacedRun>,
  after: ReadonlyArray<PlacedRun>,
  pairing: Pairing
): boolean => {
  const inAfter = new Set(after.map(identity))
  const inBefore = new Set(before.map(identity))
  const partnerAt = new Map(pairing.pairs.map(({ after: next, before: previous }) => [previous.ordinal, next.ordinal]))
  const pairedAfter = new Set(partnerAt.values())
  const sequence = (runs: ReadonlyArray<PlacedRun>, other: ReadonlySet<string>, name: (ordinal: number) => number | undefined) =>
    runs.flatMap((run): ReadonlyArray<number | string> => {
      if (other.has(identity(run))) return [identity(run)]
      return Array.from({ length: run.count }, (_, index) => name(run.start + index)).filter((ordinal) =>
        ordinal !== undefined
      )
    })
  const older = sequence(before, inAfter, (ordinal) => partnerAt.get(ordinal))
  const newer = sequence(after, inBefore, (ordinal) => pairedAfter.has(ordinal) ? ordinal : undefined)
  return older.length !== newer.length || older.some((entry, index) => entry !== newer[index])
}
