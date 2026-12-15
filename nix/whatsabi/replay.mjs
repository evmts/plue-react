// Run only in a disposable archive made by replay.sh.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, rmSync } from "node:fs"
import { relative } from "node:path"
import { offlinePattern, products, session } from "./validate.mjs"

const [repo, revision, order] = process.argv.slice(2)
const git = (...args) => execFileSync("git", ["-C", repo, ...args])
assert.equal(process.env.SMITHERS_REPLAY_ROOT, process.cwd())
assert.match(revision, /^[a-f0-9]{40}$/)
const parent = git("rev-parse", revision + "^1")
  .toString()
  .trim()
function load(ref) {
  execFileSync("tar", ["-xf", "-"], { input: git("archive", ref) })
}
function clean() {
  for (const format of ["esm", "cjs", "types"]) rmSync("lib." + format, { recursive: true, force: true })
}
async function warm() {
  load(parent)
  clean()
  const worker = await session()
  try {
    const initial = await worker.validate()
    load(revision)
    const result = await worker.validate()
    return { ...result, warmup: initial.ms, outputs: products() }
  } finally {
    await worker.close()
  }
}
function control() {
  load(revision)
  clean()
  const start = performance.now()
  for (const format of ["esm", "cjs", "types"]) {
    execFileSync(
      process.execPath,
      ["node_modules/typescript/bin/tsc", "-p", "tsconfig." + format + ".json"],
      { stdio: ["ignore", "ignore", "inherit"] }
    )
    if (format !== "types")
      execFileSync("cp", ["package." + format + ".json", "lib." + format + "/package.json"])
  }
  const buildMs = performance.now() - start
  execFileSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--threads=false",
      "-t",
      offlinePattern,
      "--reporter=json",
      "--outputFile=report.json"
    ],
    { stdio: ["ignore", "ignore", "inherit"] }
  )
  const ms = performance.now() - start
  const report = JSON.parse(readFileSync("report.json"))
  const inventory = report.testResults
    .flatMap((file) =>
      file.assertionResults.map((t) => [
        relative(".", file.name),
        t.fullName.trimStart(),
        { passed: "pass", skipped: "skip" }[t.status]
      ])
    )
    .sort()
  return { ms, buildMs, inventory, outputs: products() }
}
let baseline, candidate
if (order === "first") {
  baseline = control()
  candidate = await warm()
} else {
  candidate = await warm()
  baseline = control()
}
assert.deepEqual(candidate.outputs, baseline.outputs)
assert.deepEqual(candidate.inventory, baseline.inventory)
const hash = (data) => createHash("sha256").update(JSON.stringify(data)).digest("hex")
console.log(
  JSON.stringify({
    revision,
    parent,
    order,
    baselineMs: baseline.ms,
    warmMs: candidate.ms,
    fullBuildMs: baseline.buildMs,
    warmBuildMs: candidate.buildMs,
    warmupMs: candidate.warmup,
    selected: candidate.selected,
    emitted: candidate.emitted.length,
    outputCount: candidate.outputs.size,
    outputHash: hash([...candidate.outputs].map(([p, h]) => [relative(".", p), h])),
    testHash: hash(candidate.inventory),
    passed: candidate.inventory.filter((t) => t[2] === "pass").length,
    skipped: candidate.inventory.filter((t) => t[2] === "skip").length
  })
)
