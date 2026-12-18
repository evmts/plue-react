import { createHash } from "node:crypto"
import { expect, it } from "vitest"
import { HistoryIndex } from "../../src/predictive/Features.ts"
import { planChange } from "../../src/predictive/Policy.ts"

// Full plans from 99b80a2c, excluding the clock. Round floating-point signals
// to tolerate last-bit differences in transcendental functions across engines.
const planDigest = (plan: object): string =>
  createHash("sha256").update(
    JSON.stringify(plan, (_, value: unknown) =>
      typeof value === "number" && !Number.isInteger(value) ? Number(value.toPrecision(10)) : value)
  ).digest("hex")

const workloads = [
  [32, "mix", 4, "3474e0e6125dcd9c1d6deee7c8f7814579d50c67768132d1a863fc07a0a55daf"],
  [2048, "mix", 1, "4d931686e38793fe9205d21a7089fdb949de69bcbfed85b746494cae349b5403"],
  [2048, "mix", 8, "4d931686e38793fe9205d21a7089fdb949de69bcbfed85b746494cae349b5403"],
  [2048, "ties", 8, "34072d1ee32beb6016da67b1d7e5521570d8b1e93d1828fe91688f554f1b7f95"],
  [2048, "mandatory", 8, "e696dec333a6c49146e9aad12c29f5eb11afba0034c288fa566cfa5844fcaa6f"],
  [2048, "siblings", 1, "160908e4bc1cd019e224b746984ddd0e83a9fd9ad5718fee7426388cbcab948d"],
  [1024, "correlated", 8, "90a24340a7e580c010ffcfcaea4520d70e6cea5d8c0d2511a9577be0726e0b31"]
] as const

it.each(workloads)("plans %i checks (%s, %i runners)", (size, kind, parallelRunners, expectedDigest) => {
  const at = 1700000000000
  const index = new HistoryIndex()
  const candidates = Array.from({ length: size }, (_, i) => {
    const project = kind === "siblings" ? "shared" : "pkg" + (i >> 2)
    const target = "//" + project + ":test-" + i
    if (kind === "correlated" && i % 7 === 0) {
      index.observe({
        commit: "prior" + (i % 4),
        at: at - 1000,
        target,
        project,
        files: ["src/x.ts"],
        attempts: [false],
        failed: true,
        flaky: false,
        durationMs: 500,
        graphDistance: 1
      })
    }
    return {
      target,
      project,
      graphDistance: i % 3,
      mandatory: kind === "mandatory" || i % 23 === 0,
      expectedDurationMs: kind === "ties" ? 500 : i % 127 === 0 ? 80000 : 100 + ((i * 313) % 4000)
    }
  })
  const change = { commit: "test", at, files: ["src/x.ts"], candidates }
  const times: Array<number> = []
  let digest = ""
  for (let i = 0; i < 7; i++) {
    const { predictionLatencyMs, ...plan } = planChange(change, undefined, {
      stage: "pr",
      mode: "prioritize",
      parallelRunners,
      index
    })
    if (i >= 2) times.push(predictionLatencyMs)
    if (i === 0) {
      expect(plan.selectedTargets).toHaveLength(size)
      expect(plan.skippedTargets).toEqual([])
      digest = planDigest(plan)
      expect(digest).toBe(expectedDigest)
    } else if (i === 6) {
      expect(planDigest(plan)).toBe(digest)
    }
  }
  const medianMs = times.sort((a, b) => a - b)[2]
  process.stdout.write(
    JSON.stringify({ size, kind, parallelRunners, medianMs, digest, peakRssKiB: process.resourceUsage().maxRSS }) + "\n"
  )
})
