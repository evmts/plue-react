import assert from "node:assert/strict"
import { test } from "node:test"
import { headToHead, loss, mixture, noDrop, share, sweepShare, worth } from "../src/evidence.ts"

const grid = Array.from({ length: 21 }, (_, index) => index / 20)
const pairs = [[1, 1], [1, 0], [0, 1], [0, 0]] as const
/** The exact expectation over the four outcomes of a pair, `shared` being how far both arms move together. */
const expect = (payoff: (old: number, next: number) => number, old: number, next: number, shared = 0): number =>
  pairs.reduce((sum, [one, two]) => {
    const apart = (one ? old : 1 - old) * (two ? next : 1 - next)
    const together = one === two ? (one ? Math.min(old, next) : 1 - Math.max(old, next)) : one > two ? Math.max(0, old - next) : Math.max(0, next - old)
    return sum + ((1 - shared) * apart + shared * together) * payoff(one, two)
  }, 0)

test("a head-to-head bet never pays on average when the new version is no worse", () => {
  for (const [from, to] of [[0.98, 0.02], [0.98, 0.65], [0.6, 0.1], [0.55, 0.02]] as const) {
    for (const old of grid) {
      for (const next of grid.filter((value) => value >= old)) {
        for (const shared of [0, 0.5, 1]) assert.ok(expect((a, b) => headToHead({ from, to }, a, b), old, next, shared) <= 1 + 1e-12)
      }
      for (const next of grid) assert.ok(headToHead({ from, to }, old, next) >= 0)
    }
    assert.ok(expect((a, b) => headToHead({ from, to }, a, b), from, to) > 1, "and does pay when the bet is right")
  }
})

test("the case bound never pays on average when the case lost that much", () => {
  for (const drop of [0.3, 2 / 3]) {
    for (const quiet of [0, 0.1, 0.25]) {
      for (const old of grid) {
        for (const next of grid.filter((value) => old - value >= drop)) {
          for (const shared of [0, 1]) assert.ok(expect((a, b) => noDrop(quiet, drop, loss(a, b)), old, next, shared) <= 1 + 1e-12)
        }
      }
    }
  }
})

test("the suite bound never pays on average when the loss is on the margin, however it is spread", () => {
  const margin = 0.1
  for (const stake of [0.25 / 0.9, 1 / 0.9]) {
    for (const losses of [[0.1, 0.1, 0.1, 0.1], [0.4, 0, 0, 0], [0.2, 0.2, 0, 0]]) {
      const product = losses.reduce((all, rate) => all * expect((a, b) => sweepShare(stake, margin, loss(a, b)), 1, 1 - rate), 1)
      assert.ok(product <= 1 + 1e-12)
    }
  }
})

test("mixtures start at 1 and suspects never get more than the whole stake", () => {
  assert.ok(Math.abs(worth(mixture([3, 2, 1])) - 1) < 1e-12)
  let total = 0
  for (let rank = 1; rank <= 10_000; rank++) total += share(rank)
  assert.ok(total < 1 && total > 0.999)
})
