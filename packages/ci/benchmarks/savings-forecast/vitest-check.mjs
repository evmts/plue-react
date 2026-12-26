// Compares static reuse with real Vitest timings and with the tests Vitest itself relates to a source file.
// This runs code from the measured repository. Use a trusted one, in a sandbox, without credentials.
//
// node vitest-check.mjs --clone BARE --commit SHA --checkout DIRECTORY --timings vitest.json --work NEW_DIRECTORY
//   [--package packages/name/] [--project NAME ...] [--probes 6] [--wrap "unshare -n --"]
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { openHistory, walk } from "./history.mjs"
import { reusedAt } from "./reuse.mjs"
import { protocol } from "./run.mjs"

const { values } = parseArgs({
  options: {
    checkout: { type: "string" },
    clone: { type: "string" },
    commit: { type: "string" },
    package: { type: "string", default: "" },
    probes: { type: "string", default: "6" },
    project: { type: "string", multiple: true, default: [] },
    timings: { type: "string" },
    work: { type: "string" },
    wrap: { type: "string", default: "" }
  }
})
for (const name of ["checkout", "clone", "commit", "timings", "work"]) {
  if (!values[name]) throw new Error(`Needs --${name}`)
}
const root = realpathSync(values.checkout) + "/"
const local = (path) => path.replace(root, "")
const report = (path) => JSON.parse(readFileSync(path, "utf8")).testResults
mkdirSync(values.work) // fails on an old directory, so a stale report is never read

const time = new Map()
for (const { endTime, name, startTime } of report(values.timings)) {
  time.set(local(name), (time.get(local(name)) ?? 0) + endTime - startTime)
}
const history = openHistory({ directory: values.clone })
const shares = []
let tip
for (const step of walk(history, history.commits(values.commit, protocol.window.scoredCommits + 1), false)) {
  tip = step.graph
  if (!step.before) continue
  const reused = new Set(reusedAt(step.before, step.graph, step.changed))
  const timed = tip.tests.filter((test) => time.has(test))
  const total = (tests) => tests.reduce((sum, test) => sum + time.get(test), 0)
  shares.push(total(timed.filter((test) => reused.has(test))) / total(timed))
}

const sources = tip.sources.filter((path) => path.startsWith(`${values.package}src/`) && !path.endsWith(".d.ts"))
const probes = Array.from({ length: Number(values.probes) }, (_, i) => {
  const source = sources[Math.floor((i + 0.5) * sources.length / Number(values.probes))]
  const out = join(realpathSync(values.work), `related-${i}.json`)
  const [command, ...args] = [
    ...values.wrap.split(" ").filter(Boolean),
    join(root, "node_modules/.bin/vitest"),
    "related",
    root + source,
    "--run",
    "--passWithNoTests",
    ...values.project.map((name) => `--project=${name}`),
    "--reporter=json",
    `--outputFile=${out}`
  ]
  spawnSync(command, args, {
    cwd: root + values.package,
    env: { CI: "1", HOME: process.env.HOME, PATH: process.env.PATH },
    stdio: "ignore",
    timeout: 60_000
  })
  if (!existsSync(out)) return { source, error: "Vitest wrote no report" }
  const related = report(out).map((result) => local(result.name))
  const affected = tip.affected([source])
  return {
    source,
    related: related.length,
    affected: affected.size,
    wronglyReusable: related.filter((test) => tip.tests.includes(test) && !affected.has(test)),
    notCounted: related.filter((test) => !tip.tests.includes(test))
  }
})
console.log(JSON.stringify(
  { timeWeightedReuse: shares.reduce((sum, share) => sum + share, 0) / shares.length, timedFiles: time.size, probes },
  null,
  2
))
