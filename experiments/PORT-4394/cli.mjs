#!/usr/bin/env node
// witness check | run | record
import { inspect, parseArgs } from "node:util"
import { makeCodec } from "./src/codec.mjs"
import { open } from "./src/project.mjs"

const help = `witness check    Say what an edit changed and which test files must run. Runs nothing.
witness run      The same, then run those files and record them.
witness record   Run and record every test file.

--root DIR   project root (.)            --from DIR    package that has typescript and vitest (.)
--config F   Vitest config               --state DIR   where records live (node_modules/.cache/witness)
--json       one JSON object             --calls       also record the calls of pure functions, so that
                                         check can show which results an edit changed`

const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s")
const time = ms => ms < 1000 ? Math.round(ms) + " ms" : (ms / 1000).toFixed(1) + " s"

function shown(text) {
  const [first, ...rest] = makeCodec(() => false, new WeakSet()).decode(text)
  const print = v => inspect(v, { depth: 3, breakLength: Infinity, maxStringLength: 60, maxArrayLength: 6, compact: 9 }).slice(0, 160)
  if (!rest.length) return "(" + first.map(print).join(", ") + ")"
  const [threw, value] = rest
  return threw ? "throws " + value.name + ": " + value.message : print(value)
}

export function report(d, { limit = 5 } = {}) {
  const lines = []
  if (d.note) lines.push(d.note)
  if (!d.tests) return lines
  const run = d.tests.filter(t => t.reasons.length)
  const same = d.behaviour.filter(b => !b.failed && !b.differ.length)
  const calls = same.reduce((n, b) => n + b.same.size, 0)
  if (same.length === 1) lines.push(same[0].name + " in " + same[0].path + ": same result for " + plural(calls, "recorded call"))
  if (same.length > 1) lines.push(same.length + " functions give the same result for " + plural(calls, "recorded call"))
  for (const b of d.behaviour) {
    if (same.includes(b)) continue
    if (b.failed) { lines.push(b.name + " in " + b.path + ": could not be replayed, " + b.failed); continue }
    lines.push(b.name + " in " + b.path + ": " + b.differ.length + " of " + plural(b.differ.length + b.same.size, "recorded call") + " changed")
    for (const [, input, before, after] of b.differ.slice(0, limit)) {
      const [x, y] = [shown(before), after === null ? "a value that cannot be compared" : shown(after)]
      lines.push("  " + b.name + shown(input) + " was " + x + ", now " + (x === y ? y + " (an argument or an object identity differs)" : y))
    }
  }
  for (const u of d.silent) lines.push("No recorded test runs " + u.name + " in " + u.path + ":" + u.lines[0])
  const saved = d.tests.filter(t => !t.reasons.length)
  lines.push(run.length ? "Run " + run.length + " of " + plural(d.tests.length, "test file") + "." : "Nothing to run. All " + plural(d.tests.length, "test file") + " still hold.")
  for (const t of run.slice(0, 20)) lines.push("  " + t.test + ": " + t.reasons[0].text + (t.reasons.length > 1 ? ", and " + (t.reasons.length - 1) + " more" : ""))
  if (run.length > 20) lines.push("  and " + (run.length - 20) + " more")
  const ms = saved.reduce((n, t) => n + (t.ms || 0), 0)
  if (run.length && ms) lines.push("Skipped work: " + time(ms) + " of test time.")
  return lines
}

if (import.meta.main) {
  const { values: v, positionals: [verb = "check"] } = parseArgs({ allowPositionals: true, options: { root: { type: "string" }, from: { type: "string" }, config: { type: "string" },
    state: { type: "string" }, json: { type: "boolean" }, calls: { type: "boolean" }, help: { type: "boolean" } } })
  if (v.help || !["check", "run", "record"].includes(verb)) { console.log(help); process.exit(v.help ? 0 : 2) }
  const started = performance.now()
  const p = open({ root: v.root, from: v.from, config: v.config, state: v.state })
  let files
  if (verb !== "record") {
    const d = await p.check()
    files = d.tests?.filter(t => t.reasons.length).map(t => t.test)
    if (v.json) console.log(JSON.stringify({ ...d, behaviour: d.behaviour?.map(b => ({ path: b.path, name: b.name, failed: b.failed, same: b.same?.size, differ: b.differ })) }))
    else console.log([...report(d), "Checked in " + time(performance.now() - started) + "."].join("\n"))
  }
  if (verb === "record" || verb === "run" && (!files || files.length)) {
    const r = await p.record({ files, calls: v.calls })
    const bad = r.results.filter(t => !t.ok)
    console.log(bad.length ? plural(bad.length, "test file") + " failed." : plural(r.results.length, "test file") + " passed.", "Took " + time(r.wall) + ".")
    for (const t of bad) console.log("  " + t.path + ": " + (t.error ?? "failed").split("\n")[0])
    if (bad.length || r.settings.unhandled) process.exitCode = 1
  }
}
