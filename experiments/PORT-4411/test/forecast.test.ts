import { Graph } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { type Arm, arms, declare, measure, memory } from "../bench/harness.ts"
import { durationOf } from "../bench/play.ts"
import type { Input } from "../bench/inputs.ts"
import { within } from "../src/capacity.ts"
import { play } from "../src/forecast.ts"
import { flowOf, seeded, Step } from "./run.ts"

const oneColumn = (lengths: ReadonlyArray<number>, width: number): Input => ({
  name: "played",
  columns: ["work"],
  cards: lengths.map((ms, index) => ({ id: `c${index}`, ms: [ms] })),
  width
})
const played = (arm: Arm, input: Input) =>
  play(Graph.build(declare(arm, input), { input: null }), { duration: durationOf(input) }).makespan

// What each shape must cost, worked out from the lengths alone.
const expected: Readonly<Record<Arm, (lengths: ReadonlyArray<number>, width: number) => number>> = {
  today: (lengths, width) => {
    let total = 0
    for (let at = 0; at < lengths.length; at += width) total += Math.max(...lengths.slice(at, at + width))
    return total
  },
  lanes: (lengths, width) =>
    Math.max(...Array.from({ length: width }, (_, lane) => lengths.filter((_, index) => index % width === lane).reduce((sum, ms) => sum + ms, 0))),
  rolling: (lengths, width) => {
    const free = Array.from({ length: width }, () => 0)
    for (const ms of lengths) {
      const soonest = free.indexOf(Math.min(...free))
      free[soonest]! += ms
    }
    return Math.max(...free)
  },
  capacity: (lengths, width) => expected.rolling(lengths, width)
}

describe("play", () => {
  it("costs each shape what its arithmetic says", () => {
    for (let seed = 1; seed <= 150; seed += 1) {
      const next = seeded(seed)
      const width = 1 + next(6)
      const lengths = Array.from({ length: 1 + next(24) }, () => 1 + next(200))
      for (const arm of arms) {
        assert.equal(played(arm, oneColumn(lengths, width)), expected[arm](lengths, width), `${arm}, seed ${seed}`)
      }
    }
  })

  it("never finds lanes slower than batches, and keeps capacity within twice the best possible", () => {
    for (let seed = 200; seed < 350; seed += 1) {
      const next = seeded(seed)
      const width = 1 + next(6)
      const lengths = Array.from({ length: 1 + next(24) }, () => 1 + next(200))
      const input = oneColumn(lengths, width)
      const floor = Math.max(...lengths, lengths.reduce((sum, ms) => sum + ms, 0) / width)
      assert.ok(played("lanes", input) <= played("today", input), `seed ${seed}`)
      assert.ok(played("capacity", input) <= floor * (2 - 1 / width) + 1e-9, `seed ${seed}`)
    }
  })

  it("ends the calls of a real run in the order they really end, and is never the slower of the two", async () => {
    // Chosen so that no two endings are closer than 100 ms under any arm.
    const input = oneColumn([40, 240, 100, 200, 200, 300], 2)
    for (const arm of arms) {
      const graph = Graph.build(declare(arm, input), { input: null })
      const forecast = play(graph, { duration: durationOf(input) })
      const card = new Map(Graph.nodes(graph).map((node) => [node.id, (node.payload as any)?.item?.id as string | undefined]))
      const order = [...forecast.calls].sort(([, left], [, right]) => left.end - right.end).map(([id]) => card.get(id))
      const real = await measure(arm, input, memory)
      assert.deepEqual(real.ended.map((key) => key.split("/")[0]), order, arm)
      assert.ok(real.makespan >= forecast.makespan - 2, `${arm} beat its forecast`)
    }
  })

  it("answers for another width from the same plan", () => {
    const lengths = [9, 7, 5, 3, 8, 6, 4, 2]
    const graph = Graph.build(declare("capacity", oneColumn(lengths, 4)), { input: null })
    for (const width of [1, 2, 3, 4, 8]) {
      const seen = play(graph, { duration: durationOf(oneColumn(lengths, 4)), limits: { calls: width } }).makespan
      assert.equal(seen, expected.capacity(lengths, width))
    }
  })

  it("refuses a plan that cancels work instead of guessing", () => {
    const graph = Graph.build(flowOf(() => within({ calls: 2 }, Node.race({ a: Step.call({ id: "a", ms: 1 }), b: Step.call({ id: "b", ms: 1 }) }))), { input: null })
    assert.throws(() => play(graph, { duration: () => 1 }), /cancels its losers/)
  })
})
