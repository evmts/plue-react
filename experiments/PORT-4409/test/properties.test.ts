/** The promises, on hundreds of small random days, judged by the ground truth and not by the queue. */

import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { evidence } from "../sim/evidence.ts"
import { cached, improved, today } from "../sim/kernel.ts"
import type { Bytes, Queue, Workload } from "../sim/world.ts"
import { partOf, simulate } from "../sim/world.ts"
import { randomWorkload } from "./random.ts"

const days = Array.from({ length: 300 }, (_, index) => index + 1)
const arms = { evidence: evidence(), improved: improved({ maxRuns: 4, maxBatch: 3 }) }
const shape = { maxRuns: 3, maxBatch: 3 }

describe("without flakes", () => {
  for (const [name, arm] of Object.entries(arms)) {
    it(`${name}: everything ends, nothing gets worse, and nobody is blamed for what they did not do`, () => {
      for (const seed of days) {
        const day = randomWorkload(seed)
        const outcome = simulate(day, arm, 3e6)
        const seen = [outcome.landed + outcome.rejected, outcome.regressions, outcome.wrongBlames, outcome.goodSentBack]
        assert.deepEqual(seen, [day.changes.length, 0, 0, 0], `seed ${seed}`)
      }
    })
  }

  for (const [name, arm] of [["today", today(shape)], ["cached", cached(shape)]] as const) {
    it(`${name}: everything ends and nothing gets worse, but good changes are sent back`, () => {
      let sentBack = 0
      for (const seed of days) {
        const day = randomWorkload(seed)
        const outcome = simulate(day, arm, 3e6)
        assert.deepEqual(
          [outcome.landed + outcome.rejected, outcome.regressions],
          [day.changes.length, 0],
          `seed ${seed}`
        )
        sentBack += outcome.goodSentBack
      }
      assert.ok(sentBack > 0)
    })
  }
})

describe("with one execution in twenty flaking", () => {
  for (const [name, arm] of Object.entries(arms)) {
    it(`${name}: everything still ends and nothing gets worse`, () => {
      for (const seed of days) {
        const day = randomWorkload(seed, 0.05)
        const outcome = simulate(day, arm, 3e6)
        assert.deepEqual(
          [outcome.landed + outcome.rejected, outcome.regressions],
          [day.changes.length, 0],
          `seed ${seed}`
        )
      }
    })
  }
})

describe("the judge", () => {
  it("catches a queue that lands whatever it is handed", () => {
    const reckless = (_: Bytes, __: Workload): Queue => {
      let tree: ReadonlyArray<number> = []
      const waiting: Array<number> = []
      return {
        enqueue: (id) => void waiting.push(partOf(id, 0)),
        foreign: (id) => void (tree = [...tree, partOf(id, 0)]),
        finished: () => {},
        repaired: () => {},
        orders: () => {
          const next = waiting.splice(0)
          if (next.length > 0) tree = [...tree, ...next]
          return { executions: [], repairs: [], rejected: [], tree: next.length > 0 ? tree : undefined }
        }
      }
    }
    const caught = days.filter((seed) => simulate(randomWorkload(seed), reckless).regressions > 0)
    assert.ok(caught.length > 100, `${caught.length} of ${days.length}`)
  })
})
