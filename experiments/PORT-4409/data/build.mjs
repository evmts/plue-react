// Derives the representative workload from the Smithers repository itself.
//
//   node experiments/PORT-4409/data/build.mjs <repository root> > experiments/PORT-4409/data/smithers.json
//
// It reads three things and invents nothing:
//   - every workspace `package.json`: the projects and what each depends on. A check reads its own project and
//     everything that project depends on, to the end;
//   - `packages/repo-targets/ci/timings.json`: the recorded seconds of each build target;
//   - `packages/ci/benchmarks/gh-runs/smithersai__smithers.jsonl.gz`: the files changed by 120 real revisions.
//
// A project's targets are packed in label order into check jobs of at most 15 minutes (a longer single target is a job
// of its own). A project with no recorded target gets one job of the median job length.
//
// A changed file outside every project is judged conservatively: files that no check reads (root prose, `docs/`,
// `.changeset/`, `.agents/`) touch nothing, and every other one (lockfiles, shared configuration, directories the graph
// does not know) touches EVERY check. That is the unfavourable reading for a queue that profits from independence.
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"

const root = process.argv[2]
if (root === undefined) {
  process.stderr.write("usage: build.mjs <repository root>\n")
  process.exit(2)
}
const jobSeconds = 900

const manifests = []
const walk = (directory) => {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    if (["node_modules", "fixtures", "dist", ".git", ".jj"].includes(entry.name)) continue
    const path = directory === "" ? entry.name : `${directory}/${entry.name}`
    if (entry.isDirectory()) walk(path)
    else if (entry.name === "package.json" && directory !== "") manifests.push(directory)
  }
}
walk("")
manifests.sort()

const byName = new Map()
const read = new Map()
for (const directory of manifests) {
  const manifest = JSON.parse(readFileSync(join(root, directory, "package.json"), "utf8"))
  if (typeof manifest.name !== "string") continue
  byName.set(manifest.name, directory)
  read.set(directory, manifest)
}
const projects = [...read.keys()]
const direct = new Map(projects.map((directory) => {
  const manifest = read.get(directory)
  const names = [manifest.dependencies, manifest.devDependencies, manifest.peerDependencies]
    .flatMap((group) => Object.keys(group ?? {}))
  return [
    directory,
    names.map((name) => byName.get(name)).filter((other) => other !== undefined && other !== directory)
  ]
}))

const targets = new Map()
const { durationMs } = JSON.parse(readFileSync(join(root, "packages/repo-targets/ci/timings.json"), "utf8"))
for (const label of Object.keys(durationMs).sort()) {
  const directory = label.slice(2).split(":")[0]
  if (!read.has(directory)) continue
  targets.set(directory, [...(targets.get(directory) ?? []), durationMs[label] / 1000])
}
const checks = []
const unmeasured = []
for (const directory of projects) {
  const seconds = targets.get(directory)
  if (seconds === undefined) {
    unmeasured.push(directory)
    continue
  }
  let filled = 0
  for (const each of seconds) {
    if (filled > 0 && filled + each > jobSeconds) {
      checks.push({ project: projects.indexOf(directory), seconds: Math.ceil(filled) })
      filled = 0
    }
    filled += each
  }
  checks.push({ project: projects.indexOf(directory), seconds: Math.ceil(filled) })
}
const lengths = checks.map((check) => check.seconds).sort((left, right) => left - right)
const median = lengths[Math.floor(lengths.length / 2)]
for (const directory of unmeasured) checks.push({ project: projects.indexOf(directory), seconds: median })

const owner = (file) =>
  projects.filter((directory) => file.startsWith(`${directory}/`)).sort((left, right) => right.length - left.length)[0]
const inert = /^(docs\/|\.changeset\/|\.agents\/|LICENSE$|[^/]+\.md$)/
const changes = []
const lines = gunzipSync(readFileSync(join(root, "packages/ci/benchmarks/gh-runs/smithersai__smithers.jsonl.gz")))
  .toString("utf8").split("\n").filter((line) => line !== "")
for (const line of lines) {
  const { changedFiles } = JSON.parse(line)
  if (!Array.isArray(changedFiles)) continue
  const touched = new Set()
  let everything = false
  for (const file of changedFiles) {
    const directory = owner(file)
    if (directory !== undefined) touched.add(projects.indexOf(directory))
    else if (!inert.test(file)) everything = true
  }
  changes.push(everything ? "all" : [...touched].sort((left, right) => left - right))
}

process.stdout.write(`${
  JSON.stringify({
    source: "smithersai/smithers 4610240e6f75b58872a18c1364435d0aa4c5c5d7",
    projects: projects.map((directory) => direct.get(directory).map((other) => projects.indexOf(other))),
    checks: checks.map((check) => [check.project, check.seconds]),
    changes
  })
}\n`)
