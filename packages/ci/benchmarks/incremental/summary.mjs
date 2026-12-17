// Results concern the pinned targets only. Controlled comments, red probes,
// fresh tests and historical commits answer different questions. Never
// combine those timings or extrapolate them to whole CI pipelines.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const read = name => {
  const lines = readFileSync(new URL("./samples/" + name + ".jsonl", import.meta.url), "utf8").trim().split("\n")
  const rows = lines.map(line => JSON.parse(line))
  assert.deepEqual(rows.map(r => r.language).sort(), ["go", "python", "rust", "zig"])
  return rows
}
function median(values) {
  assert(values.length && values.every(n => n > 0 && Number.isFinite(n)))
  const sorted = [...values].sort((a, b) => a - b)
  return (sorted[Math.floor((values.length - 1) / 2)] + sorted[Math.floor(values.length / 2)]) / 2
}
console.log("Warm build, test and lint medians in ms. Graph discovery is separate.")
for (const { language, discoveryMs, rows } of read("proof")) {
  console.log(language, "discovery", discoveryMs)
  for (const { kind, arms } of rows) {
    assert.deepEqual(arms.native.reused, [])
    const red = Object.values(arms.native.executed).some(code => code !== 0)
    assert.equal(red, kind === "failure" || kind === "sharedFailure")
    for (const arm of Object.values(arms)) {
      assert.deepEqual(arm.verdict, arms.native.executed)
      assert.deepEqual(Object.keys(arm.actions), Object.keys(arm.executed))
      for (const key of arm.reused) assert.equal(arm.verdict[key], 0)
    }
  }
  for (const kind of ["leaf", "shared", "docs"]) {
    const group = rows.filter(row => row.kind === kind)
    assert.equal(group.length, 3)
    const times = ["native", "coarse", "fine"].map(key => median(group.map(r => r.arms[key].ms)))
    console.log(kind, "native / coarse / fine", ...times, "ratio", (times[0] / times[2]).toFixed(2))
  }
  assert.equal(rows.filter(row => row.kind === "failure").length, 1)
  assert.equal(rows.filter(row => row.kind === "sharedFailure").length, 1)
}
console.log("Warm test targets in ms. Excludes warmup 7 and negative control 0.")
for (const { language, rows } of read("pair")) {
  assert.deepEqual(rows.map(r => r.i), [7, 6, 5, 4, 3, 2, 1, 0])
  const pairs = rows.slice(1, -1)
  const native = median(pairs.map(r => r.nativeTest))
  const bazel = median(pairs.map(r => r.bazelTest))
  console.log(language, "planned / Bazel", native, bazel, "ratio", (bazel / native).toFixed(2),
    "faster in", pairs.filter(r => r.nativeTest < r.bazelTest).length, "of 6")
}
for (const { status } of read("verifylint")) assert(status > 0)
console.log("Historical changes, one observation each in ms")
for (const { repo, sha, measurements: { native, fine } } of read("replay")) {
  console.log(repo, sha, "native / fine", native.ms, fine.ms)
}
