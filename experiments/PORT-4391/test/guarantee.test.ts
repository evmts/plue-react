import assert from "node:assert/strict"
import { test } from "node:test"
import { concurrent, dropping, duel, effort, ideal, peeking, rate, rerun, worlds } from "../bench/guarantee.ts"
import * as Methods from "../bench/methods.ts"
import * as World from "../bench/World.ts"

const { failRisk, margin, passRisk } = Methods.plan
const repeats = 1500
/** Three standard errors above a promise of 5%. */
const slack = 3 * Math.sqrt(0.05 * 0.95 / repeats)
const worse = World.withDrop(worlds.graded, -margin)

for (const name of ["graded", "binary", "broken"] as const) {
  test(`the duel keeps both promises: ${name}`, () => {
    const world = worlds[name]
    const passes = rate(repeats, name, "pass", duel(World.withDrop(world, -margin)))
    const fails = rate(repeats, name, "fail", duel(world))
    assert.ok(passes <= passRisk + slack, `wrong passes ${passes}`)
    assert.ok(fails <= failRisk + slack, `wrong fails ${fails}`)
  })
}

test("the duel is right nearly every time when the difference is clear", () => {
  assert.ok(rate(200, "clear", "fail", duel(World.withDrop(worlds.graded, -2 * margin))) >= 0.98)
  assert.ok(rate(200, "clear", "pass", duel(World.withDrop(worlds.graded, margin))) >= 0.98)
})

test("the duel needs fewer draws than a fixed-size test sized with the noise known in advance", () => {
  for (const world of [worlds.graded, worse]) assert.ok(effort(400, "test", world) < 0.8 * ideal(world))
})

// Negative controls. Each breaks one rule of the method, and this harness must see it.

test("control: peeking at a fixed-size test breaks the promise", () => {
  assert.ok(rate(repeats, "peek", "pass", peeking(worse)) > 2 * passRisk)
})

test("control: counting draws as they finish breaks it, and draw order repairs it", () => {
  assert.ok(rate(repeats, "order", "pass", concurrent(worse, "finished")) > 2 * passRisk)
  assert.ok(rate(repeats, "order", "pass", concurrent(worse, "drawn")) <= passRisk + slack)
})

test("control: leaving out missing scores passes more bad candidates", () => {
  const world = World.withDrop(worlds.broken, -margin)
  const kept = rate(repeats, "missing", "pass", duel(world))
  const left = rate(repeats, "missing", "pass", dropping(world))
  assert.ok(left > kept + 0.03, `${left} against ${kept}`)
})

test("control: rerunning until green beats a gate that forgets, not the duel", () => {
  assert.ok(rate(repeats, "rerun", "pass", rerun["duel that forgets"](worse)) > 1.5 * passRisk)
  assert.ok(rate(repeats, "rerun", "pass", rerun.duel(worse)) <= passRisk + slack)
})
