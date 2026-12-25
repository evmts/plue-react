// node --test packages/ci/benchmarks/confirm.test.mjs
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { test } from "node:test"

const here = import.meta.dirname
const [green] = JSON.parse(readFileSync(`${here}/../test/fixtures/replay-report.example.json`)).commits
const jobs = { replayed: 1, total: 1 }
const base = { version: 1, jobs, baselineWallMs: 0, normalWallMs: 0, speedup: 0, mismatches: 0 }
const replay = (first, most, rest = most, repository = "a/b") => ({
  ...base,
  repository,
  commits: [...Array(10).keys()].map((i) => ({
    ...green,
    jobs,
    commit: `${first + i}`.padStart(40, "0"),
    baseline: { ...green.baseline, wallMs: 2e4 },
    normal: { ...green.normal, wallMs: i < 6 ? most : rest }
  }))
})
const newer = replay(11, 2e3)
const older = replay(1, 2e3, 23e3)
const cases = [
  [0, "confirmed", newer, older],
  [1, "1: not faster", newer, replay(1, 2e3, 6e4)],
  [1, "2: not faster", newer, older, replay(1, 23e3)],
  [1, "a second window", newer],
  [1, "share a commit", newer, replay(2, 2e3)],
  [1, "different work", newer, replay(1, 23e3, 23e3, "c")],
  [1, "1: Totals", newer, { ...older, stopped: "disk" }],
  [2, "cannot read", newer, {}]
]
for (const [status, said, ...reports] of cases) {
  test(said, () => {
    process.chdir(mkdtempSync("/tmp/confirm-"))
    reports.forEach((report, i) => writeFileSync(`${i}`, JSON.stringify(report)))
    const run = spawnSync(process.execPath, [`${here}/confirm.mjs`, ...Object.keys(reports)], { encoding: "utf8" })
    assert.equal(run.status, status)
    assert.ok((run.stdout + run.stderr).includes(said))
  })
}
