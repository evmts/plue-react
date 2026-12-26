/**
 * The best answer the current stack could give: the same whole lanes, run side
 * by side, a number of rounds chosen in advance, and textbook intervals at the
 * end. Exact binomial for disagreeing verdicts (McNemar), Student's t for log
 * ratios. Judged against the same bar and error rate as the candidate.
 */

const logGamma = (x) => {
  // Stirling's series, shifted up until it is accurate.
  let shift = 0
  let z = x
  while (z < 12) shift += Math.log(z++)
  const inverse = 1 / (z * z)
  const series = (1 / 12 - inverse * (1 / 360 - inverse * (1 / 1260 - inverse / 1680))) / z
  return (z - 0.5) * Math.log(z) - z + Math.log(2 * Math.PI) / 2 + series - shift
}

/** Regularised incomplete beta by the hypergeometric series, using symmetry to keep it converging. */
export const betaCdf = (x, a, b) => {
  if (x <= 0) return 0
  if (x >= 1) return 1
  if (x > (a + 1) / (a + b + 2)) return 1 - betaCdf(1 - x, b, a)
  let term = 1
  let sum = 1
  for (let n = 0; n < 100_000 && term > 1e-16 * sum; n += 1) {
    term *= (x * (a + b + n)) / (a + 1 + n)
    sum += term
  }
  const front = logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x)
  return Math.min(1, (Math.exp(front) * sum) / a)
}

const invert = (cdf, target, low, high) => {
  for (let step = 0; step < 80; step += 1) {
    const middle = (low + high) / 2
    if (cdf(middle) < target) low = middle
    else high = middle
  }
  return (low + high) / 2
}

/** Clopper-Pearson interval for the odds that a disagreement favours the candidate, as log odds. */
export const verdictInterval = ({ losses, wins }, alpha) => {
  const odds = (p) => Math.log(p / (1 - p))
  return {
    low: wins === 0 ? -Infinity : odds(invert((x) => betaCdf(x, wins, losses + 1), alpha / 2, 0, 1)),
    high: losses === 0 ? Infinity : odds(invert((x) => betaCdf(x, wins + 1, losses), 1 - alpha / 2, 0, 1))
  }
}

const tCdf = (t, df) => {
  const tail = betaCdf(df / (df + t * t), df / 2, 0.5) / 2
  return t > 0 ? 1 - tail : tail
}

export const meanInterval = (values, alpha) => {
  const n = values.length
  const mean = values.reduce((sum, value) => sum + value, 0) / n
  const spread = Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (n - 1))
  const reach = invert((t) => tCdf(t, n - 1), 1 - alpha / 2, 0, 100) * spread / Math.sqrt(n)
  return { low: mean - reach, high: mean + reach }
}

/** The candidate's decision rule, applied once to fixed-size intervals. */
export const assessFixed = (seen, needs, alpha) => {
  const keys = {}
  for (const key of ["resolved", "cost", "time"]) {
    const raw = key === "resolved" ? verdictInterval(seen, alpha / 3) : meanInterval(seen[key], alpha / 3)
    const { high, low } = key === "resolved" ? raw : { low: -raw.high, high: -raw.low }
    const { center, need } = needs[key]
    const met = need === "any" || (need === "better" ? low > 0 : low > -center)
    const missed = need !== "any" && (need === "better" ? high < center : high < 0)
    keys[key] = { better: low > 0, worse: high < 0, status: missed ? "missed" : met ? "met" : "open" }
  }
  const statuses = Object.values(keys).map((key) => key.status)
  return {
    keys,
    decision: statuses.includes("missed") ? "reject" : statuses.includes("open") ? "undecided" : "adopt"
  }
}
