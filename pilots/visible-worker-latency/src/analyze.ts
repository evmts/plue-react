/** Turns page records into the pilot's numbers and its decision. Pure, so a recorded run replays exactly. */
import { cases, chosenEstimator, estimators, repeats, thresholds, type Truth, truths } from "./protocol.ts"
import type { Interaction, Run } from "./record.ts"

/** Nearest-rank quantile. */
export const quantile = (values: ReadonlyArray<number>, share: number): number => {
  if (values.length === 0) throw new Error("no values")
  return values.toSorted((a, b) => a - b)[Math.max(0, Math.ceil(share * values.length) - 1)]!
}
const median = (values: ReadonlyArray<number>): number => quantile(values, 0.5)
const spread = (values: ReadonlyArray<number>): number => Math.max(...values) - Math.min(...values)

export interface Inp {
  readonly low: number
  readonly high: number
}

/**
 * INP for one page visit: the longest interaction, skipping one for every 50. The browser never reports
 * an interaction under 16 ms, so a page with none gives the range 0 to 16 rather than a made-up number.
 */
export const inp = (durations: ReadonlyArray<number>, interactionCount: number): Inp => {
  const value = durations.toSorted((a, b) => b - a)[Math.floor(interactionCount / 50)]
  return value === undefined ? { low: 0, high: 16 } : { low: value, high: value }
}

const share = (hits: number, total: number): number => total === 0 ? 0 : hits / total

/** Signed probe error against one ground truth, for interactions that were captured. */
const errors = (
  interactions: ReadonlyArray<Interaction>,
  estimator: (typeof estimators)[number],
  truth: Truth
): ReadonlyArray<number> =>
  interactions.flatMap((one) => {
    const at = one[truth]
    return at === null ? [] : [one.probe[estimator] - at]
  })

/** A missing capture counts as a miss. */
const agreement = (
  interactions: ReadonlyArray<Interaction>,
  estimator: (typeof estimators)[number],
  truth: Truth
): number =>
  share(
    errors(interactions, estimator, truth).filter((error) => Math.abs(error) <= thresholds.probeErrorMs).length,
    interactions.length
  )

const latencies = (interactions: ReadonlyArray<Interaction>, truth: Truth): ReadonlyArray<number> =>
  interactions.flatMap((one) => {
    const at = one[truth]
    return at === null ? [] : [at - one.start]
  })

const summary = (values: ReadonlyArray<number>) => ({
  p50: quantile(values, 0.5),
  p95: quantile(values, 0.95),
  max: Math.max(...values)
})

export const analyze = (runs: ReadonlyArray<Run>) => {
  const byCase = new Map(cases.map(({ name }) => [
    name,
    runs.filter((run) => run.case === name).toSorted((a, b) => a.repeat - b.repeat)
  ]))
  for (const [name, visits] of byCase) {
    if (visits.length !== repeats || visits.some(({ repeat }, index) => repeat !== index)) {
      throw new Error(`${name} needs repeats 0 to ${repeats - 1}`)
    }
    if (visits.some((run) => truths.some((truth) => latencies(run.interactions, truth).length === 0))) {
      throw new Error(`${name} has a repeat with no captured frames`)
    }
  }

  const inOrder = runs.toSorted((a, b) => a.startedAt - b.startedAt)
  if (inOrder.some((run, index) => index > 0 && run.startedAt < inOrder[index - 1]!.endedAt)) {
    throw new Error("page visits overlapped, so their timings are not comparable")
  }

  const table = cases.map((one) => {
    const visits = byCase.get(one.name)!
    const all = visits.flatMap(({ interactions }) => interactions)
    return {
      case: one.name,
      primary: one.primary,
      interactions: all.length,
      captured: all.filter(({ capturedAt }) => capturedAt !== null).length,
      visible: {
        capturedAt: summary(latencies(all, "capturedAt")),
        receivedAt: summary(latencies(all, "receivedAt"))
      },
      medians: {
        capturedAt: visits.map((run) => median(latencies(run.interactions, "capturedAt"))),
        receivedAt: visits.map((run) => median(latencies(run.interactions, "receivedAt")))
      },
      agreement: {
        capturedAt: agreement(all, chosenEstimator, "capturedAt"),
        receivedAt: agreement(all, chosenEstimator, "receivedAt")
      },
      probe: summary(all.map(({ probe, start }) => probe[chosenEstimator] - start)),
      mainThreadAck: summary(all.map(({ ackAt, start }) => ackAt - start)),
      inp: visits.map((run) => inp(run.durations, run.interactionCount))
    }
  })
  const row = (name: string) => table.find((one) => one.case === name)!

  const primary = cases.filter((one) => one.primary)
    .flatMap(({ name }) => byCase.get(name)!.flatMap(({ interactions }) => interactions))
  const candidates = estimators.map((estimator) => ({
    estimator,
    ...Object.fromEntries(truths.map((truth) => {
      const found = errors(primary, estimator, truth)
      return [truth, {
        share: agreement(primary, estimator, truth),
        p05: quantile(found, 0.05),
        p50: median(found),
        p95: quantile(found, 0.95)
      }]
    })) as Record<Truth, { share: number; p05: number; p50: number; p95: number }>
  }))

  const probeShare = Math.min(...truths.map((truth) => agreement(primary, chosenEstimator, truth)))
  const base = row("worker-0")
  const slow = row("worker-200")
  const reflected = slow.inp.map((value, repeat) => ({
    low: value.low - base.inp[repeat]!.high,
    high: value.high - base.inp[repeat]!.low
  }))

  const unstable: Array<string> = []
  for (const one of table) {
    if (!one.primary) continue
    if (share(one.captured, one.interactions) < thresholds.stableCapturedShare) {
      unstable.push(`${one.case}: frames missing`)
    }
    for (const truth of truths) {
      if (spread(one.medians[truth]) > thresholds.stableMedianSpreadMs) {
        unstable.push(`${one.case}: ${truth} medians differ between repeats`)
      }
    }
  }
  for (const { name, primary: counted, workerDelay } of cases) {
    if (!counted || workerDelay === 0) continue
    for (const truth of truths) {
      const added = row(name).visible[truth].p50 - base.visible[truth].p50
      if (Math.abs(added - workerDelay) > thresholds.stableDelayErrorMs) {
        unstable.push(`${name}: ${truth} shows ${added.toFixed(1)} ms of a ${workerDelay} ms delay`)
      }
    }
  }

  const injected = 200
  // Kill and go both use the end of the censored range that makes them harder to reach.
  const inpReflects = reflected.every(({ low }) => low >= thresholds.killReflectedShare * injected)
  const inpMisses = reflected.every(({ high }) => injected - high >= thresholds.goMissedMs)
  const outcome = unstable.length > 0 || inpReflects
    ? "kill"
    : inpMisses && probeShare >= thresholds.probeShare
    ? "go"
    : "inconclusive"
  return {
    outcome: outcome as "go" | "kill" | "inconclusive",
    estimator: chosenEstimator,
    probeShare,
    inpReflectedOf200: reflected,
    unstable,
    cases: table,
    candidates,
    conditions: {
      browsers: [...new Set(runs.map(({ browser }) => browser))],
      loadAverage: { min: Math.min(...runs.map(({ load }) => load.before)), max: Math.max(...runs.map(({ load }) => load.after)) },
      maxClockSkewMs: Math.max(...runs.map(({ clockSkew }) => Math.abs(clockSkew))),
      undecodedFrames: runs.reduce((sum, run) => sum + run.undecodedFrames, 0)
    }
  }
}
export type Report = ReturnType<typeof analyze>
