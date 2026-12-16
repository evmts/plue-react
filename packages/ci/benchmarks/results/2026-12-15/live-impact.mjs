// Run with Node 26 from a clean Smithers checkout after building smithers-ci.
// One change repeated in a single process. These are local timings only.
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
const load = (name) => import(pathToFileURL(resolve("packages/ci/dist/esm/predictive", name + ".js")))
const { parseTargetGraph } = await load("Impact")
const { extractLiveSnapshot } = await load("Snapshot")
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim()
if (git("status", "--porcelain")) throw new Error("Requires a clean checkout")
const commit = git("rev-parse", "HEAD")
const changedFiles = git("diff", "--name-only", "--no-renames", "HEAD^", "HEAD").split("\n")
const candidateLabels = [
  ...parseTargetGraph(JSON.parse(readFileSync(".smithers/target-index.json", "utf8"))).targets.keys()
]
const samples = []
for (let i = 0; i < 20; i++) {
  const start = performance.now()
  const result = extractLiveSnapshot({ repoRoot: process.cwd(), changedFiles, candidateLabels })
  const ms = performance.now() - start
  const entry = { ms, parsedFiles: result.parsedFilesCount, candidates: result.candidates.length }
  samples.push(entry)
  console.error(i + 1, ms, entry.parsedFiles, entry.candidates)
}
if (git("rev-parse", "HEAD") !== commit || git("status", "--porcelain")) throw new Error("Checkout changed")
const t = samples.map((x) => x.ms).sort((a, b) => a - b)
console.log(
  JSON.stringify(
    {
      commit,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      changedFiles,
      metric:
        "Repeated local extractLiveSnapshot elapsed milliseconds on one change, including Git and AST analysis. No multi-repo inference.",
      p50Ms: t[9],
      p95Ms: t[18],
      samples
    },
    null,
    2
  )
)
