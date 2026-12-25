/**
 * A benchmark with a known answer.
 *
 * Reliability, dollars and seconds per instance come from the recorded lanes;
 * what a change does to them is chosen here, so every decision a method makes
 * can be marked right or wrong. The true reliability of each instance is drawn
 * from what four recorded verdicts leave possible, not set to the recorded rate,
 * so a scheduler that reads the same history still has something to learn.
 */
import { SAME_CONFIGURATION } from "../lib/recorded.mjs"
import { beta, normal, stream } from "../lib/random.mjs"
import { RELIABILITY } from "../lib/schedule.mjs"

/** Pooled within-instance spread of log dollars and log seconds, and their correlation (r92, r94, r95). */
export const NOISE = { cost: 0.505, time: 0.587, correlation: 0.94 }
/** Provider latency drifts between lanes; r94 to r95 slowed 43% in total with nothing changed. */
export const DRIFT = { spread: 0.2, minutes: 120 }
export const BUDGET_SECONDS = 1200
/** Pull, extract and capture time per run: instance wall minus agent wall in r94. */
export const OVERHEAD_SECONDS = 26

/** What the recorded lanes say about each instance. */
export const history = (lanes) => {
  const records = new Map()
  const priced = SAME_CONFIGURATION.filter((name) => lanes.get(name).values().next().value.usd !== undefined)
  for (const id of lanes.get(SAME_CONFIGURATION[0]).keys()) {
    const runs = SAME_CONFIGURATION.map((name) => lanes.get(name).get(id))
    const solved = runs.filter((run) => run.resolved).length
    const mean = (key) => priced.reduce((sum, name) => sum + lanes.get(name).get(id)[key], 0) / priced.length
    records.set(id, { solved, unsolved: runs.length - solved, usd: mean("usd"), seconds: mean("seconds") })
  }
  return records
}

const clampOdds = (p) => Math.log(p / (1 - p))
const logistic = (x) => 1 / (1 + Math.exp(-x))

/**
 * One draw of the truth. `effect` is `{ odds, spread, breaks, cost, time }`: a
 * shift in every instance's log odds, the spread of that shift, how many solid
 * instances the change breaks outright, and the dollar and time multipliers.
 * `draw` names an independent set of runs, at another hour, from the same truth.
 */
export const makeWorld = (records, effect, seed, draw = "") => {
  const uniform = stream(seed, "world")
  const truth = [...records].map(([id, record]) => {
    const p = beta(uniform, RELIABILITY.solved + record.solved, RELIABILITY.unsolved + record.unsolved)
    const baseline = Math.min(1 - 1e-6, Math.max(1e-6, p))
    const shift = (effect.odds ?? 0) + (effect.spread ?? 0) * normal(uniform)
    return { id, baseline, candidate: logistic(clampOdds(baseline) + shift), ...record }
  })
  if ((effect.breaks ?? 0) > 0) {
    const solid = truth.filter((row) => row.baseline > 0.95)
    for (let count = 0; count < effect.breaks && solid.length > 0; count += 1) {
      solid.splice(Math.floor(uniform() * solid.length), 1)[0].candidate = 0.02
    }
  }
  const byId = new Map(truth.map((row) => [row.id, row]))
  // Latency follows a slow mean-reverting walk, stepped once a minute.
  const weather = stream(seed, "latency", draw)
  const drift = [DRIFT.spread * normal(weather)]
  const keep = Math.exp(-1 / DRIFT.minutes)
  const latency = (minute) => {
    while (drift.length <= minute) {
      drift.push(drift.at(-1) * keep + DRIFT.spread * Math.sqrt(1 - keep * keep) * normal(weather))
    }
    return drift[Math.floor(minute)]
  }
  const runs = stream(seed, "runs", draw)
  return {
    expectedChange: truth.reduce((sum, row) => sum + row.candidate - row.baseline, 0),
    truth: byId,
    run: (arm, id, minute) => {
      const row = byId.get(id)
      const shared = normal(runs)
      const own = NOISE.correlation * shared + Math.sqrt(1 - NOISE.correlation ** 2) * normal(runs)
      const cost = arm === "candidate" ? effect.cost ?? 1 : 1
      const time = arm === "candidate" ? effect.time ?? 1 : 1
      // Lognormal noise with mean one, so a multiplier moves the bill by itself.
      const usd = row.usd * cost * Math.exp(NOISE.cost * shared - NOISE.cost ** 2 / 2)
      const seconds = row.seconds * time * Math.exp(NOISE.time * own - NOISE.time ** 2 / 2 + latency(minute))
      return { resolved: runs() < row[arm], usd, seconds: Math.min(BUDGET_SECONDS, seconds) }
    }
  }
}
