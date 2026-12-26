/**
 * Which instance to run next.
 *
 * Only a pair that disagrees says anything about which harness solves more, and
 * most instances agree every time: on the rig's four same-configuration lanes,
 * 35 of 43 never moved. So most pairs go where a disagreement is likely per
 * dollar, and a fixed share sweeps the whole population evenly, which is what
 * catches a change that breaks an instance nobody was watching. No change is
 * adopted before every instance has been swept once.
 *
 * The scheduler is blind to the arms. It sees how often an instance resolves,
 * never which harness resolved it, so it cannot chase a favourable result, and
 * the coin that orders each pair stays independent of everything it chose.
 */
import { pick, stream } from "./random.mjs"

/**
 * The spread of per-instance reliability across the population, as a Beta
 * distribution fitted by maximum likelihood to the rig's four same-configuration
 * lanes (a test refits it). Most of its mass sits at 0 and 1.
 */
export const RELIABILITY = { solved: 0.31, unsolved: 0.1 }

/** One pair in this many is part of the even sweep, which takes the least-visited instance. */
export const SWEEP_EVERY = 4

/** How strongly the other pairs favour disagreement per dollar. 0 is an even draw. */
export const SHARPNESS = 2

/** The chance two runs of one instance disagree, given its record so far. */
export const disagreement = ({ solved, unsolved }) => {
  const a = RELIABILITY.solved + solved
  const b = RELIABILITY.unsolved + unsolved
  return (2 * a * b) / ((a + b) * (a + b + 1))
}

/**
 * The instance for pair `index`.
 *
 * `records` maps an instance to `{ solved, unsolved, usd, pairs }`: verdict
 * counts from earlier lanes and from this experiment's finished runs, both arms
 * pooled; the expected dollars of one run; and the pairs this experiment has
 * started on it. `busy` names instances with a run in flight. `sweep` asks for
 * coverage only, once coverage is all that is missing.
 */
export const nextInstance = ({ busy = new Set(), index, records, seed, sweep = false }) => {
  const free = [...records.keys()].filter((id) => !busy.has(id)).sort()
  if (free.length === 0) throw new Error("nextInstance: every instance already has a run in flight")
  const uniform = stream(seed, "instance", index)
  if (sweep || index % SWEEP_EVERY === 0) {
    const fewest = Math.min(...free.map((id) => records.get(id).pairs))
    const due = free.filter((id) => records.get(id).pairs === fewest)
    return { id: due[Math.floor(uniform() * due.length)], reason: "sweep" }
  }
  const weights = free.map((id) => (disagreement(records.get(id)) / records.get(id).usd) ** SHARPNESS)
  return { id: free[pick(uniform, weights)], reason: "focus" }
}

/** The coin: which arm runs first in pair `index`. */
export const candidateFirst = (seed, index) => stream(seed, "coin", index)() < 0.5
