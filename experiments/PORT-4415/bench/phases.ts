/**
 * Where one contained command spends its time, on each host.
 *
 *   bun bench/phases.ts [ROUNDS] > results/phases.json
 *
 * The kernel records the owner between creating it and activating it, so the
 * ledger is a public place to put a stopwatch. A pool of supervisors started in
 * advance could save the first phase at most, and none of the later ones.
 */
import * as ProcessLedger from "@smthrs/kernel/ProcessLedger"
import { Effect, Layer, Logger } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { type HostName, hosts } from "../test/support.ts"

const rounds = Number(process.argv[2] ?? 40)
type Phases = readonly [create: number, activate: number, observe: number, close: number]

const prepare = (host: HostName) =>
  Effect.gen(function*() {
    const ledger = yield* ProcessLedger.makeMemory({ hostId: host, ownerPid: process.pid })
    let recordedAt = 0
    const watched = {
      ...ledger,
      record: (row: Parameters<typeof ledger.record>[0]) =>
        Effect.suspend(() => {
          recordedAt = performance.now()
          return ledger.record(row)
        })
    }
    const spawner = yield* Effect.service(ChildProcessSpawner).pipe(
      Effect.provide(yield* Layer.build(
        hosts[host]({ graceMs: 1_000 }).pipe(Layer.provide(Layer.succeed(ProcessLedger.ProcessLedger)(watched)))
      ))
    )
    return Effect.gen(function*() {
      const start = performance.now()
      const [started, exited] = yield* Effect.gen(function*() {
        const child = yield* spawner.spawn(ChildProcess.make("/bin/true", [], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }))
        const spawned = performance.now()
        yield* child.exitCode
        return [spawned, performance.now()] as const
      }).pipe(Effect.scoped)
      return [recordedAt - start, started - recordedAt, exited - started, performance.now() - exited] as Phases
    })
  })

const seen = await Effect.runPromise(
  Effect.gen(function*() {
    const run = { today: yield* prepare("today"), native: yield* prepare("native") }
    const all: Record<HostName, Array<Phases>> = { today: [], native: [] }
    yield* run.today
    yield* run.native
    for (let round = 0; round < rounds; round++) {
      for (const host of round % 2 === 0 ? ["today", "native"] as const : ["native", "today"] as const) all[host].push(yield* run[host])
    }
    return all
  }).pipe(Effect.scoped, Effect.provide(Logger.layer([])))
)
const median = (values: ReadonlyArray<number>) =>
  Math.round([...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]! * 100) / 100
const ms = Object.fromEntries(Object.entries(seen).map(([host, all]) => [host, {
  n: all.length,
  create: median(all.map((phases) => phases[0])),
  activate: median(all.map((phases) => phases[1])),
  observeExit: median(all.map((phases) => phases[2])),
  close: median(all.map((phases) => phases[3])),
  total: median(all.map((phases) => phases[0] + phases[1] + phases[2] + phases[3])),
  totalWithoutCreate: median(all.map((phases) => phases[1] + phases[2] + phases[3]))
}]))
console.error(JSON.stringify(ms, null, 2))
console.log(JSON.stringify({ bun: Bun.version, medianMs: ms }, null, 2))
process.exit(0)
