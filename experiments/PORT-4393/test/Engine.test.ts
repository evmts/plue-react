import assert from "node:assert/strict"
import { describe, test } from "node:test"
import { backtest, Engine, reach, type Row } from "../src/Engine.ts"
import * as Situation from "../src/Situation.ts"
import { everyMs, history, random, situations } from "./Random.ts"
import { lines, reference } from "./Reference.ts"

const cases = Number(process.env["CASES"] ?? 4_000)
const base = Number(process.env["SEED"] ?? 1)
const until = 200
const ids = (starts: ReadonlyArray<Situation.Start>) => starts.map((start) => start.id).sort()

const collect = (declared: ReadonlyArray<Situation.Situation>) => {
  const starts: Array<Situation.Start> = []
  const engine = new Engine(declared, { next: everyMs, since: () => 0, onStart: (start) => starts.push(start) })
  return { engine, starts }
}

describe("against the written definitions", () => {
  test("events in order: the same starts, for every shape", () => {
    let compared = 0
    for (let seed = base; seed < base + cases; seed++) {
      const r = random(seed)
      const declared = situations(r, 0)
      // On arrival, ties must arrive in id order to have one meaning.
      const rows = history(r, 4 + r.below(26), 50, 1).sort((a, b) =>
        a.now - b.now || (a.event.id < b.event.id ? -1 : 1)
      )
      const events = rows.map((row) => row.event)
      const expected = lines(reference(declared, events, { since: 0, until, next: everyMs }))
      const actual = lines(backtest(declared, rows, { next: everyMs, since: 0, until }))
      assert.deepEqual(actual, expected, `seed ${seed} ${JSON.stringify({ declared, events })}`)
      compared += expected.length
    }
    assert.ok(compared > cases, `only ${compared} starts compared`)
  })

  test("events late and out of order, inside the allowance: still the same starts", () => {
    for (let seed = base; seed < base + cases; seed++) {
      const r = random(seed ^ 0x5a5a)
      const delay = 1 + r.below(20)
      const declared = situations(r, delay)
      const rows = history(r, 4 + r.below(26), 50, delay)
      const expected = lines(reference(declared, rows.map((row) => row.event), { since: 0, until, next: everyMs }))
      const actual = lines(backtest(declared, rows, { next: everyMs, since: 0, until }))
      assert.deepEqual(actual, expected, `seed ${seed}`)
    }
  })
})

/** Rows with any delay at all, and the host down now and then. */
const rough = (seed: number) => {
  const r = random(seed ^ 0x77)
  const rows: Array<Row> = history(r, 10 + r.below(40), 90, 1 + r.below(40))
  for (let outage = r.below(3); outage > 0; outage--) {
    const at = r.below(rows.length)
    const now = rows[at]!.now
    rows.splice(at, 0, { kind: "resume", now, until: now + r.below(25) })
  }
  return { r, rows, declared: situations(r, r.pick([0, 0, 5, 12])) }
}

describe("the log decides everything", () => {
  test("waking up often, late or never changes no start", () => {
    for (let seed = base; seed < base + cases; seed++) {
      const { declared, r, rows } = rough(seed)
      const { engine, starts } = collect(declared)
      for (const row of rows) {
        // A host that is down wakes for nothing.
        if (row.kind !== "resume") {
          if (r.below(2) === 0) engine.advance(row.now - r.below(4))
          const due = engine.nextDue()
          if (due !== undefined && due < row.now && r.below(2) === 0) engine.advance(due)
        }
        engine.apply(row)
      }
      engine.advance(until)
      assert.deepEqual(ids(starts), ids(backtest(declared, rows, { next: everyMs, since: 0, until })), `seed ${seed}`)
    }
  })

  test("a restart at any row, from the tail of the log, changes no later start", () => {
    let kept = 0
    let skipped = 0
    for (let seed = base; seed < base + cases; seed++) {
      const { declared, r, rows } = rough(seed)
      const cut = 1 + r.below(rows.length)
      const whole = collect(declared)
      for (const row of rows.slice(0, cut)) whole.engine.apply(row)
      const clock = whole.engine.clock()
      const horizon = clock - reach(declared, everyMs)
      const tail = rows.slice(0, cut).filter((row) => row.now >= horizon)
      skipped += cut - tail.length
      kept += tail.length
      const restarted: Array<Situation.Start> = []
      let live = false
      const engine = new Engine(declared, {
        next: everyMs,
        since: (situation) => Math.max(0, clock - reach([situation], everyMs)),
        onStart: (start) => live && restarted.push(start)
      })
      for (const row of tail) engine.apply(row)
      assert.equal(engine.clock(), clock, `clock, seed ${seed}`)
      live = true
      whole.starts.length = 0
      for (const row of rows.slice(cut)) {
        engine.apply(row)
        whole.engine.apply(row)
      }
      engine.advance(until)
      whole.engine.advance(until)
      assert.deepEqual(ids(restarted), ids(whole.starts), `seed ${seed} cut ${cut}`)
    }
    assert.ok(skipped > cases && kept > cases, `skipped ${skipped}, kept ${kept}`)
  })

  test("an answer is remembered to the last instant a late question can still ask for it", () => {
    const when = Situation.absent("asked", "answered", 100)
    const declared = [Situation.make({ id: "s", flowId: "f", lateness: 10, when })]
    // When the host first woke decides when memory is swept.
    for (let woke = 0; woke < 300; woke++) {
      const { engine, starts } = collect(declared)
      engine.advance(woke)
      engine.ingest({ id: "2", type: "answered", at: 300, data: {} }, 305)
      engine.advance(310)
      engine.ingest({ id: "1", type: "asked", at: 300, data: {} }, 510)
      engine.advance(511)
      assert.equal(starts.length, 0, `woke at ${woke}`)
      // Control: a question after the answer has none.
      engine.ingest({ id: "3", type: "asked", at: 400, data: {} }, 511)
      assert.equal(starts.length, 1, `woke at ${woke}`)
    }
  })

  test("nextDue names every instant that matters", () => {
    for (let seed = base; seed < base + cases / 4; seed++) {
      const { declared, rows } = rough(seed)
      const { engine, starts } = collect(declared)
      let now = 0
      for (const row of [...rows, { kind: "tick", now: until } as const]) {
        for (let due = engine.nextDue(); due !== undefined && due < row.now; due = engine.nextDue()) {
          assert.ok(due >= now, `due went back, seed ${seed}`)
          const before = starts.length
          engine.advance(due - 1)
          assert.equal(starts.length, before, `a start came before it was due, seed ${seed}`)
          engine.advance(due)
          now = due
        }
        engine.apply(row)
      }
    }
  })
})
