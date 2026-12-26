// Is the time range right? Runs workflows on the real engine with steps that
// really take time, forecasts an edit from the recorded runs alone, then makes
// the edit and holds the clock against it.
//   ORACLE=<dir> node bench/estimate.mjs <flows> <seed> [out.json]
import { writeFileSync } from "node:fs"
import { compile, descendants, edit, estimate } from "../src/forecast.mjs"
import { read } from "../src/journal.mjs"
import { execute, planOf, toJsonl } from "../test/engine.mjs"

const flows = Number(process.argv[2] ?? 8), seed = Number(process.argv[3] ?? 1), past = Number(process.env.PAST ?? 6)
let state = seed * 7919
const next = () => { state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x297a2d39 | 0; return (state >>> 0) / 4294967296 }
const rows = []
for (let f = 0; f < flows; f++) {
  const steps = [], layers = [], seen = []
  for (let l = 0, depth = 3 + (next() * 3 | 0); l < depth; l++) {
    layers.push(Array.from({ length: 1 + (next() * 4 | 0) }, () => {
      const usual = Math.exp(5 + next() * 2.3), sealed = next() < .5, name = "s" + steps.length
      // Real steps vary. Half to one and a half times the usual, with the odd slow one.
      steps.push({ name, tier: sealed ? "sealed" : "compensable", shared: sealed, reads: seen.filter(() => next() < .4).slice(0, 3), answer: next() < .7 ? "hash" : "fixed",
        ms: () => usual * (.5 + next()) * (next() < .08 ? 2.5 : 1) })
      return { step: name }
    }))
    seen.push(...layers.at(-1).map(item => item.step))
  }
  const spec = { tag: `time/f${seed}-${f}`, steps, layers }, target = steps[next() * steps.length | 0].name
  const history = Array.from({ length: past }, (_, i) => ({ id: "run" + i, edits: i ? { s0: "h" + i } : {} }))
  const runs = await execute(spec, [...history, { id: "edited", edits: { s0: "h" + (past - 1), [target]: "v2" } }])
  const model = read(runs.slice(0, past).map(toJsonl).join(""), await planOf(spec, history.at(-1).edits)), graph = compile(model)
  const id = model.steps.find(step => step.name.endsWith("/" + target)).id, says = edit(graph, [id]), guess = estimate(graph, says, { rounds: 1000 }).time
  // The prototype adds up the last known time of the step and everything after it.
  const after = descendants(graph, [id]), last = step => step.samples.at(-1) ?? 0
  const drawn = model.steps.reduce((sum, step, i) => sum + (after[i] ? last(step) : 0), 0)
  // The same rules with its habit of adding times up, to tell the two mistakes apart.
  const added = model.steps.reduce((sum, step, i) => sum + (says.state[i] === 1 || says.state[i] === 2 ? last(step) : 0), 0)
  const finished = Object.fromEntries(runs.at(-1).events.filter(event => event.kind.endsWith("node-settled")).map(event => [event.payload.nodeId, event.occurredAt]))
  const began = runs.at(-1).events.find(event => event.kind.endsWith("node-scheduled")).occurredAt
  rows.push({ flow: f, steps: steps.length, real: finished.root - began, low: guess.low, middle: guess.middle, high: guess.high, drawn, added })
}
const off = key => { const list = rows.map(row => Math.abs(row[key] - row.real) / row.real).sort((a, b) => a - b); return +(list[list.length >> 1] * 100).toFixed(1) }
const summary = { seed, flows, past, inside: rows.filter(row => row.real >= row.low && row.real <= row.high).length, above: rows.filter(row => row.real > row.high).length, below: rows.filter(row => row.real < row.low).length,
  medianErrorPercent: { forecast: off("middle"), prototype: off("drawn"), addedUp: off("added") } }
console.log(JSON.stringify(summary)); for (const row of rows) console.log(JSON.stringify(Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Math.round(v)]))))
if (process.argv[4]) writeFileSync(process.argv[4], JSON.stringify({ summary, rows }, null, 1))
