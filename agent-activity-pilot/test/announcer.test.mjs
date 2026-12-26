import assert from "node:assert/strict"
import { test } from "node:test"
import { basicPolicy, CRITICAL_BATCH_MS, DIGEST_MS, groupedPolicy, simulate, speechMs } from "../src/announcer.mjs"
import { FORMS, isCritical, makeTrace, TRACE_MS, TRACE_NAMES } from "../src/traces.mjs"

const event = (id, t, agent, kind, text = "") => ({ id: String(id), t, agent, kind, text })
const grouped = (events, end = TRACE_MS) => simulate(events, groupedPolicy(), end)

test("traces are the same every time, in order, and inside five minutes", () => {
  for (const trace of TRACE_NAMES) for (const form of FORMS) {
    const events = makeTrace(trace, form)
    assert.deepEqual(events, makeTrace(trace, form))
    assert.ok(events.every(({ t }, index) => t >= 0 && t < TRACE_MS && (index === 0 || t >= events[index - 1].t)))
    assert.equal(new Set(events.map(({ id }) => id)).size, events.length)
  }
  assert.throws(() => makeTrace("none"), /Unknown trace/)
})

test("every failure and request in every trace is told once, by name, within a second", () => {
  for (const trace of TRACE_NAMES) for (const form of FORMS) {
    const events = makeTrace(trace, form)
    const told = grouped(events)
    for (const each of events.filter(isCritical)) {
      const with_ = told.filter(({ ids }) => ids.includes(each.id))
      assert.equal(with_.length, 1, each.id)
      assert.ok(with_[0].at - each.t <= 1000)
      assert.ok(with_[0].text.includes(each.agent) && with_[0].text.includes(each.text))
    }
  }
})

test("the busy trace says at least 60% less than one line per event", () => {
  for (const form of FORMS) {
    const events = makeTrace("busy", form)
    assert.ok(grouped(events).length <= 0.4 * simulate(events, basicPolicy(), TRACE_MS).length)
  }
})

test("an endless run of failures can't hold the first one back, and none is cut to a count", () => {
  const events = Array.from({ length: 50 }, (_, index) => event(index, index * 100, `Task ${index}`, "failed", "broke"))
  const told = grouped(events)
  assert.equal(told[0].at, CRITICAL_BATCH_MS)
  assert.deepEqual(told.flatMap(({ ids }) => ids), events.map(({ id }) => id))
  for (const entry of told) for (const id of entry.ids) assert.ok(entry.text.includes(`Task ${id} failed`))
})

test("a failure that lands while another is being read queues; a later one interrupts", () => {
  const told = grouped([event(1, 0, "A", "failed", "x"), event(2, 1000, "B", "failed", "y"), event(3, 60_000, "C", "failed", "z")])
  assert.deepEqual(told.map(({ level }) => level), ["assertive", "polite", "assertive"])
  assert.ok(speechMs(told[0].text) > 1000)
})

test("the same failure twice is told twice; the same event delivered twice is told once", () => {
  assert.equal(grouped([event(1, 0, "A", "failed", "x"), event(2, 5000, "A", "failed", "x")]).length, 2)
  assert.equal(grouped([event(1, 0, "A", "failed", "x"), event(1, 5000, "A", "failed", "x")]).length, 1)
})

test("progress is never told, and routine news comes once a digest with each task's latest state", () => {
  const told = grouped([
    event(1, 0, "A", "started"), event(2, 100, "A", "progress", "half"), event(3, 200, "B", "started"), event(4, 9000, "A", "done"),
  ])
  assert.deepEqual(told, [{ at: DIGEST_MS, level: "polite", text: "Done: A. Working: B.", ids: ["3", "4"] }])
  assert.deepEqual(grouped([event(1, 0, "A", "progress", "half")]), [])
})

test("a digest never repeats a task as working after it failed", () => {
  const told = grouped([event(1, 0, "A", "started"), event(2, 100, "A", "failed", "x")])
  assert.deepEqual(told.map(({ text }) => text), ["A failed: x."])
})

test("a late timer tells what was due before it takes a new event", () => {
  const policy = groupedPolicy()
  policy.push(event(1, 0, "A", "failed", "x"), 0)
  assert.deepEqual(policy.push(event(2, 900, "B", "progress", "y"), 900).map(({ ids }) => ids), [["1"]])
  assert.equal(policy.dueAt(), undefined)
})
