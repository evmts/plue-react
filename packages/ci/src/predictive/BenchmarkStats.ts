/**
 * Pure statistical uncertainty estimators for Smithers Predictive CI
 * benchmarks: empirical nearest-rank percentiles, exact 95% Wilson score
 * intervals and deterministic seeded paired percentile bootstrap intervals.
 *
 * Pure and portable across Node, Bun, browsers and Cloudflare Workers.
 *
 * @throws {never}
 * @since 1.0.0
 */

import type { LatencySummary, UncertaintyInterval } from "./BenchmarkReportSchema.ts"
import { HARD_GATE_THRESHOLDS } from "./BenchmarkSchema.ts"

const Z_95 = 1.959963984540054

const makePrng = (seed: number): () => number => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/**
 * Nearest-rank empirical percentile returning `null` when fewer than
 * `minSamples` observations are available.
 *
 * @category statistics
 * @since 1.0.0
 * @throws {never}
 */
export const empiricalPercentile = (
  values: ReadonlyArray<number>,
  p: number,
  minSamples = 1
): number | null => {
  if (values.length < Math.max(1, minSamples)) return null
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return sorted[index]!
}

/**
 * Summarize an array of millisecond latency samples with honest sample-size
 * gating (`p95Ms` requires >=20 samples; `p99Ms` requires >=100 samples).
 *
 * @category statistics
 * @since 1.0.0
 * @throws {never}
 */
export const summarizeLatency = (samples: ReadonlyArray<number>): LatencySummary => {
  const n = samples.length
  if (n === 0) {
    return { sampleSize: 0, p50Ms: null, p95Ms: null, p99Ms: null, meanMs: null, maxMs: null }
  }
  let sum = 0
  let max = 0
  for (const value of samples) {
    const clean = Math.max(0, value)
    sum += clean
    if (clean > max) max = clean
  }
  return {
    sampleSize: n,
    p50Ms: empiricalPercentile(samples, 0.5, 1),
    p95Ms: empiricalPercentile(samples, 0.95, HARD_GATE_THRESHOLDS.minPercentileP95Samples),
    p99Ms: empiricalPercentile(samples, 0.99, HARD_GATE_THRESHOLDS.minPercentileP99Samples),
    meanMs: sum / n,
    maxMs: max
  }
}

/**
 * Exact 95% Wilson score confidence interval for a binomial proportion.
 * Returns `null` estimates when `total === 0`.
 *
 * @category statistics
 * @since 1.0.0
 * @throws {never}
 */
export const wilsonInterval95 = (successes: number, total: number): UncertaintyInterval => {
  if (total <= 0) {
    return { point: null, lower95: null, upper95: null, method: "wilson-95", sampleSize: 0 }
  }
  const clamped = Math.max(0, Math.min(total, successes))
  const p = clamped / total
  const z2 = Z_95 * Z_95
  const denom = 1 + z2 / total
  const center = (p + z2 / (2 * total)) / denom
  const half = (Z_95 * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total)) / denom
  return {
    point: p,
    lower95: Math.max(0, Math.min(1, center - half)),
    upper95: Math.max(0, Math.min(1, center + half)),
    method: "wilson-95",
    sampleSize: total
  }
}

/**
 * Deterministic seeded paired percentile bootstrap 95% CI for a quantile speedup
 * ratio `quantile(baselineMs) / quantile(predictiveMs)`.
 *
 * @category statistics
 * @since 1.0.0
 * @throws {never}
 */
export const bootstrapSpeedupInterval95 = (
  baselineMs: ReadonlyArray<number>,
  predictiveMs: ReadonlyArray<number>,
  quantile: number,
  seed: number,
  minSamples = 1,
  resamples = 1000
): UncertaintyInterval => {
  const n = Math.min(baselineMs.length, predictiveMs.length)
  if (n === 0) {
    return { point: null, lower95: null, upper95: null, method: "bootstrap-percentile-95", sampleSize: 0 }
  }
  const baseStat = empiricalPercentile(baselineMs.slice(0, n), quantile, minSamples)
  const predStat = empiricalPercentile(predictiveMs.slice(0, n), quantile, minSamples)
  if (baseStat === null || predStat === null || predStat <= 0) {
    return { point: null, lower95: null, upper95: null, method: "bootstrap-percentile-95", sampleSize: n }
  }
  const point = baseStat / predStat
  if (n === 1) {
    return { point, lower95: null, upper95: null, method: "bootstrap-percentile-95", sampleSize: 1 }
  }
  const rand = makePrng(seed)
  const ratios: Array<number> = []
  const sampleBase = new Array<number>(n)
  const samplePred = new Array<number>(n)
  for (let r = 0; r < resamples; r++) {
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rand() * n)
      sampleBase[i] = baselineMs[idx]!
      samplePred[i] = predictiveMs[idx]!
    }
    const sb = empiricalPercentile(sampleBase, quantile, 1)!
    const sp = empiricalPercentile(samplePred, quantile, 1)!
    if (sp > 0) ratios.push(sb / sp)
  }
  return {
    point,
    lower95: empiricalPercentile(ratios, 0.025, 1),
    upper95: empiricalPercentile(ratios, 0.975, 1),
    method: "bootstrap-percentile-95",
    sampleSize: n
  }
}

/**
 * Deterministic seeded paired percentile bootstrap 95% CI for net compute
 * reduction `(sum(baseline) - sum(predictive)) / sum(baseline)`.
 *
 * @category statistics
 * @since 1.0.0
 * @throws {never}
 */
export const bootstrapComputeReduction95 = (
  baselineComputeMs: ReadonlyArray<number>,
  predictiveComputeMs: ReadonlyArray<number>,
  seed: number,
  resamples = 1000
): UncertaintyInterval => {
  const n = Math.min(baselineComputeMs.length, predictiveComputeMs.length)
  if (n === 0) {
    return { point: null, lower95: null, upper95: null, method: "bootstrap-percentile-95", sampleSize: 0 }
  }
  let baseSum = 0
  let predSum = 0
  for (let i = 0; i < n; i++) {
    baseSum += baselineComputeMs[i]!
    predSum += predictiveComputeMs[i]!
  }
  if (baseSum <= 0) {
    return { point: null, lower95: null, upper95: null, method: "bootstrap-percentile-95", sampleSize: n }
  }
  const point = (baseSum - predSum) / baseSum
  if (n === 1) {
    return { point, lower95: null, upper95: null, method: "bootstrap-percentile-95", sampleSize: 1 }
  }
  const rand = makePrng(seed)
  const draws: Array<number> = []
  for (let r = 0; r < resamples; r++) {
    let sb = 0
    let sp = 0
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rand() * n)
      sb += baselineComputeMs[idx]!
      sp += predictiveComputeMs[idx]!
    }
    if (sb > 0) draws.push((sb - sp) / sb)
  }
  return {
    point,
    lower95: empiricalPercentile(draws, 0.025, 1),
    upper95: empiricalPercentile(draws, 0.975, 1),
    method: "bootstrap-percentile-95",
    sampleSize: n
  }
}
