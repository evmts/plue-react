import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { backtest, type Row } from "../src/Engine.ts"
import * as Situation from "../src/Situation.ts"
import { everyMs } from "./Random.ts"

const { hours, minutes } = Situation
let ids = 0
const happen = (type: string, at: number, data: Situation.Event["data"] = { key: "k" }): Row => ({
  kind: "event",
  now: at,
  event: { id: `e${ids++}`, type, at, data }
})
const starts = (when: Situation.When, rows: ReadonlyArray<Row>, by: ReadonlyArray<string> = ["key"]) =>
  backtest([Situation.make({ id: "s", flowId: "f", by, when })], rows, { next: everyMs, since: 0, until: hours(100) })
    .map((start) => start.at)

describe("what each shape means", () => {
  test("Count fires once per burst, and again after it has calmed", () => {
    const burst = [0, 1, 2, 3, 4, 5].map((minute) => happen("failed", minutes(minute)))
    const again = [60, 61, 62].map((minute) => happen("failed", minutes(minute)))
    assert.deepEqual(starts(Situation.count("failed", 3, minutes(10)), [...burst, ...again]), [minutes(2), minutes(62)])
  })
  test("Absent fires at the end of the window, and an answer at its last instant is in time", () => {
    const when = Situation.absent("opened", "reviewed", 100)
    assert.deepEqual(starts(when, [happen("opened", 10)]), [110])
    assert.deepEqual(starts(when, [happen("opened", 10), happen("reviewed", 110)]), [])
    assert.deepEqual(starts(when, [happen("opened", 10), happen("reviewed", 111)]), [110])
    assert.deepEqual(starts(when, [happen("reviewed", 9), happen("opened", 10)]), [110])
  })
  test("Quiet restarts the window with each event", () => {
    const rows = [0, 80, 160, 400].map((at) => happen("pushed", at))
    assert.deepEqual(starts(Situation.quiet("pushed", 100), rows), [260, 500])
    assert.deepEqual(starts(Situation.quiet("pushed", 100, "closed"), [...rows, happen("closed", 450)]), [260])
  })
  test("Sequence needs the order, the window and nothing in between", () => {
    const when = Situation.sequence(["released", "spiked"], 100, "rolled-back")
    assert.deepEqual(starts(when, [happen("released", 0), happen("spiked", 100), happen("spiked", 100)]), [100])
    assert.deepEqual(starts(when, [happen("spiked", 0), happen("released", 1)]), [])
    assert.deepEqual(starts(when, [happen("released", 0), happen("spiked", 101)]), [])
    assert.deepEqual(starts(when, [happen("released", 0), happen("rolled-back", 1), happen("spiked", 2)]), [])
  })
  test("All forgets what came before the event that undoes it", () => {
    const when = Situation.all(["passed", "approved"], 1_000, "pushed")
    assert.deepEqual(starts(when, [happen("approved", 0), happen("passed", 5)]), [5])
    assert.deepEqual(starts(when, [happen("approved", 0), happen("pushed", 3), happen("passed", 5)]), [])
  })
  test("Overdue fires for the boundary nothing followed", () => {
    const when = Situation.overdue("done", "100", "UTC", 30)
    const rows = [happen("done", 100), happen("done", 230), happen("done", 331), { kind: "tick" as const, now: 380 }]
    const id = Situation.make({ id: "s", flowId: "f", when })
    const missed = backtest([id], rows, { next: everyMs, since: 50 })
    assert.deepEqual(missed.map((start) => start.at), [330])
  })
  test("subjects do not mix, and an event about nobody takes part in nothing", () => {
    const rows = [
      happen("failed", 1, { repo: 1, branch: "a" }),
      happen("failed", 2, { repo: 1, branch: "b" }),
      happen("failed", 3, { repo: 11, branch: "a" }),
      happen("failed", 4, { repo: 1 }),
      happen("failed", 5, { repo: 1, branch: null }),
      happen("failed", 6, { repo: 1, branch: "a" })
    ]
    assert.deepEqual(starts(Situation.count("failed", 2, 100), rows, ["repo", "branch"]), [6])
    assert.notEqual(
      Situation.subject(["a", "b"], { a: "x", b: "y\",\"z" }),
      Situation.subject(["a", "b"], { a: "x\",\"y", b: "z" })
    )
  })
  test("a time in the future is read as now", () => {
    const early: Row = { kind: "event", now: 10, event: { id: "fast", type: "opened", at: 5_000, data: { key: "k" } } }
    assert.deepEqual(starts(Situation.absent("opened", "reviewed", 100), [early]), [110])
  })
})

describe("declarations that cannot mean what they say are refused", () => {
  const refused: ReadonlyArray<readonly [string, () => unknown]> = [
    ["id", () => Situation.make({ id: "", flowId: "f", when: Situation.quiet("a", 1) })],
    ["flowId", () => Situation.make({ id: "s", flowId: "", when: Situation.quiet("a", 1) })],
    ["lateness", () => Situation.make({ id: "s", flowId: "f", lateness: -1, when: Situation.quiet("a", 1) })],
    ["when.within", () => Situation.make({ id: "s", flowId: "f", when: Situation.quiet("a", 0) })],
    ["when.within", () => Situation.make({ id: "s", flowId: "f", when: Situation.quiet("a", Infinity) })],
    ["when.atLeast", () => Situation.make({ id: "s", flowId: "f", when: Situation.count("a", 1, 1) })],
    ["when.of", () => Situation.make({ id: "s", flowId: "f", when: Situation.count([], 2, 1) })],
    ["when.no", () => Situation.make({ id: "s", flowId: "f", when: Situation.absent("a", [], 1) })],
    ["when.steps", () => Situation.make({ id: "s", flowId: "f", when: Situation.sequence([], 1) })],
    ["when.of", () => Situation.make({ id: "s", flowId: "f", when: Situation.all(["a"], 1) })],
    ["by", () => Situation.make({ id: "s", flowId: "f", by: "x", when: Situation.overdue("a", "1", "UTC", 1) })]
  ]
  for (const [path, declare] of refused) {
    test(path, () => {
      assert.throws(declare, (error) => error instanceof Situation.SituationError && error.path === path)
    })
  }
  test("a declaration is JSON", () => {
    const declared = Situation.make({ id: "s", flowId: "f", by: "pr", when: Situation.quiet("pushed", minutes(20)) })
    assert.deepEqual(JSON.parse(JSON.stringify(declared)), declared)
  })
})
