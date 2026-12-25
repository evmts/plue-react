// Judges the forecast against the real engine on generated workflows.
//   ORACLE=<dir> node test/engine-check.mjs <flows> <seed> [out.json]
import { writeFileSync } from "node:fs"
import { compile, descendants, edit, MAYBE, retry, REUSE, RUN, SKIP } from "../src/forecast.mjs"
import { read } from "../src/journal.mjs"
import { execute, planDiff, planOf, toJsonl } from "./engine.mjs"

const flows = Number(process.argv[2] ?? 20), seed = Number(process.argv[3] ?? 1)
let state = seed * 7919
const next = () => { state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x297a2d39 | 0; return (state >>> 0) / 4294967296 }
const pick = list => list[next() * list.length | 0]
const weigh = pairs => { let at = next(); for (const [value, share] of pairs) if ((at -= share) < 0) return value; return pairs.at(-1)[0] }

function generate(tag) {
  const steps = [], layers = [], open = []
  const step = (subject, reads) => {
    const [tier, shared] = weigh([[["sealed", true], .55], [["sealed", false], .1], [["compensable", false], .2], [["irreversible", false], .15]])
    const made = { name: "s" + steps.length, tier, shared, reads, subject, answer: weigh([["hash", .55], ["coarse", .15], ["fixed", .2], ["fresh", .1]]) }
    steps.push(made)
    return made.name
  }
  const depth = 2 + (next() * 4 | 0)
  for (let l = 0; l < depth; l++) {
    const layer = [], width = 1 + (next() * 4 | 0)
    const reads = () => open.filter(() => next() < Math.min(.5, 2 / open.length)).slice(0, 4)
    for (let i = 0; i < width; i++) {
      if (next() < .25) layer.push({ on: step(false, reads()), then: step(next() < .5, reads()), else: step(next() < .5, reads()) })
      else {
        const item = { step: step(false, reads()) }
        if (next() < .15) item.onFailure = step(false, reads())
        layer.push(item)
      }
    }
    layers.push(layer)
    open.push(...layer.map(item => item.step ?? item.on))
  }
  return { tag, steps, layers }
}

const tally = () => ({ wrong: 0, missed: 0, extra: 0, flows: 0 })
const totals = { flows: 0, stopped: 0, handled: 0, steps: 0, executed: 0, forecast: { ...tally(), run: 0, maybe: 0, maybeRan: 0, reuse: 0, skip: 0 },
  journalOnly: { ...tally(), run: 0, maybe: 0, reuse: 0, skip: 0 }, prototypeRule: tally(), planDiff: tally(),
  everythingRuns: tally(), mightAsRuns: tally(), whereSure: { steps: 0, prototypeRule: tally(), everythingRuns: tally() }, retry: { ...tally(), run: 0, maybe: 0, reuse: 0 } }
const failures = []

// Counts steps a yes-or-no rule got wrong: ones it said would not run and did, and the reverse.
function score(into, executed, says) {
  let missed = 0, extra = 0
  for (const [name, runs] of says) { if (executed.has(name) && !runs) missed++; if (!executed.has(name) && runs) extra++ }
  into.missed += missed; into.extra += extra; into.wrong += missed + extra
  if (missed + extra) into.flows++
}

for (let f = 0; f < flows; f++) {
  const spec = generate(`check/f${seed}-${f}`)
  const edits = Object.fromEntries(Array.from({ length: next() < .7 ? 1 : 2 }, () => [pick(spec.steps).name, "v2"]))
  // Half the flows have broken steps. One with a handler stays broken; one without stops the run and is then fixed.
  const handled = spec.layers.flat().filter(item => item.onFailure && next() < .5).map(item => item.step)
  const plain = spec.layers.flat().filter(item => !item.onFailure).map(item => item.step ?? item.on)
  const stopper = next() < .5 && plain.length ? pick(plain) : undefined
  if (stopper && next() < .5) { for (const name of Object.keys(edits)) delete edits[name]; edits[stopper] = "v2" }
  for (const step of spec.steps) step.ms = next() < .3 ? 5 + next() * 60 : 0
  const past = next() < .5 ? [{ id: "one" }] : [{ id: "one" }, { id: "two" }]
  for (const run of past) run.fails = [...handled, ...(stopper ? [stopper] : [])]
  if (stopper) totals.stopped++
  if (handled.length) totals.handled++
  const runs = await execute(spec, [...past, { id: "edited", edits, fails: handled }])
  const text = runs.slice(0, past.length).map(toJsonl).join("")
  const plan = await planOf(spec), executed = new Set(runs.at(-1).executed)
  if (runs.at(-1).error) throw new Error("The edited run failed: " + runs.at(-1).error)
  totals.flows++; totals.steps += spec.steps.length; totals.executed += executed.size
  const name = step => step.name.split("/").at(-1)
  for (const [into, given] of [[totals.forecast, plan], [totals.journalOnly, undefined]]) {
    const model = read(text, given), graph = compile(model)
    const ids = model.steps.filter(step => edits[name(step)]).map(step => step.id), says = edit(graph, ids)
    into.run += says.run; into.maybe += says.maybe; into.reuse += says.reuse; into.skip += says.skip
    let bad = 0
    const notes = []
    for (const [i, step] of model.steps.entries()) {
      const ran = executed.has(name(step))
      if (ran && (says.state[i] === REUSE || says.state[i] === SKIP)) { into.missed++; bad++; notes.push([name(step), step.outcome, says.state[i], "ran"]) }
      if (!ran && says.state[i] === RUN) { into.extra++; bad++; notes.push([name(step), step.outcome, says.state[i], "did not run"]) }
      if (into === totals.forecast && ran && says.state[i] === MAYBE) into.maybeRan++
    }
    into.wrong += bad
    if (bad) { into.flows++; failures.push({ tag: spec.tag, exact: Boolean(given), notes, spec, edits, handled, stopper, executed: [...executed] }) }
    if (given) {
      const after = descendants(graph, ids)
      score(totals.prototypeRule, executed, model.steps.map((step, i) => [name(step), after[i] === 1 && step.outcome !== "skipped"]))
      // A forecast that may say "might" has an easy time, so it is also held to a plain
      // yes or no, and the plain rules are also scored on only the steps it was sure of.
      const every = model.steps.map((step, i) => ({ step: name(step), sure: says.state[i] !== MAYBE, runs: says.state[i] === RUN, after: after[i] === 1 && step.outcome !== "skipped" }))
      const sure = every.filter(item => item.sure)
      score(totals.everythingRuns, executed, every.map(item => [item.step, true]))
      score(totals.mightAsRuns, executed, every.map(item => [item.step, item.runs || !item.sure]))
      totals.whereSure.steps += sure.length
      score(totals.whereSure.prototypeRule, executed, sure.map(item => [item.step, item.after]))
      score(totals.whereSure.everythingRuns, executed, sure.map(item => [item.step, true]))
      const moved = new Set(planDiff(plan, await planOf(spec, edits)).rekeyed.map(item => item.id))
      score(totals.planDiff, executed, model.steps.map(step => [name(step), moved.has(step.id) && step.outcome !== "skipped"]))
    }
  }
  // A retry of the unchanged flow follows the journal's order instead.
  const model = read(toJsonl(runs[0]), plan), graph = compile(model)
  const at = model.steps.find(step => name(step) === stopper) ?? pick(model.steps.filter(step => step.outcome === "built"))
  const says = retry(graph, at.id)
  const again = await execute(spec, [past[0], { id: "again", fails: handled, retry: { of: "one", step: at.id } }])
  // The second engine starts afresh, so its own first run decides what came before the step.
  const own = compile(read(toJsonl(again[0]), plan)), expected = retry(own, at.id), ran = new Set(again[1].executed)
  if (again[1].error || !says) throw new Error("The retry failed: " + again[1].error)
  totals.retry.run += expected.run; totals.retry.maybe += expected.maybe; totals.retry.reuse += expected.reuse
  const before = totals.retry.wrong
  score(totals.retry, ran, own.steps.flatMap((step, i) => expected.state[i] === MAYBE ? [] : [[name(step), expected.state[i] === RUN]]))
  if (totals.retry.wrong > before) failures.push({ tag: spec.tag, retry: name(at), spec, handled, stopper, executed: [...ran],
    notes: own.steps.flatMap((step, i) => expected.state[i] !== MAYBE && ran.has(name(step)) !== (expected.state[i] === RUN) ? [[name(step), step.outcome, expected.state[i]]] : []) })
}
console.log(JSON.stringify({ seed, ...totals, failures: failures.length }, null, 1))
if (process.argv[4]) writeFileSync(process.argv[4], JSON.stringify({ seed, totals, failures }, null, 1))
if (failures.length) process.exitCode = 1
