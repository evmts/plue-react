import assert from "node:assert/strict"
import { test } from "node:test"
import { compile, descendants, edit, effects, estimate, MAYBE, retry, REUSE, RUN, SKIP, why } from "../src/forecast.mjs"
import { card, layout } from "../src/layout.mjs"
import { graph } from "./graphs.mjs"

const step = (id, extra = {}) => ({ id, name: id, tier: "sealed", shared: true, outcome: "built", samples: [100], costs: [1], moves: 1, ...extra })
const link = (from, to, reads = true) => ({ from, to, reads })
const states = (run, says) => Object.fromEntries(run.steps.map((item, i) => [item.id, says.state[i]]))

test("an effect runs again in a new run even when it is nowhere near the edit", () => {
  const run = { shares: true, steps: [step("a"), step("b", { tier: "compensable", shared: false }), step("c")], links: [link("a", "b"), link("a", "c")] }
  const g = compile(run), says = edit(g, ["c"])
  assert.deepEqual(states(run, says), { a: REUSE, b: RUN, c: RUN })
  assert.equal(says.reason[1], why.effect)
  // The rule the prototype draws misses it.
  assert.equal(descendants(g, ["c"])[1], 0)
})

test("a saved step is reused when only its order depends on the edit", () => {
  const run = { shares: true, steps: [step("a"), step("value"), step("order"), step("unsaid")], links: [link("a", "value"), link("a", "order", false), link("a", "unsaid", null)] }
  assert.deepEqual(states(run, edit(compile(run), ["a"])), { a: RUN, value: MAYBE, order: REUSE, unsaid: MAYBE })
})

test("a changed value names the step it came from, and a link that does not say looks further back", () => {
  const run = { shares: true, steps: [step("a"), step("b"), step("c")], links: [link("a", "b", false), link("b", "c", null)] }
  const says = edit(compile(run), ["a"])
  assert.deepEqual(states(run, says), { a: RUN, b: REUSE, c: MAYBE })
  assert.equal(says.cause[2], 0)
})

test("a path is only in question when the step that decides it may answer differently", () => {
  const run = { shares: true, steps: [step("other"), step("decide"), step("yes"), step("no", { outcome: "skipped" })], links: [link("decide", "yes", false), link("decide", "no", false)],
    gates: [{ step: "yes", by: "decide", on: "value" }, { step: "no", by: "decide", on: "value" }] }
  assert.deepEqual(states(run, edit(compile(run), ["other"])), { other: RUN, decide: REUSE, yes: REUSE, no: SKIP })
  assert.deepEqual(states(run, edit(compile(run), ["decide"])), { other: REUSE, decide: RUN, yes: REUSE, no: MAYBE })
  assert.deepEqual(states(run, edit(compile(run), ["no"])), { other: REUSE, decide: REUSE, yes: REUSE, no: SKIP })
})

test("a stopped run leaves work that was never done, not work that is skipped", () => {
  const run = { shares: true, steps: [step("broken", { outcome: "failed" }), step("after", { outcome: "unreached", shared: false }), step("late", { outcome: "unreached", shared: false, left: true })], links: [link("broken", "after", false)] }
  assert.deepEqual(states(run, edit(compile(run), ["broken"])), { broken: RUN, after: RUN, late: MAYBE })
})

test("one run cannot show that a host shares results, so nothing is promised", () => {
  const steps = [step("a"), step("b")]
  for (const [shares, b] of [[true, REUSE], [undefined, MAYBE], [false, RUN]])
    assert.deepEqual(states({ steps }, edit(compile({ shares, steps, links: [] }), ["a"])), { a: RUN, b })
})

test("a retry follows the record's order, not the links", () => {
  const run = { shares: true, steps: [step("a", { began: 1, ended: 2 }), step("slow", { began: 3, ended: 9 }), step("b", { began: 4, ended: 5 }), step("c", { began: 6, ended: 7 })], links: [link("a", "slow"), link("a", "b"), link("b", "c")] }
  assert.deepEqual(states(run, retry(compile(run), "b")), { a: REUSE, slow: RUN, b: RUN, c: RUN })
  assert.equal(retry(compile({ ...run, steps: [...run.steps, step("never", { outcome: "skipped" })] }), "never"), undefined)
})

test("time is the longest chain and cost is the sum", () => {
  const run = { shares: true, steps: ["a", "b", "c", "d"].map(id => step(id, { tier: "compensable", shared: false })), links: [link("a", "b"), link("a", "c"), link("b", "d"), link("c", "d")] }
  const g = compile(run), guess = estimate(g, edit(g, ["a"]))
  assert.deepEqual([guess.time.middle, guess.cost.middle, guess.untimed], [300, 4, 0])
  assert.deepEqual(estimate(g, edit(g, ["a"])), guess)
})

test("missing history is counted, never filled in", () => {
  const run = { shares: true, steps: [step("a", { samples: [], costs: [] })], links: [] }
  const g = compile(run), guess = estimate(g, edit(g, ["a"]))
  assert.deepEqual([guess.untimed, guess.unpriced], [1, 1])
})

test("an outside effect is listed when it may be repeated", () => {
  const run = { shares: true, steps: [step("a"), step("post", { tier: "irreversible", shared: false })], links: [] }
  const g = compile(run)
  assert.deepEqual(effects(g, edit(g, ["a"])), [1])
})

test("a broken record is refused by name", () => {
  assert.throws(() => compile({ steps: [step("a"), step("b")], links: [link("a", "b"), link("b", "a")] }), /circle/)
  assert.throws(() => compile({ steps: [step("a")], links: [link("gone", "a")] }), /Unknown step gone/)
  assert.throws(() => compile({ steps: [step("a"), step("a")], links: [] }), /share an id/)
  assert.throws(() => edit(compile({ steps: [step("a")], links: [] }), ["gone"]), /Unknown step gone/)
})

// A second opinion with none of the forecast's code: play out one possible next
// run with real values and a real cache, and see that the forecast allowed it.
function play(run, edited, coin, shares) {
  const steps = new Map(run.steps.map(item => [item.id, item])), ran = new Set(), moved = new Map()
  const visit = id => {
    if (moved.has(id)) return moved.get(id)
    moved.set(id, false)
    const item = steps.get(id), before = run.links.filter(l => l.to === id)
    for (const l of before) visit(l.from)
    const gates = (run.gates ?? []).filter(gate => gate.step === id), flips = gates.some(gate => visit(gate.by) && coin() < .5)
    const taken = item.outcome === "skipped" ? flips : !flips
    if (!taken) return false
    const reads = before.some(l => l.reads && moved.get(l.from))
    const fresh = edited.has(id) || item.tier !== "sealed" || !item.shared || !shares || item.outcome === "skipped" || reads
    if (fresh) ran.add(id)
    const now = fresh && coin() < .7
    moved.set(id, now)
    return now
  }
  for (const item of run.steps) visit(item.id)
  return ran
}

test("no possible run surprises the forecast on 600 generated workflows", () => {
  let missed = 0, extra = 0, prototypeMissed = 0, blind = 0
  for (let seed = 1; seed <= 600; seed++) {
    const run = { ...graph(5 + seed % 60, seed), shares: [true, false, undefined][seed % 3] }, g = compile(run), chosen = new Set(["n" + seed * 7 % run.steps.length])
    let at = seed
    const coin = () => { at = Math.imul(at, 48271) % 2147483647; return Math.abs(at) / 2147483647 }
    const says = edit(g, chosen), drawn = descendants(g, chosen), off = edit({ ...g, base: new Uint8Array(g.count) }, chosen)
    for (let round = 0; round < 6; round++) {
      const ran = play(run, chosen, coin, run.shares ?? coin() < .5)
      for (const [i, item] of run.steps.entries()) {
        const did = ran.has(item.id)
        if (did && says.state[i] !== RUN && says.state[i] !== MAYBE) missed++
        if (!did && says.state[i] === RUN) extra++
        if (did && !drawn[i]) prototypeMissed++
        if (did && off.state[i] !== RUN && off.state[i] !== MAYBE) blind++
      }
    }
  }
  assert.deepEqual([missed, extra], [0, 0])
  // The check has teeth: both simpler rules fail it.
  assert.ok(prototypeMissed > 1000 && blind > 1000, `${prototypeMissed} ${blind}`)
})

test("the picture puts every step below what it waits for, and no two overlap", () => {
  for (const size of [1, 14, 500]) {
    const run = graph(size, 3), g = compile(run), { x, y } = layout(g)
    for (const { from, to } of run.links) assert.ok(y[g.index.get(from)] + card.height <= y[g.index.get(to)])
    const taken = new Set()
    for (let i = 0; i < g.count; i++) { const spot = `${x[i]},${y[i]}`; assert.ok(!taken.has(spot)); taken.add(spot) }
    for (let i = 0; i < g.count; i++) for (let j = 0; j < i; j++) assert.ok(y[i] !== y[j] || Math.abs(x[i] - x[j]) >= card.width)
  }
})
