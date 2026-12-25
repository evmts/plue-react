/**
 * The strongest gate that fits the current stack: run both agents through
 * `Runner.run` a fixed number of times, then put an interval on the difference.
 *
 * It answers the same question as `Duel`, with the usual limits of a fixed-size
 * test: the size is chosen before the noise is known, every case is paid for,
 * and the risk holds only if the result is looked at exactly once.
 */

import type { Runner } from "@smthrs/evals"
import type * as ScoreGate from "@smthrs/scorers/ScoreGate"
import type { Draw, Plan } from "./Evidence.ts"

/** The one-sided critical value for `risk` with `freedom` degrees of freedom. */
const critical = (risk: number, freedom: number): number => {
  // Bisection on the normal tail, integrated with Simpson's rule.
  const tail = (at: number): number => {
    const width = (12 - at) / 400
    let sum = 0
    for (let step = 0; step <= 400; step++) {
      const x = at + step * width
      sum += Math.exp(-x * x / 2) * (step === 0 || step === 400 ? 1 : step % 2 === 1 ? 4 : 2)
    }
    return sum * width / 3 / Math.sqrt(2 * Math.PI)
  }
  let low = 0
  let high = 8
  for (let step = 0; step < 40; step++) {
    const middle = (low + high) / 2
    if (tail(middle) > risk) low = middle
    else high = middle
  }
  // The leading correction for an estimated standard deviation.
  return low + (low ** 3 + low) / (4 * freedom)
}

const cache = new Map<string, number>()
const criticalOf = (risk: number, freedom: number): number => {
  const key = `${risk}/${freedom}`
  const value = cache.get(key) ?? critical(risk, freedom)
  cache.set(key, value)
  return value
}

const mean = (values: ReadonlyArray<number>): number => values.reduce((sum, value) => sum + value, 0) / values.length

const variance = (values: ReadonlyArray<number>): number => {
  const centre = mean(values)
  return values.reduce((sum, value) => sum + (value - centre) ** 2, 0) / (values.length - 1)
}

/** The mean and the distance to its one-sided bound. Repeated trials remove the spread between cases. */
const bound = (cases: ReadonlyArray<ReadonlyArray<number>>, risk: number): readonly [number, number] => {
  const means = cases.map(mean)
  const trials = cases[0]!.length
  const error = trials > 1
    ? Math.sqrt(mean(cases.map(variance)) / (cases.length * trials))
    : Math.sqrt(variance(means) / cases.length)
  return [mean(means), criticalOf(risk, cases.length * Math.max(1, trials - 1)) * error]
}

/** Pairs the two runs trial by trial, with a missing score bounded as `Duel` bounds it. */
export const pair = (baseline: Runner.RunResult, candidate: Runner.RunResult): ReadonlyArray<ReadonlyArray<Draw>> => {
  const trials = Math.max(...[...baseline.cases, ...candidate.cases].map((item) => item.observations.length), 1)
  return baseline.cases.map((item, index) =>
    Array.from({ length: trials }, (_, trial) => {
      const old = item.observations[trial]
      const fresh = candidate.cases[index]!.observations[trial]
      const low = fresh?.kind === "score" ? fresh.score : 0
      const high = fresh?.kind === "score" ? fresh.score : 1
      return {
        lo: low - (old?.kind === "score" ? old.score : 1),
        hi: high - (old?.kind === "score" ? old.score : 0)
      }
    })
  )
}

export const decide = (cases: ReadonlyArray<ReadonlyArray<Draw>>, plan: Plan): ScoreGate.Verdict => {
  const [low, lowMargin] = bound(cases.map((draws) => draws.map((draw) => draw.lo)), plan.passRisk)
  const [high, highMargin] = bound(cases.map((draws) => draws.map((draw) => draw.hi)), plan.failRisk)
  if (high + highMargin < 0) return { _tag: "Failed", reasons: ["worse than the baseline"], inconclusive: [] }
  if (low - lowMargin > -plan.margin) return { _tag: "Passed", inconclusive: [] }
  return { _tag: "Inconclusive", reasons: [`cannot rule out a drop of ${plan.margin}`] }
}

export const check = (baseline: Runner.RunResult, candidate: Runner.RunResult, plan: Plan): ScoreGate.Verdict =>
  decide(pair(baseline, candidate), plan)
