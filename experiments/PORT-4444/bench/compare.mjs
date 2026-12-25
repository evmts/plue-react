/**
 * Marks each method's decisions against the truth.
 *
 *   node bench/compare.mjs [--rig <swebench package>] [--reps 1000] [--budget 150]
 *       [--only change] [--method name] [--seed text] [--json]
 *
 * Another `--seed` draws other worlds, which the scheduler was not tuned on.
 */
import { parseArgs } from "node:util"
import { STANDING_BAR } from "../lib/experiment.mjs"
import { recordedLanes, RIG } from "../lib/recorded.mjs"
import { loadToday, movers, rounds, sequential, standingNeeds } from "./methods.mjs"
import { history, makeWorld } from "./world.mjs"

/** What the change does, and the decision the standing bar then calls for. */
export const SCENARIOS = {
  "does nothing": { effect: {}, right: "reject" },
  "good: 35% cheaper, 40% faster": { effect: { cost: 0.65, time: 0.6 }, right: "adopt" },
  "faster only (the REPL's first claim)": { effect: { time: 0.5 }, right: "reject" },
  "cheap and fast, loses about 5": { effect: { cost: 0.65, time: 0.6, odds: -2 }, right: "reject" },
  "cheap and fast, breaks 4 outright": { effect: { cost: 0.65, time: 0.6, breaks: 4 }, right: "reject" },
  "worse at everything (r91)": { effect: { cost: 1.6, time: 1.9, odds: -1.5 }, right: "reject" },
  "cheap and fast, trades some for others": { effect: { cost: 0.65, time: 0.6, spread: 1.5 }, right: "adopt" }
}

/** The same method on a set nobody has run before: one average price, no verdicts to schedule from. */
const forgetful = (method) => (world, records, options) => {
  const usd = mean([...records.values()].map((record) => record.usd))
  return method(world, new Map([...records.keys()].map((id) => [id, { solved: 0, unsolved: 0, usd }])), options)
}

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length

const main = async () => {
  const { values } = parseArgs({
    options: {
      rig: { type: "string", default: RIG },
      reps: { type: "string", default: "1000" },
      budget: { type: "string", default: "150" },
      only: { type: "string", default: "" },
      method: { type: "string", default: "" },
      seed: { type: "string", default: "" },
      json: { type: "boolean", default: false }
    }
  })
  const records = history(recordedLanes(values.rig))
  const needs = standingNeeds(records)
  const reps = Number(values.reps)
  const budgetUsd = Number(values.budget)
  const methods = {
    today: await loadToday(values.rig),
    "today, 3 forgiven": await loadToday(values.rig, STANDING_BAR.resolved.margin),
    "rounds x1": rounds(1),
    "rounds x8": rounds(8),
    "movers x12": movers(12),
    "sequential, even draw": sequential({ budgetUsd, uniform: true }),
    "sequential, no record": forgetful(sequential({ budgetUsd })),
    sequential: sequential({ budgetUsd })
  }
  const table = []
  for (const [scenario, { effect, right }] of Object.entries(SCENARIOS)) {
    if (!scenario.includes(values.only)) continue
    for (const [method, answer] of Object.entries(methods)) {
      if (!method.includes(values.method)) continue
      const outcomes = []
      let change = 0
      let contradicted = 0
      for (let rep = 0; rep < reps; rep += 1) {
        // Every method meets the same truth; each draws its own runs from it.
        const world = makeWorld(records, effect, `${values.seed}${scenario}/${rep}`)
        change += world.expectedChange / reps
        const outcome = answer(world, records, { needs, seed: rep })
        outcomes.push(outcome)
        // The same question asked again another day: does it get the opposite answer?
        const later = makeWorld(records, effect, `${values.seed}${scenario}/${rep}`, "again")
        const again = answer(later, records, { needs, seed: -rep - 1 })
        if (outcome.decision !== again.decision && ![outcome.decision, again.decision].includes("undecided")) {
          contradicted += 1 / reps
        }
      }
      const share = (test) => outcomes.filter(test).length / reps
      const row = {
        scenario,
        change: Number(change.toFixed(1)),
        method,
        right: share((outcome) => outcome.decision === right),
        wrong: share((outcome) => outcome.decision !== right && outcome.decision !== "undecided"),
        undecided: share((outcome) => outcome.decision === "undecided"),
        contradicted,
        falseClaim: scenario === "does nothing"
          ? share((outcome) =>
            outcome.claimed ?? outcome.flagged ?? Object.values(outcome.keys).some((key) => key.better || key.worse)
          )
          : undefined,
        meanUsd: mean(outcomes.map((outcome) => outcome.total.usd)),
        medianUsd: median(outcomes.map((outcome) => outcome.total.usd)),
        medianRuns: median(outcomes.map((outcome) => outcome.total.runs)),
        medianMinutes: median(outcomes.map((outcome) => outcome.minutes))
      }
      table.push(row)
      if (!values.json) {
        console.log(
          `${scenario.padEnd(37)} ${String(row.change).padStart(5)}  ${method.padEnd(22)}`
            + ` right ${(row.right * 100).toFixed(1).padStart(5)}%  wrong ${(row.wrong * 100).toFixed(1).padStart(5)}%`
            + `  open ${(row.undecided * 100).toFixed(1).padStart(5)}%`
            + `  reversed on repeat ${(row.contradicted * 100).toFixed(1).padStart(4)}%`
            + (row.falseClaim === undefined ? "" : `  false claim ${(row.falseClaim * 100).toFixed(1)}%`)
            + `  mean $${row.meanUsd.toFixed(0)} median $${row.medianUsd.toFixed(0)}`
            + ` ${row.medianRuns} runs ${row.medianMinutes.toFixed(0)} min`
        )
      }
    }
  }
  if (values.json) console.log(JSON.stringify({ reps, table }, undefined, 2))
}

if (import.meta.filename === process.argv[1]) await main()
