import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { Verdict } from "../src/evidence.ts"
import type { Situation } from "../src/queue.ts"
import { decide, defaults } from "../src/queue.ts"

/**
 * A situation written by hand. `reads` says which checks each change touches. The key of a check is its number and the
 * changes that touch it, in number order: `0:` is the target's own, `0:1,2` has changes 1 and 2 applied.
 */
const situation = (
  reads: Readonly<Record<number, ReadonlyArray<number>>>,
  verdicts: Readonly<Record<string, Verdict>>,
  more: Partial<Situation> & { readonly needs?: Readonly<Record<number, number>> } = {}
): Situation => {
  const checks = [...new Set(Object.values(reads).flat())].sort((left, right) => left - right)
  return {
    ready: Object.keys(reads).map(Number),
    proposed: [],
    verdict: (key) => verdicts[key] ?? "unknown",
    overtaken: () => 0,
    running: () => false,
    seconds: () => 1,
    view: (changes) =>
      changes.some((change, index) => {
          const needed = more.needs?.[change]
          return needed !== undefined && !changes.slice(0, index).includes(needed)
        })
        ? undefined
        : new Map(checks.map((check) => [
          check,
          `${check}:${
            changes.filter((change) => reads[change]!.includes(check)).sort((left, right) => left - right).join()
          }`
        ])),
    ...more
  }
}
const keys = (decision: ReturnType<typeof decide>, spare = false): ReadonlyArray<string> =>
  decision.wants.filter((want) => want.spare === spare).map((want) => want.key)

describe("the planner", () => {
  it("lands changes that share nothing at once, whatever the others do", () => {
    const decision = decide(defaults, situation({ 1: [0], 2: [1], 3: [2] }, { "1:2": "pass", "2:3": "pass" }))
    assert.deepEqual(decision.land, [2, 3])
    assert.deepEqual(keys(decision), ["0:1"])
  })

  it("lands a change no check reads without executing anything", () => {
    const decision = decide(defaults, situation({ 1: [0], 2: [] }, {}))
    assert.deepEqual(decision.land, [2])
  })

  it("executes a shared check once for a batch, and each change alone only on idle machines", () => {
    const decision = decide(defaults, situation({ 1: [0, 1], 2: [0, 2], 3: [0] }, {}))
    assert.deepEqual([...keys(decision)].sort(), ["0:1,2,3", "1:1", "2:2"])
    assert.deepEqual([...keys(decision, true)].sort(), ["0:1", "0:2", "0:3"])
  })

  it("lands what a shared check proved together", () => {
    assert.deepEqual(decide(defaults, situation({ 1: [0], 2: [0] }, { "0:1,2": "pass" })).land, [1, 2])
    assert.deepEqual(decide(defaults, situation({ 1: [0], 2: [0] }, { "0:1": "pass" })).land, [1])
  })

  it("blames only on a comparison: fails with the change, passes without it", () => {
    const failing = { "0:1": "fail" } as const
    const asks = decide(defaults, situation({ 1: [0] }, failing))
    assert.deepEqual([asks.blame, asks.held, keys(asks)], [[], [], ["0:"]])
    const guilty = decide(defaults, situation({ 1: [0] }, { ...failing, "0:": "pass" }))
    assert.deepEqual(guilty.blame, [{ change: 1, check: 0, failing: "0:1", passing: "0:" }])
    const innocent = decide(defaults, situation({ 1: [0] }, { ...failing, "0:": "fail" }))
    assert.deepEqual([innocent.blame, innocent.held], [[], [{ change: 1, check: 0 }]])
  })

  it("does not blame on an unconfirmed failure: it looks again", () => {
    const decision = decide(defaults, situation({ 1: [0] }, { "0:1": "unconfirmed", "0:": "pass" }))
    assert.deepEqual([decision.blame, keys(decision)], [[], ["0:1"]])
  })

  it("lets a repair of a broken target land, and changes that do not touch the breakage", () => {
    const decision = decide(defaults, situation({ 1: [0], 2: [1] }, { "0:": "fail", "0:1": "pass", "1:2": "pass" }))
    assert.deepEqual(decision.land, [1, 2])
  })

  it("keeps the rest of a failed group moving while it finds out who did it", () => {
    const reads = { 1: [0], 2: [0], 3: [1] }
    const failed = decide(defaults, situation(reads, { "0:1,2": "fail", "1:3": "pass" }))
    assert.deepEqual(failed.land, [3])
    assert.deepEqual([...keys(failed)].sort(), ["0:1", "0:2"])
    const found = decide(defaults, situation(reads, { "0:1,2": "fail", "0:1": "pass", "0:2": "fail", "0:": "pass" }))
    assert.deepEqual([found.land, found.blame.map((blame) => blame.change)], [[1], [2]])
  })

  it("lands the first of two that clash and never blames either before that", () => {
    const decision = decide(
      defaults,
      situation({ 1: [0], 2: [0] }, { "0:1,2": "fail", "0:1": "pass", "0:2": "pass", "0:": "pass" })
    )
    assert.deepEqual([decision.land, decision.blame], [[1], []])
  })

  it("does not blame a change that only works on top of an earlier one", () => {
    const decision = decide(defaults, situation({ 1: [0], 2: [0] }, { "0:2": "fail", "0:": "pass" }))
    assert.deepEqual([decision.blame, keys(decision)], [[], ["0:1,2"]])
  })

  it("waits for the change another one needs in order to apply, and sends it back when that is not coming", () => {
    const needs = { 2: 1 }
    assert.deepEqual(decide(defaults, situation({ 1: [0], 2: [1] }, {}, { needs })).blame, [])
    assert.deepEqual(decide(defaults, situation({ 2: [1] }, {}, { needs })).blame, [
      { change: 2, check: undefined, failing: undefined, passing: undefined }
    ])
  })

  it("lets a small change pass a large one it shares a check with, until the large one has waited enough", () => {
    const reads = { 1: [0, 1], 2: [0] }
    const passes = decide(defaults, situation(reads, { "0:2": "pass" }))
    assert.deepEqual([passes.land, passes.overtook], [[2], [1]])
    const waits = decide(defaults, situation(reads, { "0:2": "pass" }, { overtaken: () => defaults.patience }))
    assert.deepEqual([waits.land, waits.overtook], [[], []])
  })

  it("prepares changes nobody approved with idle machines and never lands them", () => {
    const decision = decide(defaults, situation({ 1: [0], 2: [1] }, { "1:2": "pass" }, { ready: [1], proposed: [2] }))
    assert.deepEqual([decision.land, keys(decision), keys(decision, true)], [[], ["0:1"], []])
    const fresh = decide(defaults, situation({ 1: [0], 2: [1] }, {}, { ready: [1], proposed: [2] }))
    assert.deepEqual(keys(fresh, true), ["1:2"])
  })

  it("keeps an execution under way wanted when the group grows behind it", () => {
    const reads = { 1: [0], 2: [0], 3: [0] }
    const decision = decide(defaults, situation(reads, {}, { running: (key) => key === "0:1,2" }))
    assert.deepEqual([...keys(decision)].sort(), ["0:1,2", "0:1,2,3"])
  })

  it("lands one of two when a check that comes with the first reads what the second changes", () => {
    const both = decide(defaults, {
      ...situation({ 1: [0], 2: [1] }, { "0:1": "pass", "1:2": "pass", "new:1": "pass" }),
      view: (changes) => {
        const view = new Map([[0, changes.includes(1) ? "0:1" : "0:"], [1, changes.includes(2) ? "1:2" : "1:"]])
        return changes.includes(1) ? view.set(2, changes.includes(2) ? "new:1,2" : "new:1") : view
      }
    })
    assert.deepEqual([both.land, keys(both)], [[1], ["new:1,2"]])
  })
})
