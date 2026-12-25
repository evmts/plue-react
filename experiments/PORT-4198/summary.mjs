/** Prints `bench-corpus.mjs` output as counts. `node summary.mjs corpus.json` */
import { readFileSync } from "node:fs"

const report = JSON.parse(readFileSync(process.argv[2], "utf8"))
const measured = report.filter((each) => each.skipped === undefined)
const rootOf = (name) => name.split(".")[0]
const total = { packages: measured.length, roots: 0, exports: 0, ms: 0, improvedMs: 0, called: 0 }
const load = { "failed on workerd": [], "prototype missed": [], "prototype false": [] }
const call = { prototype: 0, unknown: 0, improvedRoots: 0, improvedExports: 0 }
const failures = []
for (const each of measured) {
  total.roots += each.rows.length
  total.exports += each.exports.length
  total.ms += each.ms
  total.improvedMs += each.improvedMs
  total.called += each.sampled.called ?? 0
  if (each.sampled.error !== undefined) failures.push({ package: each.name, sampling: each.sampled.error })
  for (const row of each.rows) {
    const said = each.exports.filter((one) => rootOf(one.name) === row.root).every((one) => one.load)
    if (!row.loads) load["failed on workerd"].push(`${each.name} ${row.root}`)
    if (!row.loads && said) load["prototype missed"].push(`${each.name} ${row.root}`)
    if (row.loads && !said) load["prototype false"].push(`${each.name} ${row.root}`)
    if (row.reads.length > 0) {
      call.improvedRoots++
      call.improvedExports += each.exports.filter((one) => rootOf(one.name) === row.root).length
    }
  }
  call.prototype += each.exports.filter((one) => one.call === "breaks").length
  call.unknown += each.exports.filter((one) => one.call === "unknown").length
  for (const [name, error] of Object.entries(each.sampled.failures ?? {})) {
    failures.push({
      package: each.name,
      export: name,
      prototype: each.exports.find((one) => one.name === name)?.call,
      improved: each.rows.find((row) => row.root === rootOf(name)).reads.join(" ") || "runs",
      error
    })
  }
}
console.log(JSON.stringify({ skipped: report.filter((each) => each.skipped).map((each) => each.name), total, load, call, failures }, undefined, 1))
