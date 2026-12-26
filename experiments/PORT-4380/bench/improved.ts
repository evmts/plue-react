/**
 * The best fixed plans I could build on today's stack, with error rates that hold by construction.
 *
 * `committed`: a 10-trial baseline, 3 trials of the new version, 7 more on any case that looks lower, then Fisher's
 * exact test per case (Holm) and one pooled test. Green means "nothing was proven worse".
 *
 * `fresh`: 3 trials of the new version with the old one run beside each failure, then 10 fresh pairs on every case it
 * lost. Green means the same two bounds the sequential engine gives, from exact binomial tails.
 */
import { type Arm, settled, type World } from "./worlds.ts"

const ALPHA = 0.05
/** The share spent on single cases; the pooled test gets the other fifth. */
const CASES = 0.8 * ALPHA
export interface Result {
  readonly exit: 0 | 1 | 5
  readonly runs: number
  readonly worse: ReadonlyArray<number>
}

const logs = [0]
const logFactorial = (n: number): number => {
  for (let at = logs.length; at <= n; at++) logs.push(logs[at - 1]! + Math.log(at))
  return logs[n]!
}
const choose = (n: number, k: number): number => logFactorial(n) - logFactorial(k) - logFactorial(n - k)

/** One-sided Fisher exact test that the new version passes less often. */
export const fisher = (oldPasses: number, oldRuns: number, nextPasses: number, nextRuns: number): number => {
  const passes = oldPasses + nextPasses
  let total = 0
  for (let k = Math.max(0, passes - oldRuns); k <= nextPasses; k++) {
    total += Math.exp(choose(nextRuns, k) + choose(oldRuns, passes - k) - choose(oldRuns + nextRuns, passes))
  }
  return Math.min(1, total)
}
/** P(X <= k) for a binomial. */
export const tail = (n: number, rate: number, k: number): number => {
  let total = 0
  for (let at = 0; at <= k; at++) total += Math.exp(choose(n, at) + at * Math.log(rate) + (n - at) * Math.log(1 - rate))
  return total
}
/** Holm's step-down procedure: which of these are significant with the chance of any mistake at most `level`. */
export const holm = (items: ReadonlyArray<{ readonly index: number; readonly p: number }>, of: number, level: number): ReadonlyArray<number> => {
  const found: Array<number> = []
  for (const [rank, { index, p }] of [...items].sort((left, right) => left.p - right.p).entries()) {
    if (p > level / (of - rank)) break
    found.push(index)
  }
  return found
}
/** The Mantel-Haenszel z for a drop shared by all cases, each compared with itself. */
export const pooled = (tables: ReadonlyArray<readonly [number, number, number, number]>): number => {
  let gap = 0
  let variance = 0
  for (const [oldPasses, oldRuns, nextPasses, nextRuns] of tables) {
    const all = oldRuns + nextRuns
    const passes = oldPasses + nextPasses
    gap += passes * nextRuns / all - nextPasses
    variance += nextRuns * oldRuns * passes * (all - passes) / (all * all * (all - 1))
  }
  return variance === 0 ? 0 : (gap - 0.5) / Math.sqrt(variance)
}
const Z = 2.3263 // the one-sided 1% point

/** Passes, and what the retries cost. */
const passes = (world: World, seed: number, arm: Arm, index: number, from: number, runs: number, spent = { runs: 0 }): number => {
  let total = 0
  for (let nth = from; nth < from + runs; nth++) {
    const one = settled(world, seed, arm, index, nth)
    spent.runs += one.runs
    if (one.answer === "right") total++
  }
  return total
}

export const committed = (world: World, seed: number): Result => {
  const cases = world.next.map((_, index) => index)
  let baseline: ReadonlyArray<number> = []
  let best = -1
  for (let recording = 0; recording < world.recordings; recording++) {
    const tried = cases.map((index) => passes(world, seed, "recorded", index, recording * 10, 10))
    const total = tried.reduce((sum, value) => sum + value, 0)
    if (total > best) [baseline, best] = [tried, total]
  }
  const spent = { runs: 0 }
  const first = cases.map((index) => passes(world, seed, "next", index, 0, 3, spent))
  const items = cases.map((index) => {
    if (first[index]! / 3 >= baseline[index]! / 10) return { index, p: 1 }
    return { index, p: fisher(baseline[index]!, 10, first[index]! + passes(world, seed, "next", index, 3, 7, spent), 10) }
  })
  const worse = holm(items, cases.length, CASES)
  const spread = pooled(cases.map((index) => [baseline[index]!, 10, first[index]!, 3])) > Z
  return { exit: worse.length > 0 || spread ? 1 : 0, runs: spent.runs, worse }
}

export const fresh = (world: World, seed: number, caseDrop = 2 / 3, margin = 0.1): Result => {
  const cases = world.next.map((_, index) => index)
  const spent = { runs: 0 }
  const passed = (arm: Arm, index: number, nth: number) => passes(world, seed, arm, index, nth, 1, spent) === 1
  const oldRuns = cases.map(() => 0)
  const lost = cases.map((index) => {
    let total = 0
    for (let nth = 0; nth < 3; nth++) {
      if (!passed("next", index, nth) && passed("old", index, oldRuns[index]!++)) total++
    }
    return total
  })
  const again = cases.filter((index) => lost[index]! > 0).map((index) => {
    let losses = lost[index]!
    let old = 0
    let next = 0
    for (let nth = 0; nth < 10; nth++) {
      const newer = passed("next", index, 3 + nth)
      const older = passed("old", index, oldRuns[index]! + nth)
      if (newer) next++
      if (older) old++
      if (older && !newer) losses++
    }
    return { index, losses, table: [old, 10, next, 10] as const, p: fisher(old, 10, next, 10) }
  })
  const worse = holm(again, again.length, CASES)
  if (worse.length > 0 || pooled(again.map((item) => item.table)) > Z) return { exit: 1, runs: spent.runs, worse }
  // Two chances to clear a case, 3 of 3 clean or few enough losses in 13, share the 5%.
  const left = ALPHA - tail(3, caseDrop, 0)
  const casesHold = again.every((item) => tail(13, caseDrop, item.losses) <= left)
  const suiteHolds = tail(3 * cases.length, margin, lost.reduce((sum, value) => sum + value, 0)) <= ALPHA
  return { exit: casesHold && suiteHolds ? 0 : 5, runs: spent.runs, worse }
}
