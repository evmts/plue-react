/**
 * Evidence that may be read after every pair without inflating false alarms.
 *
 * A pair is one instance run once under each harness, with a coin deciding which
 * harness goes first. If a change does nothing, swapping the two labels changes
 * nothing, so each pair is as likely to favour one harness as the other,
 * whatever the instance, the hour, the provider's load, or how the instance was
 * chosen. Each process below is a bet at those fair odds. Its expected value
 * under "no change" never exceeds 1, so the chance it EVER reaches 1/a is at
 * most a (Ville's inequality). That is the only fact the error guarantee uses.
 *
 * Two shapes of observation:
 *
 * - **a verdict** that disagrees within the pair: a win or a loss for the
 *   candidate. Agreeing pairs carry no information about the difference.
 * - **a log ratio** of dollars or seconds, candidate over baseline.
 */

/** Alternatives each process bets on, mixed equally. Fixed before any data. */
const VERDICT_TILTS = [0.7, 1.4, 2.8]
const RATIO_TILTS = [0.25, 0.7, 2]

const logCosh = (x) => Math.abs(x) + Math.log1p(Math.exp(-2 * Math.abs(x))) - Math.LN2

const logMeanExp = (values) => {
  const top = Math.max(...values)
  let sum = 0
  for (const value of values) sum += Math.exp(value - top)
  return top + Math.log(sum / values.length)
}

/**
 * Log evidence that the odds a disagreement favours the candidate exceed
 * `exp(logOdds)`; `side` -1 asks whether they fall short of it.
 */
export const verdictEvidence = ({ losses, wins }, logOdds, side) => {
  const good = side === 1 ? wins : losses
  const bad = side === 1 ? losses : wins
  const null1 = 1 / (1 + Math.exp(-side * logOdds))
  return logMeanExp(
    VERDICT_TILTS.map((tilt) => good * tilt - (good + bad) * Math.log(1 - null1 + null1 * Math.exp(tilt)))
  )
}

/** Log evidence that the typical log ratio lies above (`side` 1) or below (`side` -1) `center`. */
export const ratioEvidence = (ratios, center, side) =>
  logMeanExp(
    RATIO_TILTS.map((tilt) => {
      let sum = 0
      for (const ratio of ratios) {
        const bet = tilt * side * (ratio - center)
        sum += bet - logCosh(bet)
      }
      return sum
    })
  )

const boundary = (evidence, threshold, side, reach) => {
  // `evidence(center, 1)` falls as `center` rises, so the largest center still
  // rejected from below is the interval's low end, and symmetrically above.
  if (evidence(-side * reach, side) < threshold) return -side * Infinity
  let rejected = -side * reach
  let kept = side * reach
  for (let step = 0; step < 60; step += 1) {
    const middle = (rejected + kept) / 2
    if (evidence(middle, side) >= threshold) rejected = middle
    else kept = middle
  }
  return rejected
}

/**
 * The interval of values the data has not ruled out, at error rate `alpha` for
 * the whole life of the experiment. `evidence(center, side)` is one of the two
 * functions above with its data applied.
 */
export const interval = (evidence, alpha, reach = 12) => {
  const threshold = Math.log(2 / alpha)
  return {
    low: boundary(evidence, threshold, 1, reach),
    high: boundary(evidence, threshold, -1, reach)
  }
}
