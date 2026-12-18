import { createHash } from "node:crypto"
import { expect, it } from "vitest"
import { HistoryIndex } from "../../src/predictive/Features.ts"
import { planChange } from "../../src/predictive/Policy.ts"

// Full cold-model plans. Keep all decision fields except the machine-dependent clock.
const workloads = [
  [32, "mix", 4],
  [2048, "mix", 1],
  [2048, "mix", 8],
  [2048, "ties", 8],
  [2048, "mandatory", 8],
  [2048, "siblings", 1],
  [1024, "correlated", 8]
] as const

it.each(workloads)("plans %i checks (%s, %i runners)", (size, kind, parallelRunners) => {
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
      digest = createHash("sha256").update(JSON.stringify(plan)).digest("hex")
    } else if (i === 6) {
      expect(createHash("sha256").update(JSON.stringify(plan)).digest("hex")).toBe(digest)
    }
  }
  const medianMs = times.sort((a, b) => a - b)[2]
  process.stdout.write(
    JSON.stringify({ size, kind, parallelRunners, medianMs, digest, peakRssKiB: process.resourceUsage().maxRSS }) + "\n"
  )
})
