// Does a replay's speedup hold on other commits? Pass the saved `smithers-ci --json` report of each window:
// node packages/ci/benchmarks/confirm.mjs newer.json older.json
// Exits 0 when confirmed, 1 when not and 2 when a report cannot be read.
import * as Schema from "effect/Schema"
import { readFileSync } from "node:fs"

await import("vibelang/register")
const { ReplayReport } = await import("../src/contract/ReplayReport.vibe")
const { timingOf } = await import("../src/report/Timing.ts")
const decode = Schema.decodeUnknownSync(Schema.fromJsonString(ReplayReport))

const windows = new Map()
const work = new Set()
const reasons = []
let slow = false
// Every report counts, so a faster rerun cannot hide a slow one.
for (const name of process.argv.slice(2)) {
  let report
  try {
    report = decode(readFileSync(name, "utf8"))
  } catch (error) {
    console.error(`cannot read ${JSON.stringify(name)}: ${error.code ?? error.name}`)
    process.exit(2)
  }
  const commits = report.commits.map((pair) => pair.commit).sort()
  windows.set(commits.join(), commits)
  work.add(JSON.stringify([report.repository, report.targets]))
  const { limits, sample, speed } = timingOf(report)
  if (sample === null) reasons.push(`${name}: ${limits.join(", ")}`)
  // An abbreviated id would make overlapping windows look separate.
  else if (commits.length < 10 || commits.some((id) => id.length < 40)) reasons.push(`${name}: needs 10 full commit ids`)
  else if (!(speed > 1 && sample.normalMedianMs < sample.baselineMedianMs)) {
    slow = true
    reasons.push(`${name}: not faster`)
  }
}
const measured = [...windows.values()].flat()
if (work.size > 1) reasons.push("the reports cover different work")
if (windows.size < 2) reasons.push("a second window is needed")
if (new Set(measured).size < measured.length) reasons.push("two windows share a commit")
const verdict = slow && work.size === 1 ? "contradicted" : reasons.length > 0 ? "insufficient" : "confirmed"
console.log(JSON.stringify({ verdict, windows: windows.size, reasons }, null, 2))
process.exitCode = verdict === "confirmed" ? 0 : 1
