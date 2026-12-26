import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import * as Execution from "../src/Execution.ts"

it("reads legacy results, preserves cancelled outcomes and omits diagnostics", () => {
  const row = { label: "//:test", key: "k", durationMs: 12, status: "ran" } as const
  const counts = Execution.countsOf([row])
  expect(counts).toEqual({ hit: 0, ran: 1, failed: 0, skipped: 0 })
  const decode = Schema.decodeUnknownSync(Execution.Receipt)
  expect(decode({ ok: true, counts, results: [{ ...row, error: "private" }] }).results).toEqual([row])
  const failed = { ...row, status: "failed", failedTestKey: "a".repeat(64) } as const
  const failure = { ok: false, counts: Execution.countsOf([failed]), results: [failed] }
  expect(decode(failure)).toEqual(failure)
  expect(Schema.is(Execution.Result)({ ...failed, failedTestKey: "test/raw.test.ts" })).toBe(false)
  const keyed = { ...row, discardedTestKey: "b".repeat(64) }
  expect(decode({ ok: true, counts, results: [keyed] }).results).toEqual([keyed])
  expect(Schema.is(Execution.Result)({ ...row, discardedTestKey: "test/raw.test.ts" })).toBe(false)
  const discardedCase = { backend: "postgres", index: 1, total: 5 }
  const matrix = { ...keyed, discardedCase }
  expect(decode({ ok: true, counts, results: [matrix] }).results).toEqual([matrix])
  for (const patch of [{ index: 0 }, { index: 6 }, { total: 1_000_000 }, { backend: "private" }]) {
    expect(Schema.is(Execution.Result)({ ...keyed, discardedCase: { ...discardedCase, ...patch } })).toBe(false)
  }
  const timed = { ...row, durationMs: 2000, slowestTest: { key: "a".repeat(64), ms: 1900 } }
  expect(decode({ ok: true, counts, results: [timed] }).results).toEqual([timed])
  for (const change of [{ key: "test/raw.test.ts" }, { ms: -1 }, { ms: 999 }, { ms: 1700.5 }, { ms: Infinity }]) {
    expect(Schema.is(Execution.Result)({ ...timed, slowestTest: { ...timed.slowestTest, ...change } })).toBe(false)
  }
  const results = [{ ...row, status: "cancelled" }] as const
  const receipt = { ok: false, counts: Execution.countsOf(results), results, version: 1 }
  expect(decode(receipt)).toEqual(receipt)
  expect(receipt.counts.cancelled).toBe(1)
  expect(Schema.is(Execution.Receipt)({ ...receipt, results: [{ ...row, status: "unknown" }] })).toBe(false)
})

it("validates embedded CI plans before using them in place of a fresh plan", () => {
  const label = "//:run"
  const target = { label, target: "Exec", cacheable: true, dependencies: [] }
  const plan = { verb: "ci", pattern: "//...", roots: [label], targets: [target] }
  const read = (input: unknown) => Execution.validatedRunPlan(input, [label])
  expect(read({ plan })).toEqual({
    ...plan,
    targets: [{ label, rule: "Exec", key: "", cacheable: true, dependencies: [] }]
  })
  expect(read({ plan: { ...plan, targets: [{ ...target, keyPreview: "ab" }] } })?.targets[0]?.key).toBe("ab")
  expect(read(null)).toBeUndefined()
  expect(read({})).toBeUndefined()
  expect(read({ plan: { ...plan, verb: "lint" } })).toBeUndefined()
  expect(read({ plan: { ...plan, roots: [] } })).toBeUndefined()
  expect(read({ plan: { ...plan, targets: [] } })).toBeUndefined()
  expect(read({ plan: { ...plan, targets: [target, target] } })).toBeUndefined()
})
