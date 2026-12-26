import { describe, expect, it } from "vitest"
import { calls, crash, everyCall, foldPasses, maxPasses, once, settled, terminal } from "./ChainResumeFixture.ts"

// Timings live in ChainResumeScaling.bench.ts. These are the counts behind them.
describe("Chain resume cost", () => {
  it("replays a crashed link from one read, without the handlers or the author", async () => {
    const { crashed, whole } = await crash(3, 2)
    const live = calls - settled
    const resumed = await once(crashed, 3)
    expect(resumed).toEqual({
      appends: live + 1,
      authored: 0,
      events: whole,
      // The call whose receipt was lost runs again: at least once, by contract.
      executed: everyCall(3).slice(-live),
      read: crashed.length,
      reads: 1,
      result: terminal(3)
    })
  })

  it("folds the journal a constant number of times, not once per call", async () => {
    const { crashed } = await crash(3, 0)
    expect(await foldPasses(crashed, 3)).toBeLessThan(maxPasses)
  })
})
