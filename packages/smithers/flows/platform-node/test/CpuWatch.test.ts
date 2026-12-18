/** The CPU time of real processes, read from this machine while they run. */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import { spawn } from "node:child_process"
import { describe, expect, it } from "vitest"
import { cpuWatch, type Table, tableFor } from "../src/ProcessProgress.ts"

/** Starts a shell command, counts it under a watch that reads `table` ten times a second, and gives what it saw. */
const counted = (command: string, table: Table = tableFor()): Promise<number | undefined> =>
  Effect.runPromise(
    Effect.scoped(Effect.gen(function*() {
      const watch = yield* cpuWatch(table, "100 millis")
      const child = spawn(process.execPath, ["-e", command], { stdio: "ignore" })
      const ended = watch.track(child.pid as number)
      yield* Effect.promise(() => new Promise((done) => child.on("exit", done)))
      return ended()
    })).pipe(Effect.provide(NodeServices.layer)) as Effect.Effect<number | undefined>
  )

// Work measured in CPU time, not in time on the clock: it takes longer on a busy machine and uses the same.
const work = `const start = process.cpuUsage()
while (process.cpuUsage(start).user < 600000) Math.sqrt(Math.random())`
const idleCommand = "setTimeout(() => {}, 2000)"

// The test worker has no children during these measurements. Node exposes its CPU counters
// directly, including on hosts where reading another process requires launching ps.
const workerReading = (pid: number) =>
  Effect.sync(() => {
    if (pid !== process.pid) return undefined
    const { system, user } = process.cpuUsage()
    return [{ pid, parent: process.ppid, cpuMs: (user + system) / 1000 }]
  })

describe("the CPU time of a running process", { timeout: 300_000 }, () => {
  it("distinguishes work from elapsed time where the host exposes process readings", async () => {
    const children = `const { spawn } = require("node:child_process")
for (let i = 0; i < 2; i++) spawn(process.execPath, ["-e", ${JSON.stringify(work)}])`
    const [busy, idle] = await Promise.all([counted(children), counted(idleCommand)])
    if (process.platform === "win32") {
      expect([busy, idle]).toEqual([undefined, undefined])
      return
    }
    expect(busy).toBeGreaterThan(300)
    expect(idle).toBeLessThan(200)
    expect(busy).toBeGreaterThan((idle as number) * 3)
  })

  it.skipIf(process.platform === "win32")("charges a persistent worker only for each request's CPU delta", async () => {
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        // Read both meters from the same snapshot, even on machines with a per-process reader.
        const { read, stop } = tableFor()
        let samples = 0
        const watch = yield* cpuWatch({
          read: Effect.tap(read, (entries) =>
            Effect.sync(() => {
              if (entries?.some((entry) => entry.pid === process.pid)) samples++
            })),
          stop
        }, "50 millis")
        const begin = watch.session(process.pid)
        expect(begin()()).toBeUndefined()
        const total = watch.track(process.pid)
        const first = begin()
        while (samples < 1) yield* Effect.sleep("10 millis")
        const firstMs = first()
        const second = begin()
        const atStart = samples
        while (samples === atStart) yield* Effect.sleep("10 millis")
        const secondMs = second()
        expect(firstMs).toBeGreaterThan(0)
        expect(secondMs).toBeGreaterThanOrEqual(0)
        expect(firstMs! + secondMs!).toBeCloseTo(total()!)
      })).pipe(Effect.timeout("15 seconds"), Effect.provide(NodeServices.layer))
    )
  })

  it("is unknown on a machine whose processes cannot be read", async () => {
    const unread = Effect.succeed(undefined)
    const unreadable: Table = { ...tableFor(), read: unread, under: () => unread }
    expect(await counted(idleCommand, unreadable)).toBeUndefined()
  })

  it("reads the processes under a step alone, and the whole machine never, where the machine can", async () => {
    let whole = 0
    const roots: Array<number> = []
    const native = tableFor()
    let latest: number | undefined
    const table: Table = {
      ...native,
      read: Effect.tap(native.read, () =>
        Effect.sync(() => {
          whole += 1
        })),
      under: (root) =>
        Effect.tap(workerReading(root), (rows) =>
          Effect.sync(() => {
            roots.push(root)
            latest = rows?.[0]?.cpuMs
          }))
    }
    const seen = await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const watch = yield* cpuWatch(table, "100 millis")
        const ended = watch.track(process.pid)
        yield* Effect.sleep("600 millis")
        return ended()
      })).pipe(Effect.provide(NodeServices.layer)) as Effect.Effect<number | undefined>
    )
    expect(whole).toBe(0)
    expect(new Set(roots)).toEqual(new Set([process.pid]))
    expect(seen).toBeGreaterThan(0)
    expect(seen).toBe(latest)
    // A young step is read more often than the longest time between readings allows alone: six times in 600 ms.
    expect(roots.length).toBeGreaterThan(6)
  })

  it("reads a step less often the longer it has run, down to four times a second", async () => {
    const at: Array<number> = []
    const table: Table = {
      ...tableFor(),
      under: (root) =>
        Effect.tap(workerReading(root), () =>
          Effect.sync(() => {
            at.push(Date.now())
          }))
    }
    const started = Date.now()
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const watch = yield* cpuWatch(table)
        watch.track(process.pid)
        yield* Effect.sleep("6500 millis")
      })).pipe(Effect.provide(NodeServices.layer)) as Effect.Effect<void>
    )
    const within = (from: number, to: number): number =>
      at.filter((time) => time - started >= from && time - started < to).length
    // In its first second a step is read at least every twentieth of a second, give or take the machine's load.
    expect(within(0, 1000)).toBeGreaterThan(6)
    // After five seconds, a quarter of a second passes between two readings.
    expect(within(5400, 6400)).toBeLessThanOrEqual(5)
    expect(within(5400, 6400)).toBeGreaterThan(0)
  }, 30_000)

  it("reads every process of the machine from then on when one step's processes cannot be read alone", async () => {
    let whole = 0
    let asked = 0
    const native = tableFor()
    const table: Table = {
      ...native,
      read: Effect.tap(native.read, () =>
        Effect.sync(() => {
          whole += 1
        })),
      // A kernel that lists no process's children.
      under: () =>
        Effect.sync(() => {
          asked += 1
          return undefined
        })
    }
    const seen = await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const watch = yield* cpuWatch(table, "50 millis")
        const ended = watch.track(process.pid)
        while (whole < 2) yield* Effect.sleep("10 millis")
        return ended()
      })).pipe(Effect.timeout("15 seconds"), Effect.provide(NodeServices.layer)) as Effect.Effect<number | undefined>
    )
    expect(asked).toBe(1)
    expect(whole).toBeGreaterThan(1)
    if (process.platform === "win32") expect(seen).toBeUndefined()
    else expect(seen).toBeGreaterThan(0)
  })

  it("is unknown for a process whose count ends before the processes were read once", async () => {
    const at = await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const watch = yield* cpuWatch(tableFor(), "1 minute")
        return watch.track(process.pid)()
      })).pipe(Effect.provide(NodeServices.layer)) as Effect.Effect<number | undefined>
    )
    expect(at).toBeUndefined()
  })

  it("is nothing for a process the machine never showed", async () => {
    // No process has this number: the processes were read, and none of them was the one counted.
    const none = await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        const watch = yield* cpuWatch(tableFor(), "50 millis")
        const ended = watch.track(2 ** 30)
        yield* Effect.sleep("500 millis")
        return ended()
      })).pipe(Effect.provide(NodeServices.layer)) as Effect.Effect<number | undefined>
    )
    expect(none).toBeUndefined()
  })

  it("reads nothing while it counts no process", async () => {
    let reads = 0
    const native = tableFor()
    const counting: Table = {
      stop: native.stop,
      read: Effect.tap(native.read, () =>
        Effect.sync(() => {
          reads += 1
        }))
    }
    await Effect.runPromise(
      Effect.scoped(Effect.gen(function*() {
        yield* cpuWatch(counting, "20 millis")
        yield* Effect.sleep("200 millis")
      })).pipe(Effect.provide(NodeServices.layer)) as Effect.Effect<void>
    )
    expect(reads).toBe(0)
  })
})
