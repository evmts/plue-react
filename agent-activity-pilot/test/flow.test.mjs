import assert from "node:assert/strict"
import { test } from "node:test"
import { flowReplay } from "../scripts/flow-replay.mjs"
import { makeTrace } from "../src/traces.mjs"

test("the busy trace comes back whole and in order from a Smithers flow, and a second run repeats no step", async () => {
  const { events, again, steps } = await flowReplay("busy")
  assert.deepEqual(events, makeTrace("busy"))
  assert.deepEqual(again, events)
  assert.equal(steps, 30)
})
