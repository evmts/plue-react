/** The incremental engine against `oracle.ts`, which works every answer out from scratch. */
import assert from "node:assert/strict"
import { test } from "node:test"
import { random, type Run, runs, step } from "../bench/rows.ts"
import plugin from "../demo/fleet.plugin.json" with { type: "json" }
import { type Controls, Engine } from "../src/engine.ts"
import { instantOf } from "../src/format.ts"
import { Ordered } from "../src/ordered.ts"
import type { Program, Row, RowSchema } from "../src/program.ts"
import { expected } from "./oracle.ts"

const fleet = plugin.contributes.views[0]!.render.blocks[0] as unknown as Program
/** Conditions, a sum, a group to open with, and a sort whose ties are many. */
const busy: Program = {
  ...fleet,
  where: [
    { field: "state", not: ["retried"] },
    { field: "agent", not: ["porter"] }
  ],
  counts: [
    ...fleet.counts!,
    { label: "tokens", sum: "contextTokens" },
    {
      label: "failed tokens",
      where: [{ field: "state", in: ["failed"] }],
      sum: "contextTokens"
    }
  ],
  groups: [...fleet.groups!, { field: "accountLabel", label: "Account" }, { field: "generation", label: "Try" }],
  grouped: "accountLabel",
  sort: [{ by: "generation" }]
}
const text = { type: ["string", "null"] }
const number = { type: ["number", "null"] }
const schema: RowSchema = {
  properties: Object.fromEntries(
    Object.keys(runs(1)[0]!).map((name) => [
      name,
      ["number", "generation", "contextTokens", "costUsd", "transcriptBytes"].includes(name) ? number : text
    ])
  )
}

/** Compares every answer: lines whole and in windows, where each line is, counts and tallies. */
const agree = (engine: Engine, rows: ReadonlyArray<Row>, closed: ReadonlySet<string>, note: string): void => {
  const want = expected(engine.program, rows, engine.controls, closed)
  assert.equal(engine.length, want.lines.length, `length ${note}`)
  assert.deepEqual(engine.read(0, engine.length), want.lines, `lines ${note}`)
  const middle = Math.floor(want.lines.length / 2)
  assert.deepEqual(engine.read(middle, middle + 7), want.lines.slice(middle, middle + 7), `window ${note}`)
  for (const [index, line] of want.lines.entries())
    assert.equal(engine.lineOf(line.kind, line.key), index, `place ${note}`)
  assert.equal(engine.total, want.total, `total ${note}`)
  assert.equal(engine.visible, want.visible, `visible ${note}`)
  assert.deepEqual(engine.counts(), want.counts, `counts ${note}`)
  for (const [field, tally] of Object.entries(want.tallies)) {
    assert.deepEqual(new Map([...engine.tally(field)].sort()), new Map([...tally].sort()), `tally ${field} ${note}`)
  }
}

/** One random thing a person does. */
const act = (next: () => number, engine: Engine, closed: Set<string>): void => {
  const pick = <A>(values: ReadonlyArray<A>): A => values[Math.floor(next() * values.length)]!
  const change = (controls: Partial<Controls>): void => {
    if ("group" in controls && controls.group !== engine.controls.group) closed.clear()
    engine.control(controls)
  }
  const kind = next()
  if (kind < 0.35) {
    const { search } = engine.controls
    change({ search: next() < 0.6 ? search + pick(["s", "e", "r", " ", "x", "1", "log"]) : search.slice(0, -1) })
  } else if (kind < 0.55) {
    const field = pick(engine.program.filters!).field
    const { [field]: _dropped, ...rest } = engine.controls.filters
    change({ filters: next() < 0.4 ? rest : { ...rest, [field]: pick([...engine.tally(field).keys(), "gone"]) } })
  } else if (kind < 0.7) change({ group: pick([undefined, ...engine.program.groups!.map(({ field }) => field)]) })
  else if (kind < 0.85) {
    const by = pick(["number", "agent", "title", "lastEventAt", "contextTokens", "costUsd", "accountLabel"])
    change({ sort: next() < 0.3 ? undefined : { by, dir: pick(["asc", "desc"]) } })
  } else {
    const headings = engine.read(0, engine.length).filter((line) => line.kind === "group")
    if (headings.length === 0) return
    const { key } = pick(headings)
    engine.toggle(key)
    if (!closed.delete(key)) closed.add(key)
  }
}

for (const [name, program] of Object.entries({ fleet, busy })) {
  test(`${name}: 40 seeded sessions of changes and controls answer as a recomputation does`, () => {
    for (let seed = 1; seed <= 40; seed++) {
      const next = random(seed)
      let rows: ReadonlyArray<Run> = runs(Math.floor(next() * 120), seed)
      const engine = new Engine(program, schema)
      const closed = new Set<string>()
      engine.set(rows)
      agree(engine, rows, closed, `seed ${seed} at first`)
      for (let turn = 0; turn < 30; turn++) {
        const kind = next()
        if (kind < 0.35) act(next, engine, closed)
        else {
          if (kind < 0.9) rows = step(rows, 1 + Math.floor(next() * 6), next)
          // A query may answer in another order, repeat a row, or empty and fill again.
          else if (kind < 0.94) rows = rows.toSorted((a, b) => (a.agent < b.agent ? -1 : 1))
          else if (kind < 0.97 && rows.length > 0) rows = [...rows, { ...rows[0]!, agent: "twice" }]
          else rows = rows.length === 0 ? runs(40, seed) : []
          engine.set(rows)
        }
        agree(engine, rows, closed, `seed ${seed} turn ${turn}`)
      }
    }
  })
}

test("5,000 runs stay in order through 60 snapshots, large and small", () => {
  const next = random(9)
  let rows = runs(5000)
  const engine = new Engine(fleet, schema)
  engine.set(rows)
  for (let turn = 0; turn < 60; turn++) {
    rows = step(rows, turn % 20 === 19 ? 1500 : 25, next)
    const touched = engine.set(rows)
    if (turn % 20 !== 19) assert.ok(touched < 80, `touched ${touched} rows for 25 changes`)
    if (turn % 6 === 5) agree(engine, rows, new Set(), `turn ${turn}`)
  }
})

test("the sorted list holds its order while one place in it fills and empties", () => {
  const next = random(5)
  const compare = (left: number, right: number): number => left - right
  const ordered = new Ordered()
  let want = Array.from({ length: 3000 }, (_, index) => index * 10_000)
  ordered.fill(Int32Array.from(want))
  const same = (): void => {
    assert.equal(ordered.size, want.length)
    assert.deepEqual(
      want.map((_, index) => ordered.at(index)),
      want
    )
    for (let index = 0; index < want.length; index += 37) assert.equal(ordered.indexOf(want[index]!, compare), index)
  }
  // Thousands of rows arrive between two others, more than one chunk holds.
  const arrived = [...new Set(Array.from({ length: 4000 }, () => 5_000_001 + Math.floor(next() * 9998)))]
  for (const slot of arrived) ordered.insert(slot, compare)
  want = [...want, ...arrived].sort(compare)
  same()
  for (const slot of arrived.slice(0, 3000)) ordered.remove(slot, compare)
  const gone = new Set(arrived.slice(0, 3000))
  want = want.filter((slot) => !gone.has(slot))
  same()
  assert.throws(() => ordered.remove(5_000_000 + 9999, compare), /not listed/)
})

test("a snapshot that is the same object costs nothing, and equal rows in new objects change nothing", () => {
  const rows = runs(300)
  const engine = new Engine(fleet, schema)
  engine.set(rows)
  assert.equal(engine.set(rows), 0)
  engine.set(rows.map((row) => ({ ...row })))
  agree(engine, rows, new Set(), "copied")
})

test("instants read as Date.parse reads them, valid or not", () => {
  const next = random(3)
  for (let index = 0; index < 20_000; index++) {
    const iso = new Date(Math.floor((next() * 2 - 0.5) * 4e12)).toISOString()
    // One character off, half of the time.
    const at = Math.floor(next() * iso.length)
    const value =
      next() < 0.5 ? iso : iso.slice(0, at) + "0123456789-:TZ. "[Math.floor(next() * 16)] + iso.slice(at + 1)
    const ms = Date.parse(value)
    assert.equal(instantOf(value), Number.isNaN(ms) ? undefined : ms, value)
  }
  for (const value of [null, undefined, 5, "", "yesterday", "2026-02-30T00:00:00.000Z"]) {
    const ms = typeof value === "string" ? Date.parse(value) : NaN
    assert.equal(instantOf(value), Number.isNaN(ms) ? undefined : ms)
  }
})
