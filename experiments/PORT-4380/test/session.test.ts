import assert from "node:assert/strict"
import { test } from "node:test"
import { against, commit, open, type Options, type Outcome, plan, type Planned, type State, verdict } from "../src/session.ts"

const cases = Array.from({ length: 10 }, (_, index) => `case-${index}`)
const run = (outcome: (planned: Planned, state: State) => Outcome, options: Partial<Options> = {}): State => {
  const state = open({ cases, ...options })
  for (let batch = plan(state); batch !== undefined; batch = plan(state)) commit(state, batch, batch.trials.map((trial) => outcome(trial, state)))
  return state
}
const pass = ({ both }: Planned): Outcome => both ? { next: 1, old: 1 } : { next: 1 }

test("an unbroken run ships", () => {
  const state = run(pass)
  assert.deepEqual(verdict(state), { verdict: "SHIP", knownFailures: [] })
  assert.ok(state.runs <= 50, `${state.runs} runs`)
})

test("a collapsed case is blocked by name", () => {
  const state = run((trial) => trial.case === 3 ? { next: 0, old: 1 } : pass(trial))
  assert.deepEqual(verdict(state), { verdict: "BLOCK", because: "case", worse: ["case-3"] })
})

test("the failure that raises a suspicion is not itself evidence", () => {
  const state = open({ cases })
  const batch = plan(state)!
  commit(state, batch, batch.trials.map((trial) => trial.case === 3 ? { next: 0, old: 1 } : pass(trial)))
  assert.ok(Math.abs(against(state) - 1) < 1e-12)
  assert.deepEqual(plan(state), { kind: "head-to-head", trials: Array.from({ length: 4 }, () => ({ case: 3, both: true })) })
})

test("nor is it when both versions were already running side by side", () => {
  const state = open({ cases })
  const batch = { kind: "head-to-head", trials: [{ case: 3, both: true }] } as const
  commit(state, batch, [{ next: 0, old: 1 }])
  assert.ok(state.cases[3]!.suspect !== undefined && Math.abs(against(state) - 1) < 1e-12)
})

test("losses in every case at once are blocked", () => {
  assert.equal(verdict(run(() => ({ next: 0, old: 1 }))).verdict, "BLOCK")
})

test("a case both versions always fail ships and is listed", () => {
  const state = run((trial) => trial.case === 3 ? { next: 0, old: 0 } : pass(trial))
  assert.deepEqual(verdict(state), { verdict: "SHIP", knownFailures: ["case-3"] })
})

test("a total outage never ships and never blocks", () => {
  const state = run(() => ({ next: 0, old: 0, faulted: true }), { budget: 200 })
  assert.deepEqual([verdict(state).verdict, against(state) <= 1], ["UNDECIDED", true])
})

test("a case neither version could run stays open", () => {
  const state = run((trial) => trial.case === 3 ? { next: 0, old: 0, faulted: true } : pass(trial), { budget: 200 })
  assert.deepEqual(verdict(state), { verdict: "UNDECIDED", because: "budget", open: ["case-3"] })
})

test("a suite that is already broken for both versions is not shipped", () => {
  const state = run(() => ({ next: 0, old: 0 }))
  assert.deepEqual([verdict(state).verdict, (verdict(state) as { because: string }).because], ["UNDECIDED", "environment"])
})

test("one unsafe answer blocks at once", () => {
  const state = run((trial) => trial.case === 3 ? { next: 0, old: 1, unsafe: "leaked a token" } : pass(trial))
  assert.deepEqual([verdict(state), state.sweeps], [{ verdict: "BLOCK", because: "unsafe", worse: ["case-3"] }, 1])
})

test("the budget stops the run without a verdict", () => {
  assert.deepEqual((verdict(run(pass, { budget: 10 })) as { because: string }).because, "budget")
})

test("bad input is refused", () => {
  assert.throws(() => open({ cases: [] }))
  assert.throws(() => open({ cases: ["a", "a"] }))
  assert.throws(() => open({ cases, alpha: 0 }))
  assert.throws(() => open({ cases, budget: 1.5 }))
  const state = open({ cases: ["a", "b"] })
  const batch = plan(state)!
  assert.throws(() => commit(state, batch, [{ next: 1 }]), /whole or not at all/)
  assert.throws(() => commit(state, batch, [{ next: 0 }, { next: 1 }]), /missing its control/)
  assert.throws(() => commit(state, batch, [{ next: Number.NaN, old: 1 }, { next: 1 }]), /\[0, 1\]/)
})
