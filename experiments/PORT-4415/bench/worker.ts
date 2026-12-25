/**
 * One measurement in one process: `worker MODE CONFINED COUNT DIRECTORY`.
 *
 *   each   start one command at a time and wait for it; prints each time in ms
 *   batch  the same commands, eight at a time; prints the total in ms
 *   hold   start COUNT commands that stay; prints start time, memory, stop time
 *
 * It runs from source with FLOW_HOST set, or compiled by scripts/build.ts.
 */
import { ProcessConfinement } from "@smthrs/kernel/ProcessConfinement"
import * as ProcessLedger from "@smthrs/kernel/ProcessLedger"
import { BunHost } from "@smthrs/platform-bun"
import { Effect, Layer, Logger } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { readFileSync } from "node:fs"
import * as OneFileHost from "../src/OneFileHost.ts"

declare const FLOW_HOST: string | undefined
const variant = typeof FLOW_HOST === "undefined" ? process.env.FLOW_HOST : FLOW_HOST
const [mode, confined, count, directory] = process.argv.slice(2) as [string, string, string, string]
const n = Number(count)
const host = variant === "native" ? OneFileHost : BunHost

const command = (...argv: [string, ...Array<string>]) =>
  Effect.gen(function*() {
    const plain = ChildProcess.make(argv[0], argv.slice(1), { cwd: directory, stdin: "ignore", stdout: "ignore", stderr: "ignore" })
    const ready = confined !== "yes" ? plain : yield* (yield* ProcessConfinement).confine(plain, {
      workspaceRoot: directory,
      reads: [],
      writes: ["."],
      readOnly: [],
      network: "none"
    })
    return yield* (yield* ChildProcessSpawner).spawn(ready)
  })

const once = Effect.gen(function*() {
  const code = yield* (yield* command("/bin/true")).exitCode
  if (Number(code) !== 0) throw new Error(`the command exited ${code}`)
}).pipe(Effect.scoped)

const timed = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const start = performance.now()
    return Effect.as(work, undefined).pipe(Effect.map(() => performance.now() - start))
  })

/** Proportional memory and count of every process below this one. */
const tree = () => {
  const pids: Array<number> = []
  const visit = (pid: number) => {
    let below = ""
    try {
      below = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
    } catch {}
    for (const child of below.trim().split(" ").filter(Boolean).map(Number)) {
      pids.push(child)
      visit(child)
    }
  }
  visit(process.pid)
  let kilobytes = 0
  for (const pid of pids) {
    try {
      kilobytes += Number(/^Pss:\s+(\d+)/m.exec(readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"))?.[1] ?? 0)
    } catch {}
  }
  return { processes: pids.length, megabytes: kilobytes / 1024 }
}

const hold = Effect.gen(function*() {
  const all = Effect.forEach(Array.from({ length: n }), () => command("/bin/sleep", "120"), { concurrency: "unbounded" })
  const startMs = yield* timed(all)
  const used = tree()
  return { startMs, ...used, stopFrom: performance.now() }
}).pipe(
  Effect.scoped,
  Effect.map(({ stopFrom, ...rest }) => ({ ...rest, stopMs: performance.now() - stopFrom, left: tree().processes }))
)

const work: Effect.Effect<unknown, unknown, ChildProcessSpawner | ProcessConfinement> = mode === "hold"
  ? hold
  : mode === "batch"
  ? Effect.andThen(once, timed(Effect.forEach(Array.from({ length: n }), () => once, { concurrency: 8 })))
  // The first command also pays for loading and staging, so it is reported apart.
  : Effect.gen(function*() {
    const first = yield* timed(once)
    const rest = yield* Effect.forEach(Array.from({ length: n }), () => timed(once))
    return { first, rest }
  })

const layer = host.layerContainedAt(directory, { graceMs: 1_000 }).pipe(
  Layer.provide(ProcessLedger.layerMemory({ hostId: "bench", ownerPid: process.pid }))
)
const result = await Effect.runPromise(
  work.pipe(
    Effect.provide(layer),
    Effect.provide(Logger.layer([])),
    Effect.map((value) => ({ value })),
    Effect.catch((error) => Effect.succeed({ error: String(error) }))
  )
)
console.log(JSON.stringify(result))
process.exit(0)
