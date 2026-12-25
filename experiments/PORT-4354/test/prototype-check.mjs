// Runs the prototype's own flow on the real engine, makes the edit it shows,
// and compares what ran with what the prototype and the forecast each promise.
//   ORACLE=<dir> [PROTOTYPE=<mockups/source>] node test/prototype-check.mjs
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { compile, edit, estimate, MAYBE, retry, RUN } from "../src/forecast.mjs"
import { read } from "../src/journal.mjs"
import { fromPrototype } from "../src/prototype.mjs"
import { execute, planOf, toJsonl } from "./engine.mjs"

const prototype = await import(pathToFileURL(resolve(process.env.PROTOTYPE ?? resolve(import.meta.dirname, "../../../docs/flow-builder/mockups/source"), "src/flow.ts")).href)
const drawn = fromPrototype(prototype.MORNING_TRIAGE, { skipped: ["bundle", "defer"] })
const works = new Map(drawn.steps.map(step => [step.id, step]))
const step = (id, extra = {}) => ({ name: id, tier: works.get(id).tier, shared: works.get(id).shared, answer: "hash",
  reads: drawn.links.filter(link => link.to === id && link.reads && link.from !== "triage" && link.from !== "test").map(link => link.from), ...extra })
// The same shape: a decision, one arm that holds the rest, and a handler no failure reaches.
// Every sealed step is published to the shared cache, the reading kindest to the prototype.
const spec = { tag: "prototype/morning-triage", decide: () => true,
  steps: ["issues", "triage", "defer", "repro", "test", "bundle", "approve", "change", "writetest", "checks", "pr", "notify"].map(id =>
    step(id, ["repro", "defer"].includes(id) ? { reads: ["triage"] } : {})),
  layers: [[{ step: "issues" }], [{ on: "triage", then: [[{ step: "repro" }], [{ step: "test", onFailure: "bundle" }], [{ step: "approve" }],
    [{ step: "change" }], [{ step: "writetest" }], [{ step: "checks" }], [{ step: "pr" }], [{ step: "notify" }]], else: [[{ step: "defer" }]] }]] }

const first = await execute(spec, [{ id: "first" }, { id: "again" }, { id: "edited", edits: { checks: "v2" } }])
const node = Object.fromEntries(first[0].events.filter(event => event.kind.endsWith("node-settled") && event.payload.action)
  .map(event => [event.payload.action.split("/").at(-1), event.payload.nodeId]))
const second = await execute(spec, [{ id: "first" }, { id: "retried", retry: { of: "first", step: node.checks } },
  { id: "both", edits: { checks: "v2" }, retry: { of: "first", step: node.checks } }])
const [, again, edited] = first, [, retried, both] = second

const graph = compile(drawn), says = edit(graph, ["checks"]), cost = estimate(graph, says)
const names = forecast => drawn.steps.filter((_, i) => forecast.state[i] === RUN || forecast.state[i] === MAYBE).map(item => item.id)
// The engine model asks nobody, so the person step is compared separately.
const recorded = read(first.slice(0, 2).map(toJsonl).join(""), await planOf(spec)), own = compile(recorded)
const short = forecast => Object.fromEntries([["run", RUN], ["might", MAYBE]].map(([word, state]) => [word, recorded.steps.filter((_, i) => forecast.state[i] === state).map(item => item.name.split("/").at(-1))]))
// Everything it said runs did, and nothing ran that it had not at least allowed.
const holds = ({ run, might }, ran) => run.every(name => ran.includes(name)) && ran.every(name => run.includes(name) || might.includes(name))
const same = (a, b) => [...a].sort().join() === [...b].sort().join()
const report = {
  prototype: { runs: prototype.REKEYED, ms: prototype.REKEY_RUN_MS, cost: 0.02 },
  engine: { unchangedFlowRunAgain: again.executed, afterEdit: edited.executed, retryWithoutEdit: retried.executed,
    retryWithEdit: both.error?.match(/"code":"([^"]+)"/)?.[1] ?? both.executed },
  forecastFromJournal: { afterEdit: short(edit(own, [node.checks])), retry: short(retry(own, node.checks)), shares: recorded.shares },
  forecastFromPrototypeData: { runs: names(says), ms: cost.time.middle, cost: +cost.cost.middle.toFixed(2) }
}
report.agree = { prototype: same(prototype.REKEYED, edited.executed), forecast: holds(report.forecastFromJournal.afterEdit, edited.executed),
  retry: holds(report.forecastFromJournal.retry, retried.executed) }
console.log(JSON.stringify(report, null, 1))
if (!report.agree.forecast || !report.agree.retry || report.agree.prototype) process.exitCode = 1
