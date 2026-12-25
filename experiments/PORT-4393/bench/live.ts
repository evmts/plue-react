/**
 * The real thing: a real clock, real timers and a flushed file. How long after
 * the moment is the start durable and in the runner's hands?
 *
 *   node bench/live.ts
 */
import { mkdtempSync } from "node:fs"
import { loadavg, tmpdir } from "node:os"
import { join } from "node:path"
import { Host } from "../src/Host.ts"
import * as Situation from "../src/Situation.ts"

const rounds = 200
const clock = () => performance.timeOrigin + performance.now()
const host = Host.open({
  path: join(mkdtempSync(join(tmpdir(), "situations-live-")), "live.db"),
  next: () => Infinity,
  now: clock,
  settle: 0
})
const silence = 120
host.register(Situation.make({
  id: "broken",
  flowId: "f",
  by: "round",
  when: Situation.count("failed", 3, Situation.minutes(1))
}))
host.register(Situation.make({
  id: "stuck",
  flowId: "f",
  by: "round",
  when: Situation.absent("started", "healthy", silence)
}))

const handed = new Map<string, number>()
let timer: NodeJS.Timeout | undefined
const sleep = (): void => {
  clearTimeout(timer)
  const due = host.nextDue()
  if (due !== undefined) {
    timer = setTimeout(() => {
      host.tick()
      void act()
    }, Math.min(Math.max(0, Math.ceil(due - clock())), 2 ** 31 - 1))
  }
}
const act = async (): Promise<void> => {
  sleep()
  await host.dispatch(async ({ input }) => {
    const { key, situation } = input as { readonly key: string; readonly situation: string }
    handed.set(`${situation} ${key}`, clock())
    return `run-${handed.size}`
  })
}
const deliver = async (type: string, round: number, id: string): Promise<number> => {
  const arrived = clock()
  host.ingest([{ id, type, at: Math.floor(arrived), data: { round } }])
  await act()
  return arrived
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const arrivals = new Map<string, number>()
for (let round = 0; round < rounds; round++) {
  await deliver("failed", round, `a${round}`)
  await deliver("failed", round, `b${round}`)
  arrivals.set(`broken ${round}`, await deliver("failed", round, `c${round}`))
  arrivals.set(`stuck ${round}`, Math.floor(await deliver("started", round, `d${round}`)) + silence)
  // Every fourth one is answered in time and must start nothing.
  if (round % 4 === 0) {
    await deliver("healthy", round, `h${round}`)
    arrivals.delete(`stuck ${round}`)
  }
  await pause(7)
}
await pause(silence * 2)
clearTimeout(timer)
const report = (label: string, name: string): void => {
  const behind = [...arrivals].filter(([key]) => key.startsWith(name)).map(([key, moment]) => {
    const start = handed.get(key)
    if (start === undefined) throw new Error(`${key} never started`)
    return start - moment
  }).sort((a, b) => a - b)
  const at = (share: number) => behind[Math.min(behind.length - 1, Math.floor(share * behind.length))]!.toFixed(1)
  const times = `p50 ${at(0.5)}   p99 ${at(0.99)}   max ${at(1)}`
  console.log(`  ${label.padEnd(36)} ${String(behind.length).padStart(4)}   ${times}`)
}
console.log(`milliseconds from the moment to the runner, durable first (load ${loadavg()[0]!.toFixed(1)})`)
report("the third failure arrives", "broken")
report("nothing arrives for 120 ms", "stuck")
if (handed.size !== arrivals.size) throw new Error(`${handed.size} starts for ${arrivals.size} moments`)
console.log(`  ${handed.size} starts for ${arrivals.size} moments, none for the ${rounds / 4} answered in time`)
host.close()
