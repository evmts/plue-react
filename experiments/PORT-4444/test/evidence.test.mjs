import assert from "node:assert/strict"
import test from "node:test"
import { interval, ratioEvidence, verdictEvidence } from "../lib/evidence.mjs"
import { ALPHA as TOTAL, assess } from "../lib/experiment.mjs"

/** Each of the three keys gets a third of the promised error rate. */
const ALPHA = TOTAL / 3
const THRESHOLD = Math.log(2 / ALPHA)

/** The verdict key exactly as the experiment reads it, with nothing known of cost or time. */
const verdictKey = (counts, center = 1) =>
  assess(
    { ...counts, visited: new Set(), cost: [], time: [] },
    { resolved: { need: "no-worse", center }, cost: { need: "any", center: 0 }, time: { need: "any", center: 0 } },
    1
  ).keys.resolved

/**
 * The exact chance that a rule EVER fires over `count` disagreements, when each
 * favours the candidate with probability `win`. No sampling: every (won, lost)
 * state carries its probability and leaves the walk once the rule fires.
 */
const everFires = (rule, win, count) => {
  let fired = 0
  let states = new Map([[0, 1]])
  for (let n = 1; n <= count; n += 1) {
    const next = new Map()
    for (const [wins, mass] of states) {
      for (const [after, share] of [[wins + 1, win], [wins, 1 - win]]) {
        if (rule({ wins: after, losses: n - after })) fired += mass * share
        else next.set(after, (next.get(after) ?? 0) + mass * share)
      }
    }
    states = next
  }
  return fired
}

test("a change that does nothing is called different less often than promised, however often it is read", () => {
  const rule = (counts) => {
    const { better, worse } = verdictKey(counts)
    return better || worse
  }
  const chance = everFires(rule, 0.5, 600)
  assert.ok(chance <= ALPHA, `${chance} > ${ALPHA}`)
  assert.ok(chance > ALPHA / 10, `${chance}: the promise is kept by never saying anything`)
})

test("negative control: an ordinary 5% test read after every pair is caught by the same calculation", () => {
  const rule = ({ losses, wins }) => wins + losses >= 6 && Math.abs(wins - losses) / Math.sqrt(wins + losses) > 1.96
  assert.ok(everFires(rule, 0.5, 600) > 0.4)
})

test("at the margin itself, 'no worse' and 'not that much better' are each wrong less often than promised", () => {
  for (const margin of [0.5, 1.26, 2]) {
    const atMargin = 1 / (1 + Math.exp(margin))
    const cleared = (counts) => verdictKey(counts, margin).status === "met"
    assert.ok(everFires(cleared, atMargin, 400) <= ALPHA / 2)
    const refuted = (seen) => verdictEvidence(seen, margin, -1) >= THRESHOLD
    assert.ok(everFires(refuted, 1 - atMargin, 400) <= ALPHA / 2)
  }
})

test("a real difference is found", () => {
  assert.ok(everFires((counts) => verdictKey(counts).worse, 0.12, 40) > 0.95)
})

test("the ratio bet is fair for any magnitudes when labels are swapped at random", () => {
  // Every one of the 2^10 ways to swap labels, on ratios that include a huge outlier.
  const sizes = [0.01, 0.3, 0.5, 0.5, 0.9, 1.4, 0.2, 7, 0.05, 40]
  for (const side of [1, -1]) {
    let sum = 0
    for (let swap = 0; swap < 2 ** sizes.length; swap += 1) {
      sum += Math.exp(ratioEvidence(sizes.map((size, bit) => swap & (1 << bit) ? -size : size), 0, side))
    }
    assert.ok(Math.abs(sum / 2 ** sizes.length - 1) < 1e-9)
  }
})

test("an interval ends exactly where the evidence crosses, and says nothing without data", () => {
  const ratios = [-0.9, -0.8, -1.2, -0.1, -0.5, -0.7, -2, -0.3, -0.9, -1, -0.4, -0.8]
  const evidence = (center, side) => ratioEvidence(ratios, center, side)
  const { high, low } = interval(evidence, ALPHA)
  assert.ok(low < high && high < 0)
  assert.ok(Math.abs(evidence(high, -1) - THRESHOLD) < 1e-6)
  assert.ok(Math.abs(evidence(low, 1) - THRESHOLD) < 1e-6)
  const silent = interval((center, side) => ratioEvidence([], center, side), ALPHA)
  assert.deepEqual(silent, { low: -Infinity, high: Infinity })
  const oneSided = interval((center, side) => verdictEvidence({ wins: 12, losses: 0 }, center, side), ALPHA)
  assert.ok(oneSided.low > 0 && oneSided.high === Infinity)
})

test("evidence is symmetric in the two harnesses", () => {
  assert.equal(verdictEvidence({ wins: 9, losses: 2 }, 0.4, 1), verdictEvidence({ wins: 2, losses: 9 }, -0.4, -1))
  const ratios = [0.2, -0.9, 1.3]
  assert.ok(Math.abs(ratioEvidence(ratios, 0.3, 1) - ratioEvidence(ratios.map((r) => -r), -0.3, -1)) < 1e-12)
})
