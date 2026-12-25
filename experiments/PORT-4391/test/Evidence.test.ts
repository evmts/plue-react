import assert from "node:assert/strict"
import { test } from "node:test"
import { type Decision, Evidence, type Plan } from "../src/Evidence.ts"
import { Random } from "../src/Random.ts"

const plan: Plan = { margin: 0.05, passRisk: 0.05, failRisk: 0.05 }

const feed = (next: () => number, limit = 5000, settings = plan): Evidence => {
  const evidence = new Evidence(settings)
  while (evidence.draws.length < limit && evidence.decision === undefined) {
    const value = next()
    evidence.add({ lo: value, hi: value })
  }
  return evidence
}

test("an equal candidate passes, a worse one fails, and more damage is found sooner", () => {
  assert.equal(feed(() => 0).decision, "pass")
  const small = feed(() => -0.06)
  const large = feed(() => -0.5)
  assert.equal(small.decision, "fail")
  assert.equal(large.decision, "fail")
  assert.ok(large.draws.length < small.draws.length / 2, `${large.draws.length} against ${small.draws.length}`)
})

test("a decision never changes, whatever arrives later", () => {
  const evidence = feed(() => -0.5)
  for (let index = 0; index < 200; index++) assert.equal(evidence.add({ lo: 1, hi: 1 }), "fail")
})

test("the exact chance of a wrong decision, over every possible sequence, is within the risk", () => {
  // Draws are -1 or 1, so 2^16 sequences can be summed instead of sampled.
  const margin = 0.5
  const chance = (wrong: Decision, up: number): number => {
    let total = 0
    const visit = (values: ReadonlyArray<number>, probability: number): void => {
      const evidence = new Evidence({ ...plan, margin })
      for (const value of values) evidence.add({ lo: value, hi: value })
      if (evidence.decision !== undefined) total += evidence.decision === wrong ? probability : 0
      else if (values.length < 16) {
        visit([...values, 1], probability * up)
        visit([...values, -1], probability * (1 - up))
      }
    }
    visit([], 1)
    return total
  }
  // The mean is exactly -margin, then exactly 0: the hardest cases for each promise.
  const pass = chance("pass", 0.25)
  const fail = chance("fail", 0.5)
  assert.ok(pass > 0 && pass <= plan.passRisk, `wrong pass ${pass}`)
  assert.ok(fail > 0 && fail <= plan.failRisk, `wrong fail ${fail}`)
})

test("the interval says the same thing as the decision", () => {
  for (let seed = 0; seed < 60; seed++) {
    const random = new Random(`interval/${seed}`)
    const centre = -0.08 + 0.02 * (seed % 7)
    const evidence = feed(() => centre + 0.4 * (random.next() - 0.5), 60 + 5 * seed)
    const { estimate, high, low } = evidence.interval()
    assert.ok(low <= estimate && estimate <= high, `${low} ${estimate} ${high}`)
    if (evidence.decision === "pass") assert.ok(low >= -plan.margin - 1e-6)
    if (evidence.decision === "fail") assert.ok(high <= 1e-6)
    if (evidence.decision === undefined) assert.ok(low < -plan.margin + 1e-6 && high > -1e-6)
  }
})

test("a missing score counts against both claims", () => {
  const evidence = new Evidence(plan)
  for (let index = 0; index < 2000; index++) assert.equal(evidence.add({ lo: -1, hi: 1 }), undefined)
  assert.deepEqual(evidence.interval(), { estimate: 0, low: -1, high: 1 })
})

test("nonsense is refused", () => {
  for (const margin of [0, 1, -0.1, Number.NaN]) assert.throws(() => new Evidence({ ...plan, margin }), RangeError)
  for (const passRisk of [0, 0.5, Number.NaN]) assert.throws(() => new Evidence({ ...plan, passRisk }), RangeError)
  for (const [lo, hi] of [[-1.1, 0], [0, 1.1], [0.2, 0.1], [Number.NaN, 0]] as const) {
    assert.throws(() => new Evidence(plan).add({ lo, hi }), RangeError)
  }
})
