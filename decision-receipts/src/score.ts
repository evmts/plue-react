import type { Outcome, Pair } from "./run.ts"

const rate = (rows: ReadonlyArray<Outcome>, flagged: (row: Outcome) => boolean) => {
  const affected = rows.filter((row) => row.affected)
  const unaffected = rows.filter((row) => !row.affected)
  return {
    affectedFlagged: affected.filter(flagged).length,
    affected: affected.length,
    unaffectedFlagged: unaffected.filter(flagged).length,
    unaffected: unaffected.length,
    missed: affected.filter((row) => !flagged(row)).map((row) => row.run),
    falselyFlagged: unaffected.filter(flagged).map((row) => row.run)
  }
}

export const score = (rows: ReadonlyArray<Outcome>) => ({
  receipts: rate(rows, (row) => row.flagged),
  undeclared: rate(rows, (row) => row.baselineFlagged.undeclared),
  record: rate(rows, (row) => row.baselineFlagged.record),
  directory: rate(rows, (row) => row.baselineFlagged.directory)
})

export const median = (values: ReadonlyArray<number>): number => {
  const sorted = [...values].sort((a, b) => a - b)
  const middle = sorted.length >> 1
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2
}

/** Median paired difference over the median control time, with a seeded bootstrap 95% interval. */
export const overhead = (pairs: ReadonlyArray<Pair>) => {
  const control = median(pairs.map((pair) => pair.withoutMs))
  const differences = pairs.map((pair) => pair.withMs - pair.withoutMs)
  let state = 35
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 2 ** 32
  }
  const resampled = Array.from(
    { length: 2000 },
    () => median(differences.map(() => differences[Math.floor(random() * differences.length)]!))
  ).sort((a, b) => a - b)
  const extraMs = median(differences)
  return {
    pairs: pairs.length,
    controlMedianMs: control,
    extraMedianMs: extraMs,
    extraMs95: [resampled[50]!, resampled[1949]!] as const,
    fraction: extraMs / control,
    fraction95: [resampled[50]! / control, resampled[1949]! / control] as const
  }
}
