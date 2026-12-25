import assert from "node:assert/strict"
import test from "node:test"
import { candidateFirst, disagreement, nextInstance, SWEEP_EVERY } from "../lib/schedule.mjs"

const population = () =>
  new Map(Array.from({ length: 40 }, (_, index) => [`instance-${String(index).padStart(2, "0")}`, {
    solved: index < 8 ? 2 : 4,
    unsolved: index < 8 ? 2 : 0,
    usd: 0.5,
    pairs: 0
  }]))

const walk = (records, pairs, seed = 1) => {
  const chosen = []
  for (let index = 0; index < pairs; index += 1) {
    const { id, reason } = nextInstance({ index, records, seed })
    records.get(id).pairs += 1
    chosen.push({ id, reason })
  }
  return chosen
}

test("the schedule is a function of the seed and the record", () => {
  assert.deepEqual(walk(population(), 60), walk(population(), 60))
  assert.notDeepEqual(walk(population(), 60), walk(population(), 60, 2))
})

test("most pairs go where a disagreement is likely, and every instance is still reached", () => {
  const records = population()
  const chosen = walk(records, 40 * SWEEP_EVERY)
  const focus = chosen.filter((pair) => pair.reason === "focus")
  const uneven = focus.filter((pair) => records.get(pair.id).unsolved > 0)
  assert.ok(uneven.length / focus.length > 0.8)
  assert.ok([...records.values()].every((record) => record.pairs > 0))
})

test("at the same record, the dearer instance is chosen less", () => {
  const records = population()
  records.get("instance-00").usd = 5
  walk(records, 400)
  assert.ok(records.get("instance-00").pairs * 5 < records.get("instance-01").pairs)
})

test("an instance with a run in flight is never chosen", () => {
  const records = population()
  const busy = new Set([...records.keys()].slice(1))
  for (let index = 0; index < 8; index += 1) {
    assert.equal(nextInstance({ busy, index, records, seed: 3 }).id, "instance-00")
  }
  busy.add("instance-00")
  assert.throws(() => nextInstance({ busy, index: 0, records, seed: 3 }), /already has a run in flight/)
})

test("an instance that starts to disagree draws more pairs", () => {
  assert.ok(disagreement({ solved: 5, unsolved: 1 }) > 4 * disagreement({ solved: 6, unsolved: 0 }))
})

test("the coin is fair and does not follow the sweep", () => {
  const flips = Array.from({ length: 20_000 }, (_, index) => candidateFirst("coin-test", index))
  const share = (list) => list.filter(Boolean).length / list.length
  assert.ok(Math.abs(share(flips) - 0.5) < 0.015)
  assert.ok(Math.abs(share(flips.filter((_, index) => index % SWEEP_EVERY === 0)) - 0.5) < 0.03)
  const repeats = flips.slice(1).filter((flip, index) => flip === flips[index])
  assert.ok(Math.abs(repeats.length / flips.length - 0.5) < 0.015)
})
