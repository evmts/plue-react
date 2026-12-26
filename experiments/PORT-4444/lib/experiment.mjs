/**
 * One experiment: a question fixed before the first dollar, two ledgers, and the
 * answer they support so far.
 *
 * The state is the files. `experiment.json` holds the question, `pairs.jsonl`
 * the schedule, and each arm appends to its own ledger in the format
 * `lib/fullbench-instance.sh` already writes. Reading them again after a crash
 * gives the same answer, and resuming finishes the pair that was cut off.
 */
import { interval, ratioEvidence, verdictEvidence } from "./evidence.mjs"
import { RELIABILITY } from "./schedule.mjs"

/** The error rate for everything the experiment ever claims, split evenly over the three keys. */
export const ALPHA = 0.05
const KEYS = ["resolved", "cost", "time"]
const KEY_ALPHA = ALPHA / KEYS.length

/**
 * What each key must show, and the margin that makes it answerable. The default
 * is the programme's standing bar: cheaper and faster at same-or-more resolved.
 *
 * `better` with margin m is met once "no better" is ruled out, and missed once
 * "better by m" is. `no-worse` is met once "worse by m" is ruled out, and missed
 * once "no worse" is. `any` is reported and decides nothing. The resolved margin
 * counts instances of the population; the cost and time margins are fractions.
 */
export const STANDING_BAR = {
  resolved: { need: "no-worse", margin: 3 },
  cost: { need: "better", margin: 0.25 },
  time: { need: "better", margin: 0.25 }
}

export const parseBar = (text) => {
  const bar = structuredClone(STANDING_BAR)
  for (const part of text.split(",").filter((item) => item !== "")) {
    const match = /^(resolved|cost|time)=(better|no-worse|any)(?::(\d+(?:\.\d+)?)(%?))?$/.exec(part)
    if (match === null) throw new Error(`--bar: cannot read "${part}" (want e.g. cost=better:25%)`)
    const [, key, need, margin, percent] = match
    if (margin !== undefined && (percent === "%") === (key === "resolved")) {
      throw new Error(`--bar: ${key} takes ${key === "resolved" ? "a count of instances" : "a percentage"}`)
    }
    const value = margin === undefined ? bar[key].margin : Number(margin) / (percent === "%" ? 100 : 1)
    if (value <= 0 || (key !== "resolved" && value >= 1)) throw new Error(`--bar: ${key} margin is out of range`)
    bar[key] = { need, margin: value }
  }
  return bar
}

const logistic = (x) => 1 / (1 + Math.exp(-x))

/**
 * Expected change in resolved instances if every instance's odds of resolving
 * moved by `logOdds`, given what is known of each instance's reliability.
 */
export const instancesMoved = (records, logOdds) => {
  let moved = 0
  for (const { solved, unsolved } of records.values()) {
    const a = RELIABILITY.solved + solved
    const b = RELIABILITY.unsolved + unsolved
    let mass = 0
    let shift = 0
    // The posterior over the instance's own log odds, on an even grid.
    for (let x = -120; x <= 120; x += 0.5) {
      const weight = Math.exp(a * Math.log(logistic(x)) + b * Math.log(logistic(-x)))
      mass += weight
      shift += weight * (logistic(x + logOdds) - logistic(x))
    }
    moved += shift / mass
  }
  return moved
}

/** The odds shift that would cost `instances` resolves. Fixed from the history, before the first pair. */
export const oddsMargin = (records, instances) => {
  if (instancesMoved(records, -30) > -instances) {
    throw new Error(`a margin of ${instances} is more than this population could lose`)
  }
  let low = 0
  let high = 30
  for (let step = 0; step < 50; step += 1) {
    const middle = (low + high) / 2
    if (instancesMoved(records, -middle) > -instances) low = middle
    else high = middle
  }
  return high
}

/**
 * Folds finished pairs into what the keys test. Each pair is
 * `{ id, baseline, candidate }`, each run `{ resolved, usd, seconds }`; `undefined`
 * dollars or seconds leave that key without an observation, never with a zero.
 */
export const observe = (pairs) => {
  const seen = { pairs: pairs.length, visited: new Set(), wins: 0, losses: 0, cost: [], time: [] }
  for (const { baseline, candidate, id } of pairs) {
    seen.visited.add(id)
    if (candidate.resolved && !baseline.resolved) seen.wins += 1
    if (baseline.resolved && !candidate.resolved) seen.losses += 1
    if (baseline.usd > 0 && candidate.usd > 0) seen.cost.push(Math.log(candidate.usd / baseline.usd))
    if (baseline.seconds > 0 && candidate.seconds > 0) {
      seen.time.push(Math.log(candidate.seconds / baseline.seconds))
    }
  }
  return seen
}

/** Evidence with "better" pointing the same way for every key: up. */
const evidenceFor = (seen, key) =>
  key === "resolved"
    ? (center, side) => verdictEvidence(seen, center, side)
    : (center, side) => ratioEvidence(seen[key], -center, -side)

/** `{ need, center }` per key, `center` being the margin on the scale the evidence uses. */
export const centers = (bar, records) =>
  Object.fromEntries(
    KEYS.map((key) => [key, {
      need: bar[key].need,
      center: key === "resolved"
        ? oddsMargin(records, bar[key].margin)
        : bar[key].need === "better"
        ? -Math.log(1 - bar[key].margin)
        : Math.log(1 + bar[key].margin)
    }])
  )

/**
 * Where each key stands, and the decision: `adopt`, `reject`, or `undecided`.
 *
 * The verdict key measures a shift shared by every instance. A change that ruins
 * a few solid ones and helps the rest breaks that assumption, so adoption also
 * waits until every instance has met the change once: `uncovered` counts those
 * that have not.
 */
export const assess = (seen, needs, population) => {
  const threshold = Math.log(2 / KEY_ALPHA)
  const keys = {}
  for (const key of KEYS) {
    const evidence = evidenceFor(seen, key)
    const { center, need } = needs[key]
    const better = evidence(0, 1) >= threshold
    const worse = evidence(0, -1) >= threshold
    const met = need === "any" || (need === "better" ? better : evidence(-center, 1) >= threshold)
    const missed = need !== "any" && (need === "better" ? evidence(center, -1) >= threshold : worse)
    keys[key] = { better, worse, status: missed ? "missed" : met ? "met" : "open" }
  }
  const statuses = KEYS.map((key) => keys[key].status)
  const uncovered = population - seen.visited.size
  const met = statuses.every((status) => status === "met")
  return {
    keys,
    uncovered,
    onlyCoverageLeft: met && uncovered > 0,
    decision: statuses.includes("missed") ? "reject" : met && uncovered === 0 ? "adopt" : "undecided"
  }
}

/**
 * The decision, fixed at the first pair that settled it. Reading after every
 * pair is what the guarantee covers, so a pair that was still running when the
 * decision landed is reported and never reopens it.
 */
export const settle = (pairs, needs, population) => {
  let state = assess(observe([]), needs, population)
  for (let count = 1; count <= pairs.length && state.decision === "undecided"; count += 1) {
    state = { ...assess(observe(pairs.slice(0, count)), needs, population), at: count }
  }
  return state
}

/** The intervals behind an assessment: odds for `resolved`, candidate-over-baseline ratios for the rest. */
export const intervals = (seen) =>
  Object.fromEntries(
    KEYS.map((key) => {
      const { high, low } = interval(evidenceFor(seen, key), KEY_ALPHA)
      return [key, key === "resolved" ? { low, high } : { low: Math.exp(-high), high: Math.exp(-low) }]
    })
  )
