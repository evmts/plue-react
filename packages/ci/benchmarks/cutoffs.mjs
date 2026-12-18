// From the repository root, run node packages/ci/benchmarks/cutoffs.mjs (Node 24).
// Synthetic calibration only. See packages/ci/benchmarks/README.md for the December 15, 2026
// Smithers median (34 jobs per run) and same-machine comparison instructions.
import assert from "node:assert/strict"
import { freezePolicyCutoffs } from "../src/predictive/Cutoffs.ts"

const samples = Array.from({ length: 24 * 34 }, (_, i) => {
  const run = Math.floor(i / 34)
  const job = i % 34
  return {
    runKey: String(run),
    commit: String(Math.floor(run / 2)),
    target: "job-" + job,
    probability: ((i * 13) % 31) / 32,
    estimatedDurationMs: 1000 + ((job * 113) % 97) * 1000,
    actualDurationMs: 500 + ((i * 47) % 101) * 1000,
    mandatory: job === 0,
    failed: i % 23 === 0,
    flaky: false
  }
})

for (const [scenario, input] of [
  ["mixed", samples],
  ["control: no failures, no cutoff sweep", samples.map((row) => ({ ...row, failed: false }))]
]) {
  // The warmup checks repeatability. Compare the printed policies across revisions separately.
  const expected = freezePolicyCutoffs(input)
  const timesMs = []
  for (let i = 0; i < 7; i++) {
    const start = performance.now()
    const result = freezePolicyCutoffs(input)
    timesMs.push(performance.now() - start)
    assert.deepEqual(result, expected)
  }
  const medianMs = [...timesMs].sort((a, b) => a - b)[3]
  console.log(JSON.stringify({ node: process.version, scenario, samples: input.length, timesMs, medianMs, expected }))
}
