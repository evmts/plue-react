import assert from "node:assert/strict"
import test from "node:test"
import { cohorts, describe } from "./cohorts.mjs"

test("a founder sees confirmed repeats only for complete windows, separated from payment and speed", () => {
  const entries = `2026-01-01 P0001 start
2026-01-01 P0001 comparable
2026-01-07 P0001 repeat_faster
2026-01-08 P0001 repeat
2026-01-08 P0001 repeat
2026-01-15 P0001 repeat_faster
2026-01-29 P0001 repeat_faster
2026-01-01 P0002 start
2026-01-01 P0002 blocked
2026-01-02 P0002 offer
2026-01-04 P0002 paid
2026-01-24 P0003 start
2026-01-24 P0003 comparable`
  const result = cohorts(entries.split("\n").reverse().join("\n"), "2026-02-05")
  assert.deepEqual(result, {
    pilots: 3,
    blocked: 1,
    offered: 1,
    paid: 1,
    activated: 2,
    weeks: {
      1: { mature: 1, repeated: 1, faster: 0 },
      4: { mature: 1, repeated: 1, faster: 1 }
    }
  })
  assert.doesNotMatch(describe(result), /P000/)
  assert.match(describe(cohorts("", "2026-01-01")), /No complete observation/)
})

test("reject mistaken or identifying input, impossible repeats and future dates", () => {
  for (const row of ["P0001 repeat", "alice@example.com start", "P0002 start hello", "P0002 click", "P0001 repeat_faster"]) {
    assert.throws(() => cohorts("2026-01-01 P0001 start\n2026-01-02 " + row, "2026-01-02"))
  }
  for (const d of ["2026-05-01", "2026-02-30"]) assert.throws(() => cohorts(d + " P1234 start", "2026-04-30"))
})

test("all activation day offsets in a six-week follow-up respect boundaries within a second", () => {
  const start = performance.now()
  for (let a = 0; a < 42; a++)
    for (let b = a; b <= 42; b++) {
      const iso = (i) => new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10)
      const { weeks } = cohorts(
        iso(0) + " P0001 start\n" + iso(0) + " P0001 comparable\n" + iso(a) + " P0001 repeat",
        iso(b)
      )
      for (const week of [1, 4]) {
        assert.equal(weeks[week].mature, Number(b >= 7 * (week + 1)))
        assert.equal(weeks[week].repeated, Number(b >= 7 * (week + 1) && a >= 7 * week && a < 7 * (week + 1)))
      }
    }
  assert.ok(performance.now() - start < 1000)
})
