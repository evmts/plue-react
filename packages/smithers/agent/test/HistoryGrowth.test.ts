/**
 * The shape of an agent's requests as its history grows, over 24 real turns.
 *
 * Every settled turn stays in the window, so two things decide what a long run
 * costs. Each request must repeat the one before it byte for byte and only add
 * to it, or the provider's prompt cache misses. And each turn must add only its
 * own observation, or the total sent grows faster than the history does.
 * `HistoryGrowth.bench.ts` follows the same runs further and times them.
 */
import * as CallLedger from "@smthrs/harness/CallLedger"
import { describe, expect, it } from "vitest"
import { addedBytes, run, spread } from "./HistoryGrowthRun.ts"

const turns = 24
const observationBytes = 2_048

describe("agent history growth", () => {
  it("repeats the previous request and adds one observation of constant size per turn", async () => {
    const growth = await run({ turns, observationBytes, names: "reused" })
    expect(growth.requestBytes).toHaveLength(turns)
    // Each settled call ran once; no turn re-executed the ones before it.
    expect(growth.reads).toBe(turns - 1)
    expect(growth.compactions).toBe(0)
    expect(growth.rewrittenAt).toBeUndefined()
    // The route encodes each request the same number of times however long the history is.
    expect(spread(growth.encodings)).toBe(0)

    // From request 2 on, only the digits of counters and stamps vary.
    const added = addedBytes(growth).slice(2)
    expect(Math.min(...added)).toBeGreaterThan(observationBytes)
    expect(Math.max(...added)).toBeLessThan(2 * observationBytes)
    expect(spread(added)).toBeLessThanOrEqual(32)
  })

  it("charges a newly bound name at most one panel line in each later request", async () => {
    const reused = addedBytes(await run({ turns, observationBytes, names: "reused" }))
    const growth = await run({ turns, observationBytes, names: "fresh" })
    expect(growth.requestBytes).toHaveLength(turns)
    expect(growth.reads).toBe(turns - 1)
    expect(growth.rewrittenAt).toBeUndefined()
    addedBytes(growth).forEach((added, held) => {
      expect(added - reused[held]!).toBeLessThanOrEqual(held * (CallLedger.width + 8))
    })
  })
})
