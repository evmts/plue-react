/**
 * Can the method be fooled? Every world here has NO real difference between the
 * arms, so every claim of one is false. Reads after every pair, for 400 pairs.
 *
 *   node bench/validity.mjs [--rig <swebench package>] [--reps 1000] [--only name]
 *
 * The last three rows are deliberately broken variants. If this harness could
 * not catch a method that lies, they would pass too.
 */
import { parseArgs } from "node:util"
import { assess, observe } from "../lib/experiment.mjs"
import { normal, stream } from "../lib/random.mjs"
import { recordedLanes, RIG } from "../lib/recorded.mjs"
import { candidateFirst, nextInstance } from "../lib/schedule.mjs"
import { meanInterval } from "./fixed.mjs"
import { standingNeeds } from "./methods.mjs"
import { history, makeWorld } from "./world.mjs"

const PAIRS = 400

const { values } = parseArgs({
  options: {
    rig: { type: "string", default: RIG },
    reps: { type: "string", default: "1000" },
    only: { type: "string", default: "" }
  }
})
const records = history(recordedLanes(values.rig))
const needs = standingNeeds(records)
const reps = Number(values.reps)

const claims = (seen) => Object.values(assess(seen, needs, records.size).keys).some((key) => key.better || key.worse)

/**
 * The second run of a pair is cheaper and faster: it meets the provider's warm
 * prompt cache and the image its partner pulled.
 */
const warmSecond = (run) => ({ ...run, usd: run.usd * 0.8, seconds: run.seconds * 0.8 })

const CASES = {
  "as shipped": {},
  "second run of a pair 20% cheaper": { second: warmSecond },
  "one pair in 20 costs up to 50x": {
    after: (run, uniform) => uniform() < 0.05 ? { ...run, usd: run.usd * 50 ** uniform() } : run
  },
  "latency drifts five times as hard": {
    after: (run, uniform) => ({ ...run, seconds: run.seconds * Math.exp(normal(uniform)) })
  },
  "BROKEN: no coin, baseline always first": { second: warmSecond, coin: () => false },
  "BROKEN: t-test at 5% after every pair": {
    claims: (seen) =>
      seen.pairs >= 5 && ["cost", "time"].some((key) => {
        const { high, low } = meanInterval(seen[key], 0.05)
        return low > 0 || high < 0
      })
  },
  "BROKEN: candidate's worst pairs re-run": { discard: true }
}

for (const [name, rules] of Object.entries(CASES)) {
  if (!name.includes(values.only)) continue
  let fooled = 0
  const total = rules.discard || rules.claims || rules.coin ? Math.min(reps, 300) : reps
  for (let rep = 0; rep < total; rep += 1) {
    const world = makeWorld(records, {}, `validity/${name}/${rep}`)
    const uniform = stream(rep, "validity", name)
    const known = new Map([...records].map(([id, record]) => [id, { ...record, pairs: 0 }]))
    const pairs = []
    for (let index = 0; index < PAIRS; index += 1) {
      const { id } = nextInstance({ index, records: known, seed: rep })
      const first = rules.coin === undefined ? candidateFirst(rep, index) : rules.coin()
      const pair = { id }
      for (const [turn, arm] of (first ? ["candidate", "baseline"] : ["baseline", "candidate"]).entries()) {
        let run = world.run(arm, id, index * 4 + turn * 2)
        if (turn === 1 && rules.second !== undefined) run = rules.second(run)
        if (rules.after !== undefined) run = rules.after(run, uniform)
        pair[arm] = run
        known.get(id)[run.resolved ? "solved" : "unsolved"] += 1
      }
      known.get(id).pairs += 1
      if (rules.discard && !pair.candidate.resolved && pair.baseline.resolved && uniform() < 0.8) continue
      pairs.push(pair)
      if ((rules.claims ?? claims)(observe(pairs))) {
        fooled += 1
        break
      }
    }
  }
  const rate = fooled / total
  const error = 1.96 * Math.sqrt(rate * (1 - rate) / total)
  console.log(
    `${name.padEnd(40)} false claims ${(rate * 100).toFixed(1)}%`
      + ` (+/- ${(error * 100).toFixed(1)}, ${total} experiments)`
  )
}
