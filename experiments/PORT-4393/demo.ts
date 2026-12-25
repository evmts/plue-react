/**
 * A person's afternoon with it: ask what a situation would have done, change
 * it, turn it on, and watch one Monday.
 *
 *   node demo.ts
 */
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { next } from "./baseline/Smithers.ts"
import { day, factory, generate, start, usual } from "./bench/Factory.ts"
import { Host } from "./src/Host.ts"
import * as Situation from "./src/Situation.ts"

const { hours, minutes, seconds } = Situation
const { deliveries } = generate({ ...usual, days: 29, repos: 1 })
const monday = start + 28 * day
const past = deliveries.filter((row) => row.now < monday)
const today = deliveries.filter((row) => row.now >= monday && row.now < monday + day)

let now = start
const path = join(mkdtempSync(join(tmpdir(), "situations-demo-")), "factory.db")
const host = Host.open({ path, next, now: () => now, settle: minutes(2) })
for (const { event, now: arrived } of past) {
  now = arrived
  host.ingest([event])
}
now = monday

console.log(`The last 4 weeks (${past.length} events) with these on:\n`)
const situations = factory(seconds(30))
for (const situation of situations) {
  const starts = host.backtest([situation])
  console.log(`  ${situation.id.padEnd(22)} ${String(starts.length).padStart(4)} runs of ${situation.flowId}`)
}
console.log("\nci-broken, before settling on 3 in 30 minutes:\n")
for (const [least, within] of [[2, 30], [3, 10], [3, 30], [4, 60]] as const) {
  const when = Situation.count("ci.failed", least, minutes(within))
  const one = Situation.make({ id: "ci-broken", flowId: "ci/diagnose", by: ["repo", "branch"], when })
  const runs = String(host.backtest([one]).length)
  console.log(`  ${least} in ${String(within).padStart(2)} minutes ${runs.padStart(9)} runs`)
}

for (const situation of situations) host.register(situation)
const time = (at: number) => new Date(at).toISOString().slice(11, 19)
let shown = 0
const show = (): void => {
  for (const one of host.starts().slice(shown)) {
    shown++
    // The next five-minute poll that could have noticed, half a second after its boundary.
    const poll = Math.floor(now / minutes(5) + 1) * minutes(5) + 500
    const about = `${one.situation} ${one.key}`.padEnd(38)
    console.log(`  ${time(one.startedAt)}  ${one.flowId.padEnd(19)} ${about} poll: ${time(poll)}`)
  }
}
const wake = (until: number): void => {
  for (let due = host.nextDue(); due !== undefined && due < until; due = host.nextDue()) {
    now = Math.max(now, due)
    host.tick()
    show()
  }
}
console.log("\nTurned on. Monday, first dozen starts:\n")
for (const { event, now: arrived } of today) {
  if (shown >= 12) break
  wake(arrived)
  now = arrived
  host.ingest([event])
  show()
}
wake(Math.min(now + hours(1), monday + day))
host.close()
