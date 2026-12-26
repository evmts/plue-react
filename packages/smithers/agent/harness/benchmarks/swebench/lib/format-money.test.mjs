import assert from "node:assert/strict"
import { test } from "node:test"
import { formatMoney } from "./format-money.mjs"

test("formatMoney accepts a budget string without a leading zero", () => {
  assert.equal(formatMoney(".50"), "$0.50")
})
