/**
 * Four ways to answer "is this change better?", run against the same world.
 *
 * - `today`: one lane of each arm, one after the other, read by the rig's own
 *   `compare-runs.mjs` and judged by the bar its reports state: cheaper and
 *   faster at same-or-more resolved.
 * - `rounds`: the same lanes side by side, a number of rounds chosen in
 *   advance, exact intervals at the end.
 * - `movers`: `rounds`, made cheaper. One full round, then extra rounds of only
 *   the instances whose verdict has moved before, still a fixed number with
 *   exact intervals at the end.
 * - `sequential`: this experiment. One pair at a time, stopping when decided.
 */
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { ALPHA, assess, centers, observe, STANDING_BAR } from "../lib/experiment.mjs"
import { ledgerRows } from "../lib/ledger.mjs"
import { stream } from "../lib/random.mjs"
import { candidateFirst, nextInstance } from "../lib/schedule.mjs"
import { assessFixed } from "./fixed.mjs"
import { OVERHEAD_SECONDS } from "./world.mjs"

/** Runs in flight, as in every recorded lane since r91. */
export const JOBS = 3

const bill = () => ({ runs: 0, usd: 0, seconds: 0 })
const charge = (total, run) => {
  total.runs += 1
  total.usd += run.usd
  total.seconds += run.seconds + OVERHEAD_SECONDS
}
const minutes = (total) => total.seconds / 60 / JOBS

const scratch = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "port-4444-"))

/** `slack` forgives that many lost instances, as the other methods' margin does. */
export const loadToday = async (rig, slack = 0) => {
  const { compare } = await import(pathToFileURL(join(rig, "compare-runs.mjs")).href)
  return (world, records) => {
    const total = bill()
    const paths = ["baseline", "candidate"].map((arm) => {
      const path = join(scratch, `${arm}.jsonl`)
      const rows = [...records.keys()].flatMap((id) => {
        const run = world.run(arm, id, minutes(total))
        charge(total, run)
        return ledgerRows(id, run)
      })
      writeFileSync(path, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`)
      return path
    })
    const summary = compare({ baselinePath: paths[0], rerunPath: paths[1] })
    const { baseline, rerun } = summary.totals.scored
    const adopt = rerun.resolved >= baseline.resolved - slack && rerun.usd < baseline.usd
      && rerun.agentSeconds < baseline.agentSeconds
    return {
      decision: adopt ? "adopt" : "reject",
      flagged: summary.lost.length > 0,
      timeRatio: rerun.agentSeconds / baseline.agentSeconds,
      moved: summary.lost.length + summary.gained.length,
      total,
      minutes: minutes(total)
    }
  }
}

export const rounds = (count) => (world, records, { needs, seed }) => {
  const total = bill()
  const pairs = []
  for (let round = 0; round < count; round += 1) {
    for (const id of records.keys()) pairs.push(runPair(world, id, candidateFirst(seed, pairs.length), total))
  }
  const seen = observe(pairs)
  return { ...assessFixed(seen, needs, ALPHA), seen, total, minutes: minutes(total) }
}

export const movers = (count) => (world, records, { needs, seed }) => {
  const total = bill()
  const pairs = []
  const moved = [...records].filter(([, record]) => record.solved > 0 && record.unsolved > 0).map(([id]) => id)
  const schedule = [...records.keys(), ...Array.from({ length: count }, () => moved).flat()]
  for (const id of schedule) pairs.push(runPair(world, id, candidateFirst(seed, pairs.length), total))
  const seen = observe(pairs)
  return { ...assessFixed(seen, needs, ALPHA), seen, total, minutes: minutes(total) }
}

const runPair = (world, id, first, total) => {
  const pair = { id }
  for (const arm of first ? ["candidate", "baseline"] : ["baseline", "candidate"]) {
    pair[arm] = world.run(arm, id, minutes(total))
    charge(total, pair[arm])
  }
  return pair
}

/**
 * `uniform` replaces the scheduler with an even draw, to price what choosing
 * instances is worth on its own. The other slots always hold pairs in flight:
 * the scheduler has not seen their outcomes, and when a decision lands they are
 * finished, paid for and not used.
 */
export const sequential = ({ budgetUsd, uniform = false }) => (world, records, { needs, seed }) => {
  const total = bill()
  const known = new Map([...records].map(([id, record]) => [id, { ...record, pairs: 0 }]))
  const ids = [...records.keys()]
  const even = stream(seed, "even")
  const pairs = []
  const inFlight = []
  let state = assess(observe([]), needs, records.size)
  let claimed = false
  const start = (index) => {
    const id = uniform ? ids[Math.floor(even() * ids.length)] : nextInstance({
      busy: new Set(inFlight.map((pair) => pair.id)),
      index,
      records: known,
      seed,
      sweep: state.onlyCoverageLeft
    }).id
    known.get(id).pairs += 1
    return runPair(world, id, candidateFirst(seed, index), total)
  }
  while (state.decision === "undecided" && total.usd < budgetUsd) {
    const pair = start(pairs.length)
    pairs.push(pair)
    inFlight.push(pair)
    if (inFlight.length === JOBS) {
      const { baseline, candidate, id } = inFlight.shift()
      for (const { resolved } of [baseline, candidate]) known.get(id)[resolved ? "solved" : "unsolved"] += 1
    }
    const seen = observe(pairs)
    state = assess(seen, needs, records.size)
    claimed ||= Object.values(state.keys).some((key) => key.better || key.worse)
  }
  const used = pairs.length
  if (state.decision !== "undecided") for (let slot = 1; slot < JOBS; slot += 1) start(used + slot - 1)
  return { ...state, claimed, seen: observe(pairs), total, minutes: minutes(total) }
}

export const standingNeeds = (records, bar = STANDING_BAR) => centers(bar, records)
