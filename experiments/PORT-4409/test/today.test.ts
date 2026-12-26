/**
 * The two things today's queue does to people who did nothing wrong, in the smallest workloads that show them. The
 * kernel is the real one from `packages/smithers/flows/merge-queue`; the other two queues get the same workload.
 */

import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { evidence } from "../sim/evidence.ts"
import { cached, improved, today } from "../sim/kernel.ts"
import type { Workload } from "../sim/world.ts"
import { chance, simulate } from "../sim/world.ts"

const shape = { maxRuns: 2, maxBatch: 1 }
const minute = 60
const base: Workload = {
  name: "small",
  seed: 1,
  checks: [minute, minute, minute, minute],
  changes: [1, 2, 3].map((id) => ({
    id,
    proposed: 10 + id,
    at: 10 + id,
    reads: [id],
    breaks: undefined,
    clash: undefined
  })),
  foreign: [],
  flake: 0,
  machines: 100,
  setup: 0,
  fixSeconds: 5 * minute,
  fixRate: 1,
  maxAttempts: 2
}

describe("a target somebody broke past the queue", () => {
  const red: Workload = {
    ...base,
    foreign: [
      { id: 900_000, at: 0, reads: [0], breaks: 0, repairs: undefined },
      { id: 900_001, at: 24 * 60 * minute, reads: [0], breaks: undefined, repairs: 900_000 }
    ]
  }

  for (
    const [name, arm] of [["today's queue", today(shape)], [
      "today's queue over a caching runner",
      cached(shape)
    ]] as const
  ) {
    it(`makes ${name} blame and in the end reject every change, though none reads the broken check`, () => {
      const outcome = simulate(red, arm)
      assert.deepEqual(
        {
          good: outcome.good,
          landed: outcome.landed,
          rejected: outcome.goodRejected,
          blames: outcome.blames,
          wrong: outcome.wrongBlames
        },
        { good: 3, landed: 0, rejected: 3, blames: 6, wrong: 6 }
      )
    })
  }

  it("does not concern the evidence queue: the changes land in the time their own checks take", () => {
    const outcome = simulate(red, evidence())
    assert.deepEqual([outcome.landed, outcome.blames, outcome.regressions, Math.max(...outcome.waits)], [3, 0, 0, 1])
  })

  it("holds today's kernel up, even over evidence, once one change does read the broken check", () => {
    const [first, ...others] = red.changes
    const touching = { ...red, changes: [{ ...first!, reads: [0, 1] }, ...others] }
    const kernel = simulate(touching, improved(shape))
    assert.deepEqual([kernel.landed, kernel.blames, kernel.regressions], [3, 0, 0])
    assert.ok(Math.min(...kernel.waits) > 23 * 60)
    // The evidence queue holds the one change whose check cannot tell, and lands the others.
    const outcome = simulate(touching, evidence())
    assert.deepEqual([outcome.landed, outcome.blames, outcome.regressions], [3, 0, 0])
    assert.deepEqual(outcome.waits.map((wait) => wait > 23 * 60), [true, false, false])
  })
})

describe("one execution that fails for no reason", () => {
  // A seed whose only flake is the first look at the check with the change applied. The repair is other bytes.
  const flake = 0.2
  const one = { ...base, checks: [minute], changes: [{ ...base.changes[0]!, reads: [0] }], flake }
  const seed = Array.from({ length: 1000 }, (_, index) => index).find((candidate) => {
    const flakes = (bytes: string): boolean => chance(candidate, bytes) < flake
    return flakes("0|16#0") && !flakes("0|16#1") && !flakes("0|17#0")
  })!

  it("makes today's queue send a good change back to its author", () => {
    const outcome = simulate({ ...one, seed }, today(shape))
    assert.deepEqual([outcome.blames, outcome.wrongBlames, outcome.landed], [1, 1, 1])
    assert.equal(outcome.waits[0], 1 + 5 + 1)
  })

  for (
    const [name, arm] of [["the cached", cached(shape)], ["the improved", improved(shape)], [
      "the evidence",
      evidence()
    ]] as const
  ) {
    it(`makes ${name} queue look once more`, () => {
      const outcome = simulate({ ...one, seed }, arm)
      assert.deepEqual([outcome.blames, outcome.landed, outcome.waits[0]], [0, 1, 2])
    })
  }
})
