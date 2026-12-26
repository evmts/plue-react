import assert from "node:assert/strict"
import { formatMoney } from "./format-money.mjs"

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test")

test("formatMoney accepts a budget string without a leading zero", () => {
  assert.equal(formatMoney(".50"), "$0.50")
})

test("formatMoney distinguishes zero from absent and invalid ledger entries", () => {
  assert.equal(formatMoney(0), "$0.00")
  assert.equal(formatMoney("0"), "$0.00")
  for (const value of [null, undefined, "", "unknown", Number.POSITIVE_INFINITY]) {
    assert.equal(formatMoney(value), "—")
  }
})
