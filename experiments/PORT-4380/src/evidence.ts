/**
 * The arithmetic of a verdict that may be read at any time.
 *
 * Every quantity here is a stake that starts at 1. Each trial multiplies it by a payoff whose expected value is at most
 * 1 whenever the claim it argues against is true, so by Ville's inequality the chance that such a stake EVER reaches
 * 1/alpha is at most alpha. That holds however many times it is read, whenever the run stops, and whichever case is
 * tried next, as long as the choice uses only results already in. A p-value read twice has no such guarantee.
 *
 * Scores are numbers in [0, 1]. Every payoff is linear in each score, so a pass/fail score and a graded one are covered
 * by the same argument.
 */

/** A head-to-head bet: what the old and new version are expected to score if the new one is worse. */
export interface Drop {
  readonly from: number
  readonly to: number
}

/**
 * The payoff of one head-to-head pair against "the new version is no worse on this case".
 *
 * With m the midpoint of the bet and u its slope, the payoff is (1 + u(old - m)) (1 - u(new - m)). If both arms have the
 * same mean p, are run independently and are read once, its expectation is (1 + u(p - m)) (1 - u(p - m)), which is
 * 1 - u²(p - m)², so at most 1 for EVERY p. The old rate never has to be known, and may move between pairs. A new
 * version that is better only lowers it, and shared trouble that sinks both arms together lowers it too.
 */
export const headToHead = ({ from, to }: Drop, old: number, next: number): number => {
  const m = (from + to) / 2
  const u = (from - to) / (2 * m * (1 - m))
  return (1 + u * (old - m)) * (1 - u * (next - m))
}

/** How much one pair lost: 1 when the old version passed and the new one failed right beside it. */
export const loss = (old: number, next: number): number => old * (1 - next)

/**
 * The payoff of one trial against "the new version lost at least `drop` on this case".
 *
 * If the old rate exceeds the new one by at least `drop`, a trial is a loss with probability at least `drop`, whatever
 * the dependence between the arms: E[old] - E[old * new] >= E[old] - E[new]. So the likelihood ratio of a smaller loss
 * rate `quiet` over `drop` has expectation at most 1.
 */
export const noDrop = (quiet: number, drop: number, lost: number): number =>
  lost * (quiet / drop) + (1 - lost) * ((1 - quiet) / (1 - drop))

/**
 * The payoff of one case in a complete sweep against "the suite lost at least `margin` on average".
 *
 * `lost` is the old score minus the new one when both ran, and otherwise `loss`, which is never smaller on average. The
 * same `stake` is used for every case of a sweep, and the cases of a sweep must fail independently of each other. By the inequality of arithmetic and geometric means the product
 * over the sweep has expectation at most (1 + stake (margin - mean lost))^cases, so at most 1 under the claim. It is
 * therefore only meaningful once every case of the sweep is in.
 */
export const sweepShare = (stake: number, margin: number, lost: number): number => 1 + stake * (margin - lost)

/** A weighted mixture of stakes: hedging between bets keeps the guarantee, because an average of fair stakes is fair. */
export interface Mixture {
  readonly weights: ReadonlyArray<number>
  readonly stakes: Array<number>
}

export const mixture = (weights: ReadonlyArray<number>): Mixture => {
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  return { weights: weights.map((weight) => weight / total), stakes: weights.map(() => 1) }
}

/** What the mixture is worth now. */
export const worth = ({ weights, stakes }: Mixture): number => {
  let total = 0
  for (let index = 0; index < weights.length; index++) total += weights[index]! * stakes[index]!
  return total
}

/** The k-th suspect's share of the stake: 1/2, 1/6, 1/12, ... The shares sum to 1 over any number of suspects. */
export const share = (rank: number): number => 1 / (rank * (rank + 1))
