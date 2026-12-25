/**
 * What each design costs: asking about a month before turning a situation on,
 * a busy subject, a durable delivery, waiting, and restarting.
 *
 *   node bench/speed.ts [section ...]     month busy delivery waiting restart
 */
import { mkdtempSync, statSync } from "node:fs"
import { loadavg, tmpdir } from "node:os"
import { join } from "node:path"
import { Requery } from "../baseline/Requery.ts"
import { next } from "../baseline/Smithers.ts"
import * as Today from "../baseline/Today.ts"
import { backtest, Engine, type Row } from "../src/Engine.ts"
import { Host } from "../src/Host.ts"
import type { NextBoundary } from "../src/Matcher.ts"
import * as Situation from "../src/Situation.ts"
import { day, factory, generate, start, usual } from "./Factory.ts"

const { hours, minutes } = Situation
const folder = mkdtempSync(join(tmpdir(), "situations-speed-"))
const wanted = process.argv.slice(2)
const section = async (name: string, run: () => void | Promise<void>): Promise<void> => {
  if (wanted.length > 0 && !wanted.includes(name)) return
  console.log(`\n${name} (load ${loadavg()[0]!.toFixed(1)})`)
  await run()
}
const timed = <A>(run: () => A): readonly [number, A] => {
  const began = performance.now()
  const value = run()
  return [performance.now() - began, value]
}
const sorted = (samples: ReadonlyArray<number>) => [...samples].sort((a, b) => a - b)
const at = (samples: ReadonlyArray<number>, share: number) =>
  sorted(samples)[Math.min(samples.length - 1, Math.floor(share * samples.length))]!
const spread = (samples: ReadonlyArray<number>, digits = 0) =>
  `${at(samples, 0.5).toFixed(digits)} (${at(samples, 0).toFixed(digits)} to ${at(samples, 1).toFixed(digits)})`
/** One calendar shared by both designs, so a cron search is not what is compared. */
const calendar: NextBoundary = (() => {
  const known = new Map<string, number>()
  return (cron, timezone, after) => {
    const name = `${cron} ${timezone} ${after}`
    const found = known.get(name) ?? next(cron, timezone, after)
    known.set(name, found)
    return found
  }
})()

type Rows = ReadonlyArray<Row & { kind: "event" }>
const month = (repos: number): Rows => {
  const { happened } = generate({ ...usual, repos })
  happened.sort((a, b) => Situation.before(a, b) ? -1 : 1)
  return happened.map((event): Row & { kind: "event" } => ({ kind: "event", now: event.at, event }))
}
const ask = (rows: Rows, situations: ReadonlyArray<Situation.Situation>, until: number): number => {
  const asked = new Requery(":memory:", situations, { next: calendar, since: start })
  // One transaction: a question about the past need not be durable.
  asked.db.exec("PRAGMA synchronous = OFF")
  const events = rows.map((row) => row.event)
  const step = 500
  for (let index = 0; index < events.length; index += step) {
    asked.ingest(events.slice(index, index + step), events[Math.min(index + step, events.length) - 1]!.at)
  }
  asked.tick(until)
  return asked.starts().length
}

await section("month", () => {
  const until = start + 31 * day
  const rows = month(40)
  const situations = factory(0, 4)
  const mine: Array<number> = []
  const sql: Array<number> = []
  let counts = [0, 0]
  for (let round = 0; round < 5; round++) {
    const a = timed(() => backtest(situations, rows, { next: calendar, since: start, until }).length)
    // The re-query walks the clock one event at a time, as it must to see absences.
    const b = timed(() => {
      const asked = new Requery(":memory:", situations, { next: calendar, since: start })
      asked.db.exec("PRAGMA synchronous = OFF")
      for (const row of rows) asked.ingest([row.event], row.now)
      asked.tick(until)
      return asked.starts().length
    })
    mine.push(a[0])
    sql.push(b[0])
    counts = [a[1], b[1]]
  }
  console.log(`  30 days of 40 repositories, ${rows.length} events, 10 situations; milliseconds, median (range) of 5`)
  console.log(`  SQL re-query   ${spread(sql)}   ${counts[1]} starts`)
  const faster = (at(sql, 0.5) / at(mine, 0.5)).toFixed(0)
  console.log(`  situations     ${spread(mine)}   ${counts[0]} starts   ${faster} times faster`)
  if (counts[0] !== counts[1]) throw new Error("the two designs disagree")
  const windows = [5, 10, 15, 20, 30, 45, 60, 90, 120, 240]
  const [sweep, found] = timed(() =>
    windows.flatMap((window) => [2, 3, 4, 5].map((least) => {
      const when = Situation.count("ci.failed", least, minutes(window))
      const one = Situation.make({ id: "ci-broken", flowId: "f", by: ["repo", "branch"], when })
      return backtest([one], rows, { next: calendar, since: start, until }).length
    }))
  )
  const range = `${Math.min(...found)} to ${Math.max(...found)} starts`
  console.log(`  40 variants of one situation over that month: ${sweep.toFixed(0)} ms, ${range}`)
})

await section("busy", () => {
  console.log("  one branch fails again and again inside one window; microseconds an event")
  for (const size of [1_000, 10_000, 100_000]) {
    const when = Situation.count("ci.failed", 3, hours(1))
    const one = [Situation.make({ id: "ci-broken", flowId: "f", by: "branch", when })]
    const rows = Array.from({ length: size }, (_, index): Row & { kind: "event" } => {
      const now = start + Math.floor(index * hours(1) / size)
      const id = String(index).padStart(6, "0")
      return { kind: "event", now, event: { id, type: "ci.failed", at: now, data: { branch: "main" } } }
    })
    const mine: Array<number> = []
    const sql: Array<number> = []
    for (let round = 0; round < 3; round++) {
      const asked = timed(() => ask(rows, one, start + day))
      const found = timed(() => backtest(one, rows, { next: calendar, since: start, until: start + day }).length)
      if (asked[1] !== found[1]) throw new Error("the two designs disagree")
      sql.push(asked[0] * 1_000 / size)
      mine.push(found[0] * 1_000 / size)
    }
    const each = `SQL re-query ${spread(sql, 1)}   situations ${spread(mine, 2)}`
    console.log(`  ${String(size).padStart(7)} in the window   ${each}`)
  }
})

await section("delivery", () => {
  console.log("  one event, one flushed transaction on disk; milliseconds")
  const rows = month(4).slice(0, 4_000)
  const situations = factory(0, 4)
  let now = start
  const host = Host.open({ path: join(folder, "mine.db"), next: calendar, now: () => now, settle: 0 })
  for (const situation of situations) host.register(situation)
  const asked = new Requery(join(folder, "sql.db"), situations, { next: calendar, since: start })
  const mine: Array<number> = []
  const sql: Array<number> = []
  for (const [index, row] of rows.entries()) {
    now = row.now
    const both = [
      () => mine.push(timed(() => host.ingest([row.event]))[0]),
      () => sql.push(timed(() => asked.ingest([row.event], now))[0])
    ]
    if (index % 2 === 0) both.reverse()
    for (const one of both) one()
  }
  if (host.starts().length !== asked.starts().length) throw new Error("the two designs disagree")
  for (const [label, samples] of [["SQL re-query", sql], ["situations  ", mine]] as const) {
    const [p50, p95, p99] = [0.5, 0.95, 0.99].map((share) => at(samples, share).toFixed(2))
    console.log(`  ${label}   p50 ${p50}   p95 ${p95}   p99 ${p99}`)
  }
  host.close()
})

await section("waiting", async () => {
  console.log("  the cost of having something to wait for; milliseconds, median (range)")
  for (const count of [100, 1_000, 4_000]) {
    const ticks = (await Today.idleTick(count, count > 1_000 ? 5 : 9)).slice(2)
    console.log(`  today: one Scheduler.tick, ${String(count).padStart(7)} triggers waiting    ${spread(ticks, 1)}`)
  }
  for (const count of [1_000, 1_000_000]) {
    const before = process.memoryUsage().heapUsed
    const engine = new Engine(
      [Situation.make({ id: "s", flowId: "f", by: "deploy", when: Situation.absent("started", "healthy", hours(4)) })],
      { next: calendar, since: () => start, onStart: () => {} }
    )
    for (let index = 0; index < count; index++) {
      const now = start + index % 1_000
      engine.ingest({ id: `d${index}`, type: "started", at: now, data: { deploy: index } }, now)
    }
    const heap = (process.memoryUsage().heapUsed - before) / 1_048_576
    const wakes = Array.from({ length: 101 }, (_, index) => timed(() => {
      engine.advance(start + 2_000 + index)
      return engine.nextDue()
    })[0])
    const open = `${String(count).padStart(7)} deadlines open`
    console.log(`  situations: one wake, ${open}   ${spread(wakes, 4)}   ${heap.toFixed(0)} MB`)
  }
})

await section("restart", () => {
  const rows = month(370)
  let now = start
  const path = join(folder, "restart.db")
  const situations = factory(0, 4)
  let host = Host.open({ path, next: calendar, now: () => now, settle: 0 })
  for (const situation of situations) host.register(situation)
  const step = 1_000
  const [filled] = timed(() => {
    for (let index = 0; index < rows.length; index += step) {
      const batch = rows.slice(index, index + step)
      now = batch.at(-1)!.now
      host.ingest(batch.map((row) => row.event))
    }
  })
  const live = host.starts().length
  host.close()
  const megabytes = statSync(path).size / 1_048_576
  const rate = (rows.length / filled * 1_000).toFixed(0)
  console.log(`  ${rows.length} events on disk, ${megabytes.toFixed(0)} MB; recorded ${rate} a second, 1000 at a time`)
  const opened = Array.from({ length: 3 }, () => timed(() => {
    host = Host.open({ path, next: calendar, now: () => now, settle: 0 })
    return 0
  })[0])
  console.log(`  restart, ready for the next event: ${spread(opened)} ms`)
  const [took, starts] = timed(() => host.backtest(situations, { since: start }).length)
  console.log(`  backtest of the whole log from disk: ${took.toFixed(0)} ms, ${starts} starts; the host made ${live}`)
  if (starts !== live) throw new Error("the backtest disagrees with the host")
  host.close()
})

console.log("\nevery pair of answers agreed")
