import { performance } from "node:perf_hooks"
import { expect, it } from "vitest"
import { feedback, reduceSummary } from "../../src/live/Feedback.vibe"

it("bounds a 100,000-target check to a single compact report", () => {
  const revision = "b".repeat(40)
  const statuses = ["hit", "ran", "skipped", "failed"] as const
  const results = Array.from({ length: 100000 }, (_, i) => ({
    label: "//app:target" + i,
    status: statuses[i % 4]!,
    error: "src/app.ts:" + (i + 1) + ":1: private"
  }))
  const summary = { results, revision, elapsedMs: 30000, firstFailureMs: 100, ok: false }
  const durations: Array<number> = []
  for (let sample = 0; sample < 11; sample++) {
    const start = performance.now()
    const receipt = reduceSummary(summary, results)
    const result = feedback(revision, { phase: "finished", receipt })
    const bytes = Buffer.byteLength(JSON.stringify(result))
    if (sample !== 0) durations.push(performance.now() - start)
    expect(result.conclusion).toBe("failure")
    expect(result.markdown).toContain("| 25000 | 25000 | 25000 | 25000 |")
    expect(result.annotations).toHaveLength(10)
    expect(bytes).toBeLessThan(8192)
  }
  process.stdout.write(JSON.stringify({ targets: results.length, warmRenderingMs: durations }) + "\n")
})
