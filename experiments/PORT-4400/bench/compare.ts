/**
 * Three ways to be able to go back, on identical journal writes:
 *   today     `DisasterRecovery.backup`, a verified full copy
 *   improved  SQLite's online backup, keeping only pages that changed
 *   timeline  this experiment, archiving every commit
 *
 *   node bench/compare.ts <empty directory> [parts, default: 2 8 32 latency adverse]
 * A number is a store size in MB.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as DisasterRecovery from "@smthrs/engine-store/DisasterRecovery"
import * as EngineMigrations from "@smthrs/engine-store/Migrations"
import { Journal, type JournalEvent, SqlJournal } from "@smthrs/journal"
import { Effect, Layer } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { fsyncSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs"
import { loadavg } from "node:os"
import { join } from "node:path"
import { backup, DatabaseSync } from "node:sqlite"
import * as DurableWriter from "../../../packages/smithers/flows/database/src/DurableWriter.ts"
import * as NodeDatabase from "../../../packages/smithers/flows/database/src/node/NodeDatabase.ts"
import { Follower } from "../src/Follower.ts"
import * as StoreTimeline from "../src/StoreTimeline.ts"
import { Timeline } from "../src/Timeline.ts"

const [root, ...asked] = process.argv.slice(2)
const parts = asked.length > 0 ? asked : ["2", "8", "32", "latency", "adverse"]
const repeats = 5
const pageSize = 4096

const database = (filename: string) => Layer.provideMerge(DurableWriter.layer(), NodeDatabase.layer({ filename }))
const engine = (filename: string) => Layer.provideMerge(EngineMigrations.layer, database(filename))
const journal = SqlJournal.layer({ capacity: 64, overflow: "reject" })

const emit = (step: number) =>
  Effect.flatMap(Effect.service(Journal.Journal), (events) =>
    events.emitDurableUnfenced({
      runId: "run-1" as JournalEvent.RunId,
      sourceId: "bench" as JournalEvent.SourceId,
      eventType: "step.finished",
      payload: { step, output: `${step} `.repeat(60) }
    }))

const run = <A>(effect: Effect.Effect<A, unknown, never>) => Effect.runPromise(Effect.scoped(effect))
const provided = <A>(effect: Effect.Effect<A, unknown, any>, layer: Layer.Layer<any, any, any>) =>
  run(Effect.provide(effect, layer) as Effect.Effect<A, unknown, never>)

const spread = (values: ReadonlyArray<number>) => {
  const sorted = values.toSorted((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))]!
  return { median: at(0.5), min: sorted[0]!, max: sorted.at(-1)! }
}
const show = (values: ReadonlyArray<number>, digits = 2) => {
  const { max, median, min } = spread(values)
  return `${median.toFixed(digits)} (${min.toFixed(digits)}..${max.toFixed(digits)})`
}
const print = (row: object) => process.stdout.write(`${JSON.stringify({ load: loadavg()[0]!.toFixed(1), ...row })}\n`)
const timed = async <A>(body: () => A | Promise<A>) => {
  const start = performance.now()
  const value = await body()
  return { ms: performance.now() - start, value }
}

/** Fills the store with synthetic rows until it is about `megabytes` large. */
const fill = (filename: string, megabytes: number) => {
  const db = new DatabaseSync(filename)
  db.exec("CREATE TABLE filler (id INTEGER PRIMARY KEY, body TEXT); BEGIN")
  const insert = db.prepare("INSERT INTO filler (body) VALUES (?)")
  for (let i = 0; i < megabytes * 256; i++) insert.run(String(i).padStart(10, "0").repeat(390))
  db.exec("COMMIT; PRAGMA wal_checkpoint(TRUNCATE)")
  db.close()
}

/** Online backup into one of two files, then the pages that differ from the other. */
const improved = (directory: string, filename: string) => {
  const files = [join(directory, "copy-a.db"), join(directory, "copy-b.db")]
  const log = openSync(join(directory, "pages.log"), "a")
  let turn = 0
  let previous: Buffer | undefined
  return async () => {
    const source = new DatabaseSync(filename, { readOnly: true })
    const file = files[turn++ % 2]!
    await backup(source, file, { rate: 1_000_000 })
    source.close()
    const now = readFileSync(file)
    let bytes = 0
    for (let at = 0; at < now.length; at += pageSize) {
      const page = now.subarray(at, at + pageSize)
      if (previous !== undefined && previous.subarray(at, at + pageSize).equals(page)) continue
      bytes += 8 + writeSync(log, page)
    }
    fsyncSync(log)
    previous = now
    return bytes
  }
}

for (const megabytes of parts.map(Number).filter((size) => size > 0)) {
  const directory = join(root!, `size-${megabytes}`)
  mkdirSync(directory)
  const file = join(directory, "store.db")
  await provided(Effect.void, engine(file))
  fill(file, megabytes)
  const archive = join(directory, "archive")
  const base = await timed(() => new Follower({ database: file, directory: archive }))
  const follower = base.value
  const incremental = improved(directory, file)
  await incremental()
  const cost = { today: [] as Array<number>, improved: [] as Array<number>, timeline: [] as Array<number> }
  const bytes = { today: [] as Array<number>, improved: [] as Array<number>, timeline: [] as Array<number> }
  await provided(
    Effect.gen(function*() {
      // One unmeasured round warms the caches of all three.
      for (let i = 0; i <= repeats; i++) {
        yield* emit(i)
        const before = follower.archive.replayBytes
        const archived = yield* Effect.promise(() => timed(() => follower.poll()))
        const pages = yield* Effect.promise(() => timed(incremental))
        const start = performance.now()
        const manifest = yield* DisasterRecovery.backup({
          directory: join(directory, `backup-${i}`),
          snapshotDatabaseLayer: (filename) => NodeDatabase.layer({ filename }) as never
        })
        const copy = { ms: performance.now() - start, bytes: manifest.database.sizeBytes }
        if (i === 0) continue
        cost.timeline.push(archived.ms)
        bytes.timeline.push(follower.archive.replayBytes - before)
        cost.improved.push(pages.ms)
        bytes.improved.push(pages.value)
        cost.today.push(copy.ms)
        bytes.today.push(copy.bytes)
      }
    }),
    Layer.mergeAll(Layer.provideMerge(journal, engine(file)), NodeFileSystem.layer)
  )
  for (const way of ["today", "improved", "timeline"] as const) {
    print({ megabytes, way, "ms per restore point": show(cost[way]), "bytes per restore point": show(bytes[way], 0) })
  }
  const timeline = new Timeline(archive)
  const open: Array<number> = []
  const restore: Array<number> = []
  for (let i = 0; i <= repeats; i++) {
    const view = await timed(() => timeline.open(timeline.commits.at(-1 - i % 3)!.seq))
    view.value.database.prepare("SELECT count(*) FROM flows_journal_events").get()
    view.value.close()
    if (i > 0) open.push(view.ms)
  }
  restore.push((await timed(() => timeline.restore("latest", join(directory, "restored.db")))).ms)
  const recovered = await timed(() =>
    provided(
      DisasterRecovery.restore({
        backupDirectory: join(directory, "backup-1"),
        targetDirectory: join(directory, "recovered")
      }),
      NodeFileSystem.layer
    )
  )
  print({
    megabytes,
    storeBytes: statSync(file).size,
    "timeline first base ms": base.ms.toFixed(0),
    "timeline open ms": show(open),
    "timeline restore ms": show(restore),
    "today restore ms": recovered.ms.toFixed(0),
    differentPages: follower.check().differentPages.length
  })
  follower.close()
}

/** What the writer feels: the same journal writes with no, async and acknowledged archiving. */
const modes = ["plain", "async", "acked"] as const
const latency = { plain: [] as Array<number>, async: [] as Array<number>, acked: [] as Array<number> }
const tail = { plain: [] as Array<number>, async: [] as Array<number>, acked: [] as Array<number> }
for (let round = 0; round <= repeats && parts.includes("latency"); round++) {
  for (const mode of modes) {
    const directory = join(root!, `latency-${round}-${mode}`)
    mkdirSync(directory)
    const file = join(directory, "store.db")
    const store = engine(file)
    const followed = Layer.provideMerge(StoreTimeline.layer({ filename: file, directory: join(directory, "archive") }), store)
    const writer = mode === "plain" ? store : mode === "async" ? followed : Layer.provideMerge(StoreTimeline.layerWriter, followed)
    const times = await provided(
      Effect.gen(function*() {
        const taken: Array<number> = []
        for (let i = 0; i < 300; i++) {
          const start = performance.now()
          yield* emit(i)
          taken.push(performance.now() - start)
        }
        return taken
      }),
      Layer.provideMerge(journal, writer)
    )
    if (round === 0) continue
    const sorted = times.toSorted((a, b) => a - b)
    latency[mode].push(sorted[150]!)
    tail[mode].push(sorted[296]!)
  }
}
if (parts.includes("latency")) {
  for (const mode of modes) print({ mode, "write p50 ms": show(latency[mode]), "write p99 ms": show(tail[mode]) })
}

/** What should hurt the timeline: a long replay, a rewrite of the whole file, and doing nothing. */
if (parts.includes("adverse")) {
  const directory = join(root!, "adverse")
  mkdirSync(directory)
  const file = join(directory, "store.db")
  const archive = join(directory, "archive")
  await provided(Effect.void, engine(file))
  fill(file, 8)
  // Rebasing is put out of reach, so the replay only grows.
  const follower = new Follower({ database: file, directory: archive, rebaseBytes: 1e12 })
  const openLatest = async () => {
    const taken: Array<number> = []
    for (let i = 0; i <= repeats; i++) {
      const { ms, value } = await timed(() => new Timeline(archive).open("latest"))
      value.close()
      if (i > 0) taken.push(ms)
    }
    return show(taken)
  }
  let written = 0
  for (const commits of [10, 1000, 4000]) {
    await provided(
      Effect.gen(function*() {
        for (; written < commits; written++) {
          yield* emit(written)
          follower.poll()
          if (written % 50 === 0) follower.maintain()
        }
      }),
      Layer.provideMerge(journal, engine(file))
    )
    print({ commits, replayBytes: follower.archive.replayBytes, "open latest ms": await openLatest() })
  }
  const before = follower.archive.replayBytes
  const db = new DatabaseSync(file)
  db.exec("DELETE FROM filler WHERE id % 2 = 0; VACUUM")
  const rewrite = await timed(() => follower.poll())
  print({
    rewrite: "DELETE half, VACUUM",
    storeBytes: statSync(file).size,
    archivedBytes: follower.archive.replayBytes - before,
    "archive ms": rewrite.ms.toFixed(0),
    "open latest ms": await openLatest(),
    differentPages: follower.check().differentPages.length
  })
  const start = { cpu: process.cpuUsage(), at: performance.now() }
  const timer = setInterval(() => follower.poll(), 10)
  await new Promise((resolve) => setTimeout(resolve, 5000))
  clearInterval(timer)
  const cpu = process.cpuUsage(start.cpu)
  print({
    idle: "poll every 10 ms",
    "cpu %": ((cpu.user + cpu.system) / 10 / (performance.now() - start.at)).toFixed(2)
  })
  follower.close()
  db.close()
}
