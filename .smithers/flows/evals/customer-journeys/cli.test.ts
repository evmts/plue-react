import assert from "node:assert/strict"
import { test } from "node:test"
import { journeys } from "./cases.ts"
import { execute, operations } from "./cli.ts"

for (const { operation } of journeys) {
  if (!operation) continue
  test("read-only CLI fixture / " + operation, () => {
    const expected = operations[operation]
    const receipt = execute(operation, ["smithers-ci", ...expected.args].join(" "))
    assert.equal(receipt.exit, expected.exit)
    if (operation === "reports") assert.deepEqual(JSON.parse(receipt.stdout), [])
    if (operation === "json") assert.doesNotMatch(receipt.stdout, /"runner":/)
  })
}
