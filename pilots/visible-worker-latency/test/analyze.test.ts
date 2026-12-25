import assert from "node:assert/strict"
import { test } from "node:test"
import { analyze, inp, quantile } from "../src/analyze.ts"
import { type Case, cases, schedule } from "../src/protocol.ts"
import type { Interaction, Run } from "../src/record.ts"

const count = 200

/** A synthetic visit in which the frame lands 10 ms after the worker finishes. */
const visit = (one: Case, repeat: number, index: number): Run => ({
  case: one.name,
  repeat,
  browser: "synthetic",
  startedAt: index * 1000,
  endedAt: index * 1000 + 999,
  interactionCount: count,
  durations: one.blockAfterPost > 0 ? Array.from({ length: count }, () => 200) : [],
  undecodedFrames: 0,
  clockSkew: 0,
  load: { before: 1, after: 1 },
  interactions: Array.from({ length: count }, (_, at): Interaction => {
    const start = at * 1000
    const shown = start + one.workerDelay + 10
    return {
      id: at + 1,
      start,
      handledAt: start,
      capturedAt: shown,
      receivedAt: shown - 5,
      probe: { drawnAt: shown - 9, firstFrame: shown - 16, firstCallback: shown - 8, secondFrame: shown, secondCallback: shown + 1 },
      ackAt: shown + one.blockAfterPost,
      eventDuration: null
    }
  })
})

const runs = (): Array<Run> =>
  schedule().map((slot, index) => visit(cases.find(({ name }) => name === slot.case)!, slot.repeat, index))

const change = (all: ReadonlyArray<Run>, name: string, edit: (run: Run) => Run): Array<Run> =>
  all.map((run) => run.case === name ? edit(run) : run)

const editFirst = (run: Run, share: number, edit: (one: Interaction) => Interaction): Run => ({
  ...run,
  interactions: run.interactions.map((one, at) => at < share * run.interactions.length ? edit(one) : one)
})

test("the schedule covers every case once per repeat and varies the first case", () => {
  const slots = schedule()
  assert.equal(new Set(slots.map((slot) => `${slot.case}/${slot.repeat}`)).size, cases.length * 3)
  assert.equal(new Set([0, 1, 2].map((repeat) => slots.find((slot) => slot.repeat === repeat)!.case)).size, 3)
})

test("INP skips one interaction for every fifty", () => {
  const durations = [500, 400, 300, 200, 100, 80]
  assert.deepEqual(inp(durations, 49), { low: 500, high: 500 })
  assert.deepEqual(inp(durations, 50), { low: 400, high: 400 })
  assert.deepEqual(inp(durations, 200), { low: 100, high: 100 })
})

test("INP stays a range when the browser reported nothing at that rank", () => {
  assert.deepEqual(inp([], 200), { low: 0, high: 16 })
  assert.deepEqual(inp([24], 200), { low: 0, high: 16 })
})

test("quantile uses the nearest rank", () => {
  assert.equal(quantile([4, 1, 3, 2], 0.5), 2)
  assert.equal(quantile([4, 1, 3, 2], 0.95), 4)
  assert.throws(() => quantile([], 0.5), /no values/)
})

test("go: the probe agrees and INP misses the worker's delay", () => {
  const report = analyze(runs())
  assert.equal(report.outcome, "go")
  assert.equal(report.probeShare, 1)
  assert.deepEqual(report.inpReflectedOf200[0], { low: -16, high: 16 })
})

test("kill: INP reflects 80% of the delay", () => {
  const durations = Array.from({ length: count }, () => 176)
  const report = analyze(change(runs(), "worker-200", (run) => ({ ...run, durations })))
  assert.equal(report.outcome, "kill")
  assert.deepEqual(report.unstable, [])
})

test("a partly reflected delay is neither go nor kill", () => {
  const durations = Array.from({ length: count }, () => 120)
  assert.equal(analyze(change(runs(), "worker-200", (run) => ({ ...run, durations }))).outcome, "inconclusive")
})

test("the probe has to agree with both readings of the captured frame", () => {
  for (const truth of ["capturedAt", "receivedAt"] as const) {
    const late = change(runs(), "worker-50", (run) =>
      editFirst(run, 0.3, (one) => ({ ...one, [truth]: one.probe.secondFrame + 17 })))
    const report = analyze(late)
    assert.equal(report.outcome, "inconclusive")
    assert.ok(Math.abs(report.probeShare - 0.94) < 1e-9)
  }
})

test("missing captures count against the probe and, past one percent, against the ground truth", () => {
  const missing = (share: number) =>
    analyze(change(runs(), "worker-0", (run) =>
      editFirst(run, share, (one) => ({ ...one, capturedAt: null, receivedAt: null }))))
  const few = missing(0.01)
  assert.equal(few.outcome, "go")
  assert.ok(few.probeShare < 1)
  const many = missing(0.02)
  assert.equal(many.outcome, "kill")
  assert.deepEqual(many.unstable, ["worker-0: frames missing"])
})

test("ground truth that drifts between repeats, or misses the injected delay, is unstable", () => {
  const later = (ms: number) => (run: Run): Run =>
    editFirst(run, 1, (one) => ({ ...one, capturedAt: one.capturedAt! + ms, receivedAt: one.receivedAt! + ms }))
  const drift = analyze(change(runs(), "main-blocked", (run) => later(run.repeat * 10)(run)))
  assert.equal(drift.outcome, "kill")
  assert.ok(drift.unstable.includes("main-blocked: receivedAt medians differ between repeats"))
  const wrong = analyze(change(runs(), "worker-100", later(30)))
  assert.ok(wrong.unstable.includes("worker-100: capturedAt shows 130.0 ms of a 100 ms delay"))
})

test("secondary cases never change the decision", () => {
  const report = analyze(change(runs(), "input-blocked", (run) =>
    editFirst(run, 0.5, (one) => ({ ...one, capturedAt: null, receivedAt: null }))))
  assert.equal(report.outcome, "go")
})

test("incomplete or overlapping visits are refused", () => {
  assert.throws(() => analyze(runs().slice(1)), /needs repeats 0 to 2/)
  const overlapping = runs()
  overlapping[1] = { ...overlapping[1]!, startedAt: 500 }
  assert.throws(() => analyze(overlapping), /overlapped/)
})
