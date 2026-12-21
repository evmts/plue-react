import assert from "node:assert/strict"
import { test } from "node:test"
import { createInbox } from "./site/inbox-model.mjs"

test("subscriptions follow step identity and retain bounded previews only in this inbox", () => {
  const inbox = createInbox(), step = { name: "A" }
  inbox.subscribe(step, true)
  inbox.record({}, { ...step }, "copy", "api")
  inbox.record({ name: "Flow" }, step, "x".repeat(12000) + "tail", "api")
  assert.equal(inbox.list().length, 1)
  assert.match(inbox.list()[0].output, /^x{12000}… \(truncated\)$/)
  assert.deepEqual(createInbox().list(), [])
})

test("generated subscription, decision, clear and output sequences agree with a reference log", () => {
  const inbox = createInbox(), flow = { name: "A" }
  const steps = Array.from({ length: 5 }, () => ({ name: "duplicate" }))
  const subscribed = new Set(), history = []
  let seed = 29
  function next() { return seed = seed * 16807 % 2147483647 }
  for (let i = 0; i < 3000; i++) {
    const index = next() % steps.length, step = steps[index]
    const op = next() % 200
    if (op === 0) {
      inbox.clear()
      history.length = 0
    } else if (op < 60) {
      if (op < 30) subscribed.add(index)
      else subscribed.delete(index)
      inbox.subscribe(step, op < 30)
    } else {
      const decision = op > 160 ? "Declined" : undefined
      inbox.record(flow, step, String(i), "manual", decision)
      if (decision || subscribed.has(index)) history.push(String(i))
    }
    assert.deepEqual(inbox.list().map(x => x.output), history.slice(-50).reverse())
  }
})
