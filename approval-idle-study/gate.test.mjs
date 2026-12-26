import assert from "node:assert/strict"
import { test } from "node:test"
import { breakEvenWait, evaluate, measure } from "./gate.mjs"

const run = (i, over = {}) => ({
  runId: `r${i}`, provenance: "observed", acquiredAt: 0, parkedAt: 500, approvedAt: 1000, releasedAt: 1000,
  checkpointMs: 0, restoreMs: 0, filesLost: 0, sideEffects: 1, ...over
})
/** 30 runs, each occupied for 1000 ms and idle for `idle` ms of it. */
const study = (idle, over = {}) => Array.from({ length: 30 }, (_, i) => run(i, { parkedAt: 1000 - idle, ...over }))

test("applies the bands at their exact boundaries", () => {
  assert.equal(evaluate(study(300)).verdict, "go")
  assert.equal(evaluate(study(299)).verdict, "report-only")
  assert.equal(evaluate(study(150)).verdict, "report-only")
  assert.equal(evaluate(study(149)).verdict, "kill")
})

test("charges checkpoint and restore, and never credits a negative saving", () => {
  assert.equal(evaluate(study(400, { checkpointMs: 60, restoreMs: 60 })).verdict, "report-only")
  assert.equal(measure(run(0, { checkpointMs: 400, restoreMs: 400 })).reclaimableMs, 0)
})

test("scripted waits, or one scripted run among observed ones, never certify", () => {
  assert.equal(evaluate(study(900, { provenance: "scripted" })).verdict, "not-certified")
  assert.equal(evaluate(study(10, { provenance: "scripted" })).verdict, "not-certified")
  const mixed = study(900)
  mixed[0].provenance = "scripted"
  assert.equal(evaluate(mixed).verdict, "not-certified")
})

test("fewer than 30 runs never certify", () => {
  assert.equal(evaluate(study(900).slice(1)).verdict, "not-certified")
  assert.equal(evaluate([]).verdict, "not-certified")
})

test("a lost file or duplicate side effect kills, even with scripted waits", () => {
  for (const fault of [{ filesLost: 1 }, { sideEffects: 2 }]) {
    const runs = study(900, { provenance: "scripted" })
    Object.assign(runs[7], fault)
    assert.equal(evaluate(runs).verdict, "kill")
  }
})

test("refuses malformed evidence", () => {
  assert.throws(() => evaluate([run(1), run(1)]), /own runId/)
  assert.throws(() => measure(run(1, { approvedAt: 100 })), /approvedAt precedes parkedAt/)
  assert.throws(() => measure(run(1, { restoreMs: undefined })), /restoreMs/)
  assert.throws(() => measure(run(1, { restoreMs: -1 })), /restoreMs/)
  assert.throws(() => measure(run(1, { provenance: "guess" })), /provenance/)
})

test("break-even wait lands exactly on the requested fraction", () => {
  const wait = breakEvenWait(0.3, 600_000, 52_000)
  assert.ok(Math.abs((wait - 52_000) / (600_000 + wait) - 0.3) < 1e-12)
})
