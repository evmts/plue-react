/**
 * How far behind the moment each design starts the work, what it starts for
 * nothing, and what it gets wrong. Every design sees the same deliveries and
 * is judged by the definitions, applied to what really happened.
 *
 *   node bench/moments.ts
 */
import { Requery } from "../baseline/Requery.ts"
import { next } from "../baseline/Smithers.ts"
import * as Today from "../baseline/Today.ts"
import { Engine, type Row } from "../src/Engine.ts"
import type { Situation } from "../src/Situation.ts"
import * as Situations from "../src/Situation.ts"
import { type Fired, reference } from "../test/Reference.ts"
import { day, factory, generate, once, roughDelay, start, type Traffic, usual } from "./Factory.ts"

const { hours, minutes, seconds } = Situations
type Started = Omit<Fired, "anchor"> & { readonly startedAt: number }

/** The matcher under a host that sleeps until `nextDue`. */
const incremental = (
  situations: ReadonlyArray<Situation>,
  rows: ReadonlyArray<Row>,
  since: number,
  until: number
): Array<Started> => {
  const starts: Array<Started> = []
  let now = since
  const engine = new Engine(situations, {
    next,
    since: () => since,
    onStart: (one) => starts.push({ ...one, startedAt: now })
  })
  const wake = (before: number): void => {
    for (let due = engine.nextDue(); due !== undefined && due < before; due = engine.nextDue()) {
      now = Math.max(now, due)
      engine.advance(now)
    }
  }
  for (const row of rows) {
    if (row.kind !== "resume") wake(row.now)
    now = Math.max(now, row.now)
    engine.apply(row)
  }
  wake(until)
  return starts
}

const requery = (
  situations: ReadonlyArray<Situation>,
  rows: ReadonlyArray<Row>,
  since: number,
  until: number,
  down: (now: number) => boolean = () => false
): Array<Started> => {
  const asked = new Requery(":memory:", situations, { next, since })
  const due = asked.db.prepare("SELECT min(due) AS due FROM deadlines")
  const wake = (before: number): void => {
    for (;;) {
      const at = (due.get()!["due"] as number | null ?? Infinity) + 1
      if (at >= before || down(at)) return
      asked.tick(at)
    }
  }
  for (const row of rows) {
    if (row.kind !== "event") continue
    wake(row.now)
    asked.ingest([row.event], row.now)
  }
  wake(until)
  return asked.starts()
}

const name = (one: Omit<Fired, "anchor">) => `${one.situation} ${one.key} ${one.at}`

const row = (label: string, cells: ReadonlyArray<string | number>): void =>
  console.log(`  ${label.padEnd(44)}${cells.map((cell) => String(cell).padStart(9)).join("")}`)
const heading = (title: string): void => {
  console.log(`\n${title}`)
  row("", ["p50 s", "p95 s", "max s", "wrong", "missed", "runs", "idle"])
}

const judge = (
  label: string,
  starts: ReadonlyArray<Started>,
  truth: ReadonlyArray<Fired>,
  polls = { polls: 0, idle: 0 }
): void => {
  const left = new Map<string, number>()
  for (const one of truth) left.set(name(one), (left.get(name(one)) ?? 0) + 1)
  let wrong = 0
  const behind: Array<number> = []
  for (const one of starts) {
    const count = left.get(name(one)) ?? 0
    if (count === 0) wrong++
    else {
      left.set(name(one), count - 1)
      behind.push((one.startedAt - one.at) / 1_000)
    }
  }
  const missed = [...left.values()].reduce((sum, count) => sum + count, 0)
  behind.sort((a, b) => a - b)
  const at = (share: number) => behind[Math.min(behind.length - 1, Math.floor(share * behind.length))]!.toFixed(2)
  row(label, [at(0.5), at(0.95), at(1), wrong, missed, polls.polls + starts.length, polls.idle])
}

const week = async (title: string, traffic: Traffic): Promise<void> => {
  const { deliveries, happened } = generate(traffic)
  const rows = once(deliveries)
  const until = start + (traffic.days + 1) * day
  const tail = until + minutes(20)
  const truth = reference(factory(0, traffic.repos), happened, { since: start, until, next })
  heading(`${title}: ${happened.length} events, ${deliveries.length} deliveries, ${truth.length} moments that matter`)
  const real = (starts: ReadonlyArray<Started>) => starts.filter((one) => one.at < until)
  for (const [label, cron, step] of [
    ["today: cron every 5 minutes, polling flow", "*/5 * * * *", minutes(5)],
    ["today: cron every minute, polling flow", "* * * * *", minutes(1)]
  ] as const) {
    const polled = await Today.poll(factory(0, traffic.repos), rows, { cron, since: start, until: tail, step })
    judge(label, real(polled.starts), truth, polled)
  }
  const each = await Today.oneRunEach(rows.map((row) => row.event))
  row("today: webhook, one run for each event", ["-", "-", "-", "-", "-", each, "-"])
  const asked = real(requery(factory(0, traffic.repos), rows, start, tail))
  judge("improved: SQL re-query on arrival", asked, truth)
  for (const allowance of [0, seconds(5), seconds(30), minutes(15)]) {
    const found = real(incremental(factory(allowance, traffic.repos), rows, start, tail))
    judge(`situations, allowance ${allowance / 1_000} s`, found, truth)
  }
}

/** Down from 15:00 to 18:00 UTC on Tuesday. Senders deliver what they kept within 90 s of the return. */
const outage = async (): Promise<void> => {
  const traffic = { ...usual, days: 3, repos: 8, repeated: 0 }
  const from = start + day + hours(15)
  const back = from + hours(3)
  const isDown = (now: number) => now >= from && now < back
  const { deliveries, happened } = generate(traffic)
  let kept = 0
  const rows = deliveries.map((row) => {
    if (!isDown(row.now)) return row
    kept++
    return { ...row, now: back + 1 + (kept * 7_919) % seconds(90) }
  }).sort((a, b) => a.now - b.now)
  const until = start + 4 * day
  const tail = until + minutes(20)
  // The deadline shapes: only an absence can be mistaken for an outage.
  const some = (allowance: number) => factory(allowance, 0).filter((one) => one.when._tag === "Absent")
  const truth = reference(some(0), happened, { since: start, until, next })
  heading(`The host is down for 3 hours: ${kept} events arrive after it returns, ${truth.length} moments that matter`)
  for (const catchUp of ["none", "one"] as const) {
    const options = { cron: "* * * * *", since: start, until: tail, down: isDown, catchUp }
    const polled = await Today.poll(some(0), rows, options)
    judge(`today: cron every minute, catch-up ${catchUp}`, polled.starts, truth, polled)
  }
  const asked = requery(some(0), rows, start, tail, isDown)
  judge("improved: SQL re-query on arrival", asked, truth)
  const at = rows.findIndex((row) => row.now >= back)
  for (const settle of [0, minutes(2)]) {
    const logged: Array<Row> = [
      ...rows.slice(0, at),
      { kind: "resume", now: back, until: back + settle },
      ...rows.slice(at)
    ]
    const found = incremental(some(seconds(30)), logged, start, tail)
    judge(`situations, deadlines settle ${settle / 1_000} s`, found, truth)
  }
}

console.log("seconds from the moment to the start; wrong and missed starts; runs, and the runs that found nothing")
await week("A usual week, 4 repositories", { ...usual, days: 7 })
await week("The same week with rough deliveries", { ...usual, days: 7, delay: roughDelay })
await outage()
