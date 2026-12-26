/**
 * A session that crosses its compaction threshold again and again.
 *
 * One compaction cannot show what a long session depends on: that the second
 * summary carries what the first one did, that summaries replace each other
 * in place of piling up, and that the context comes back to the same size
 * every time. These cases drive the production loop through several, over an
 * offline model, and `LongSessionCompaction.bench.ts` prices the same session.
 */
import { describe, expect, it } from "vitest"
import * as LongSession from "./fixtures/longSession.ts"

const shape: LongSession.Shape = { contextWindowTokens: 60_000, frames: 42, outputBytes: 14_000, factEvery: 4 }

describe("a session that keeps crossing its compaction threshold", () => {
  it("keeps the task, every fact and the recent tail in a context that stops growing", async () => {
    const session = await LongSession.run(shape)
    expect(session.faults).toEqual([])
    expect(session.answer).toBe("read 41 modules")
    expect(session.crossings.length).toBeGreaterThanOrEqual(4)
    // Every compaction gives back what the frames since the last one added,
    // and leaves the same context behind: within the one frame its cut may
    // fall either side of.
    const after = session.crossings.map((crossing) => crossing.after)
    const frameTokens = session.crossings[0]!.before / session.crossings[0]!.frame
    expect(Math.max(...after) - Math.min(...after)).toBeLessThan(frameTokens)
    for (const { after, before } of session.crossings) expect(after).toBeLessThan(before * 0.7)
  })

  it("loses the first summary's facts at the second compaction when a summarizer does not extend it", async () => {
    const session = await LongSession.run(shape, { summarize: LongSession.forgetful })
    const second = session.crossings[1]!.frame
    expect(session.faults).toHaveLength(1)
    expect(session.faults[0]).toMatch(new RegExp(`^lost facts: .*FACT 0,.*first at frame ${second}$`))
  })

  it("outgrows the budget when the loop does not compact", async () => {
    const session = await LongSession.run({ ...shape, frames: 16 }, { compacting: false })
    expect(session.crossings).toEqual([])
    expect(session.faults).toEqual([
      expect.stringMatching(/^unbounded context: \d+ tokens sent past a budget of 44000/)
    ])
  })
})
