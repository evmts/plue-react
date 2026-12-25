/**
 * Evidence about a paired quality difference that stays valid however often you look at it.
 *
 * Each draw contributes `candidate score - baseline score`, or bounds on it
 * when a score is missing. Two gamblers bet on those numbers. One gets rich
 * only if the candidate is *not worse than the margin*; the other only if it is
 * *worse than the baseline*. While its claim is false, a gambler's wealth has
 * no upward drift, so the chance that it ever reaches `1 / risk` is at most
 * `risk`, at any number of draws and with no assumption about the shape of the
 * noise. Reaching that wealth is therefore proof enough to stop.
 *
 * Pure and synchronous: no Effect, no clock, no randomness.
 */

/** What the caller wants decided. */
export interface Plan {
  /** The largest quality drop that is acceptable, on the scorer's `[0, 1]` scale. */
  readonly margin: number
  /** The chance of passing a candidate that is worse by `margin` or more. */
  readonly passRisk: number
  /** The chance of failing a candidate that is no worse than the baseline. */
  readonly failRisk: number
}

/** Bounds on one draw's difference. `lo === hi` when both scores exist. */
export interface Draw {
  readonly lo: number
  readonly hi: number
}

export type Decision = "pass" | "fail" | undefined

/** Bets are sized for a true gap of 1, 2 or 4 margins; half the stake is on 1. */
const gaps: ReadonlyArray<readonly [multiple: number, stake: number]> = [[1, 0.5], [2, 0.25], [4, 0.25]]

/** The share of the largest legal bet that is ever placed, so wealth never hits zero. */
const maxShare = 0.9

/** The variance assumed before any draw, worth this many draws. It affects speed, never validity. */
const priorVariance = 0.1
const priorDraws = 5

/**
 * One gambler betting that values in `[-1, 1]` average more than `threshold`.
 *
 * The bet on a draw is fixed before the draw is seen, which is what makes the
 * wealth fair. It must also be small enough that the worst value, -1, cannot
 * take the wealth below zero.
 */
class Gambler {
  readonly #threshold: number
  readonly #margin: number
  readonly #logs = gaps.map(() => 0)
  #count = 0
  #mean = 0
  #squares = 0
  /** The best log wealth so far. */
  peak = 0

  constructor(threshold: number, margin: number) {
    this.#threshold = threshold
    this.#margin = margin
  }

  add(value: number): void {
    const variance = (priorDraws * priorVariance + this.#squares) / (priorDraws + this.#count)
    const legal = maxShare / (1 + this.#threshold)
    let wealth = 0
    for (let index = 0; index < gaps.length; index++) {
      const gap = gaps[index]![0] * this.#margin
      const bet = Math.min(gap / (variance + gap * gap), legal)
      this.#logs[index]! += Math.log1p(bet * (value - this.#threshold))
      wealth += gaps[index]![1] * Math.exp(this.#logs[index]!)
    }
    this.peak = Math.max(this.peak, Math.log(wealth))
    this.#count++
    const step = value - this.#mean
    this.#mean += step / this.#count
    this.#squares += step * (value - this.#mean)
  }
}

/** The running state of one comparison. Draws must be added in draw order. */
export class Evidence {
  readonly plan: Plan
  readonly draws: Array<Draw> = []
  decision: Decision
  readonly #pass: Gambler
  readonly #fail: Gambler

  constructor(plan: Plan) {
    const { failRisk, margin, passRisk } = plan
    if (!(margin > 0 && margin < 1)) throw new RangeError(`margin must be between 0 and 1, received ${margin}`)
    for (const risk of [passRisk, failRisk]) {
      if (!(risk > 0 && risk < 0.5)) throw new RangeError(`a risk must be between 0 and 0.5, received ${risk}`)
    }
    this.plan = plan
    this.#pass = new Gambler(-margin, margin)
    this.#fail = new Gambler(0, margin)
  }

  /** Adds one draw and returns the decision, which never changes once made. */
  add(draw: Draw): Decision {
    if (!(draw.lo >= -1 && draw.lo <= draw.hi && draw.hi <= 1)) {
      throw new RangeError(`a draw must satisfy -1 <= lo <= hi <= 1, received ${draw.lo} and ${draw.hi}`)
    }
    this.draws.push(draw)
    // A missing score counts against whichever claim is being proved.
    this.#pass.add(draw.lo)
    this.#fail.add(-draw.hi)
    if (this.decision === undefined) {
      if (this.#fail.peak >= -Math.log(this.plan.failRisk)) this.decision = "fail"
      else if (this.#pass.peak >= -Math.log(this.plan.passRisk)) this.decision = "pass"
    }
    return this.decision
  }

  /**
   * The difference so far. `low` and `high` each hold at every draw count at
   * once, with the plan's `passRisk` and `failRisk`.
   */
  interval(): { readonly estimate: number; readonly low: number; readonly high: number } {
    const middle = this.draws.reduce((sum, draw) => sum + (draw.lo + draw.hi) / 2, 0)
    return {
      estimate: this.draws.length === 0 ? 0 : middle / this.draws.length,
      low: this.#floor(this.draws.map((draw) => draw.lo), this.plan.passRisk),
      high: -this.#floor(this.draws.map((draw) => -draw.hi), this.plan.failRisk)
    }
  }

  /** The largest threshold already beaten. Wealth falls as the threshold rises, so bisection finds it. */
  #floor(values: ReadonlyArray<number>, risk: number): number {
    const beaten = (threshold: number): boolean => {
      const gambler = new Gambler(threshold, this.plan.margin)
      return values.some((value) => {
        gambler.add(value)
        return gambler.peak >= -Math.log(risk)
      })
    }
    let low = -1
    let high = 1
    for (let step = 0; step < 24; step++) {
      const middle = (low + high) / 2
      if (beaten(middle)) low = middle
      else high = middle
    }
    return low
  }
}
