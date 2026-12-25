import assert from "node:assert/strict"
import test from "node:test"
import { recordedLanes, RIG, SAME_CONFIGURATION } from "../lib/recorded.mjs"
import { betaCdf, meanInterval, verdictInterval } from "../bench/fixed.mjs"
import { history, makeWorld } from "../bench/world.mjs"
import { RELIABILITY } from "../lib/schedule.mjs"

const lanes = recordedLanes(RIG)
const records = history(lanes)
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length
const spread = (values) => Math.sqrt(mean(values.map((value) => (value - mean(values)) ** 2)))

const compared = (before, after) => {
  const ids = [...records.keys()]
  const ratio = (key) => ids.map((id) => Math.log(after(id)[key] / before(id)[key]))
  return {
    moved: ids.filter((id) => before(id).resolved !== after(id).resolved).length,
    cost: spread(ratio("usd")),
    time: spread(ratio("seconds"))
  }
}

test("the simulated benchmark is as noisy as the recorded one, and no noisier", () => {
  const simulated = Array.from({ length: 400 }, (_, seed) => {
    const world = makeWorld(records, {}, `calibration/${seed}`)
    const [first, second] = [0, 120].map((minute) =>
      new Map([...records.keys()].map((id) => [id, world.run("baseline", id, minute)]))
    )
    return compared((id) => first.get(id), (id) => second.get(id))
  })
  const recorded = []
  for (const [index, before] of SAME_CONFIGURATION.entries()) {
    for (const after of SAME_CONFIGURATION.slice(index + 1)) {
      recorded.push(compared((id) => lanes.get(before).get(id), (id) => lanes.get(after).get(id)))
    }
  }
  // Six pairs of recorded lanes moved 2, 3, 4, 5, 4 and 7 verdicts.
  assert.ok(Math.abs(mean(simulated.map((row) => row.moved)) - mean(recorded.map((row) => row.moved))) < 1)
  const priced = recorded.filter((row) => Number.isFinite(row.cost))
  for (const key of ["cost", "time"]) {
    const [model, real] = [simulated, priced].map((rows) => mean(rows.map((row) => row[key])))
    assert.ok(Math.abs(model / real - 1) < 0.15, `${key}: ${model} simulated, ${real} recorded`)
  }
})

test("the reliability prior is the best fit to the recorded verdicts", () => {
  // The Polya urn: each verdict seen makes the same verdict likelier next time.
  const likelihood = ({ solved, unsolved }) => {
    let sum = 0
    for (const record of records.values()) {
      let [a, b] = [solved, unsolved]
      for (let draw = 0; draw < record.solved; draw += 1, a += 1) sum += Math.log(a / (a + b))
      for (let draw = 0; draw < record.unsolved; draw += 1, b += 1) sum += Math.log(b / (a + b))
    }
    return sum
  }
  const best = likelihood(RELIABILITY)
  for (const solved of [0.05, 0.15, 0.25, 0.4, 0.6, 1, 2]) {
    for (const unsolved of [0.02, 0.05, 0.075, 0.15, 0.3, 1, 2]) {
      assert.ok(likelihood({ solved, unsolved }) < best, `${solved}, ${unsolved} fits better`)
    }
  }
})

test("a change does to the simulated benchmark what its name says", () => {
  const world = makeWorld(records, { cost: 0.5, breaks: 4 }, "effect")
  const broken = [...world.truth.values()].filter((row) => row.baseline > 0.95 && row.candidate < 0.05)
  assert.equal(broken.length, 4)
  assert.ok(world.expectedChange < -3.7)
  const id = records.keys().next().value
  const bill = (arm) => mean(Array.from({ length: 4000 }, () => world.run(arm, id, 0).usd))
  assert.ok(Math.abs(bill("candidate") / bill("baseline") - 0.5) < 0.05)
})

test("the fixed-size comparator uses textbook values", () => {
  assert.ok(Math.abs(betaCdf(0.3, 2, 5) - 0.579825) < 1e-9)
  // Clopper-Pearson for 7 of 10: 0.3475 to 0.9333.
  const { high, low } = verdictInterval({ wins: 7, losses: 3 }, 0.05)
  assert.ok(Math.abs(1 / (1 + Math.exp(-low)) - 0.3475) < 5e-4)
  assert.ok(Math.abs(1 / (1 + Math.exp(-high)) - 0.9333) < 5e-4)
  // t with 4 degrees of freedom: 3 +/- 2.776 * 0.7071.
  assert.ok(Math.abs(meanInterval([1, 2, 3, 4, 5], 0.05).high - 4.9632) < 5e-4)
})
