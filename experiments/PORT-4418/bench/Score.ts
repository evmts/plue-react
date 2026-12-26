/**
 * How well a grouping of failures matches their known causes, over pairs of
 * failures: of the pairs put together, how many share a cause (`precision`);
 * of the pairs that share a cause, how many were put together (`recall`); and
 * the adjusted Rand index, which is 1 for a perfect grouping and about 0 for
 * a random one.
 */

import * as Fingerprint from "../src/Fingerprint.ts"

export interface Score {
  readonly precision: number
  readonly recall: number
  readonly f1: number
  readonly adjustedRand: number
  readonly groups: number
  readonly causes: number
}

const pairs = (count: number): number => (count * (count - 1)) / 2

export const score = (group: ReadonlyArray<string>, cause: ReadonlyArray<string>): Score => {
  const tally = (keys: ReadonlyArray<string>) => {
    const counts = new Map<string, number>()
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
    return counts
  }
  const sum = (counts: ReadonlyMap<string, number>) => [...counts.values()].reduce((total, count) => total + pairs(count), 0)
  const groups = tally(group)
  const causes = tally(cause)
  const together = sum(groups)
  const same = sum(causes)
  const both = sum(tally(group.map((key, index) => JSON.stringify([key, cause[index]]))))
  const precision = together === 0 ? 1 : both / together
  const recall = same === 0 ? 1 : both / same
  const expected = (together * same) / pairs(group.length)
  return {
    precision,
    recall,
    f1: precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall),
    adjustedRand: (both - expected) / ((together + same) / 2 - expected),
    groups: groups.size,
    causes: causes.size
  }
}

/** Each failure's group: its cause, as the index and the plain SQL would give it. */
export const groupsOf = (
  rows: ReadonlyArray<{ readonly action: string; readonly tag: string; readonly message: string }>,
  shapeOf = Fingerprint.shapeOf,
  threshold?: number
): ReadonlyArray<string> => {
  const shapes = rows.map(({ action, message, tag }) => ({ action, tag, text: shapeOf(message) }))
  const distinct = [...new Map(shapes.map((shape) => [JSON.stringify(shape), shape])).values()]
  const group = new Map<string, string>()
  for (const { members, text } of Fingerprint.consolidate(distinct, threshold)) {
    for (const member of members) group.set(JSON.stringify(distinct[member]), `${members[0]} ${text}`)
  }
  return shapes.map((shape) => group.get(JSON.stringify(shape))!)
}
