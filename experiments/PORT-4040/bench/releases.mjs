/**
 * Replays real releases: record every step on one snapshot, move to the next,
 * and compare each reuse decision with really running the step there.
 *
 * node releases.mjs <empty work directory> <name=checkout> <name=checkout> ...
 */
import { spawnSync } from "node:child_process"
import { join, resolve } from "node:path"
import { corpus } from "./corpus.mjs"

const [directoryText, ...snapshots] = process.argv.slice(2)
const work = resolve(directoryText)
const subject = (directory, traces, ...rest) => {
  const done = spawnSync(process.execPath, ["--import", "../src/register.ts", "subject.ts", ...rest], { cwd: join(directory, "app"), encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1", TRACES: traces } })
  if (done.status !== 0) throw new Error(done.stderr)
  return JSON.parse(done.stdout)
}
const totals = { decisions: 0, changed: 0, unversioned: { stale: 0 }, program: { stale: 0, ran: 0, needless: 0 }, traced: { stale: 0, ran: 0, needless: 0 } }
let previous
for (const [index, snapshot] of snapshots.entries()) {
  const [name, checkout] = snapshot.split("=")
  const directory = join(work, String(index))
  corpus(checkout, directory)
  const traces = join(work, `${index}.log`)
  if (previous !== undefined) {
    const now = subject(directory, previous.traces)
    const row = { from: previous.name, to: name, changed: [], program: 0, traced: [] }
    for (const [step, value] of Object.entries(now)) {
      const was = previous.base[step]
      const changed = value.result !== was.result
      totals.decisions++
      if (changed) { totals.changed++; row.changed.push(step); totals.unversioned.stale++ }
      for (const policy of ["program", "traced"]) {
        const ran = value[policy] !== was[policy]
        if (ran) { totals[policy].ran++; policy === "program" ? row.program++ : row.traced.push(step) }
        if (ran && !changed) totals[policy].needless++
        if (!ran && changed) totals[policy].stale++
      }
    }
    console.log(JSON.stringify(row))
  }
  subject(directory, traces, "record")
  previous = { name, traces, base: subject(directory, traces) }
}
console.log(JSON.stringify(totals))
