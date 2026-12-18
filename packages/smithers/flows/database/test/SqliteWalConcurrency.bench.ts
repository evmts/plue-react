/**
 * Concurrency of an on-disk SQLite database in WAL mode.
 *
 * SQLite's locks only contend between real connections running at the same
 * time, so the parallel cases run each connection on its own worker thread
 * (one `node:sqlite` connection per thread, the driver `NodeDatabase` wraps)
 * against one file in a fresh temporary directory:
 *
 * - 1 writer + 4 readers, and 4 writers + 4 readers. Writers commit one row
 *   per `BEGIN IMMEDIATE` transaction; readers poll `COUNT(*)` and `MAX(id)`
 *   for as long as writers run. Every committed row must be readable exactly
 *   once afterwards, and no reader may ever see the count go backwards (a WAL
 *   reader's snapshot is a committed prefix).
 * - `SQLITE_BUSY` and the busy timeout: a connection holds the write lock for
 *   a fixed time; a writer with `busy_timeout = 0` is refused at once with
 *   SQLITE_BUSY, and one with a timeout longer than the hold waits it out and
 *   commits.
 * - WAL growth and checkpoints: with auto-checkpoint off, the WAL grows with
 *   every committed page; a PASSIVE checkpoint cannot pass a pinned reader's
 *   snapshot and never shrinks the file, and a TRUNCATE checkpoint resets the
 *   WAL to zero bytes. Both are timed over repeated cycles.
 * - The package's own path: four `NodeDatabase` clients writing through
 *   `DurableWriter` and four reading, interleaved on one event loop.
 *
 * After every case no descriptor in this process still refers to the
 * database, its WAL or its shared-memory file, and every temporary directory
 * is removed.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false test/SqliteWalConcurrency.bench.ts`.
 */
import { Context, Effect, Fiber, Layer } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { existsSync, fstatSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { Worker } from "node:worker_threads"
import { afterAll, describe, expect, test } from "vitest"
import * as DurableWriter from "../src/DurableWriter.ts"
import * as NodeDatabase from "../src/node/NodeDatabase.ts"

const created: Array<string> = []
afterAll(() => {
  for (const directory of created) rmSync(directory, { recursive: true, force: true })
  for (const directory of created) expect(existsSync(directory)).toBe(false)
})

const freshDatabase = (): { readonly directory: string; readonly filename: string } => {
  const directory = mkdtempSync(join(tmpdir(), "flows-db-wal-bench-"))
  created.push(directory)
  const filename = join(directory, "bench.sqlite")
  const db = new DatabaseSync(filename)
  try {
    db.exec("PRAGMA journal_mode = WAL")
    db.exec("PRAGMA synchronous = NORMAL")
    // The migration ledger marks a Smithers 1.0 store, which `NodeDatabase`
    // requires before it opens a populated file.
    db.exec("CREATE TABLE flows_migrations (migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL)")
    db.exec(`CREATE TABLE items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      writer INTEGER NOT NULL,
      n INTEGER NOT NULL,
      payload TEXT NOT NULL,
      UNIQUE (writer, n)
    )`)
  } finally {
    db.close()
  }
  return { directory, filename }
}

/** Where this process's open file descriptors are listed. */
const descriptorDirectory = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd"

/**
 * This process's open descriptors on the database, its WAL and its
 * shared-memory file, matched by device and inode (macOS `/dev/fd` entries are
 * not symlinks, so their targets cannot be read by path).
 */
const openHandles = (filename: string): number => {
  const targets = [filename, `${filename}-wal`, `${filename}-shm`].flatMap((path) => {
    const stat = statSync(path, { throwIfNoEntry: false })
    return stat === undefined ? [] : [stat]
  })
  let open = 0
  for (const entry of readdirSync(descriptorDirectory)) {
    try {
      const descriptor = fstatSync(Number(entry))
      if (targets.some((target) => target.dev === descriptor.dev && target.ino === descriptor.ino)) open += 1
    } catch {
      // Closed between readdir and fstat.
    }
  }
  return open
}

const walBytes = (filename: string) => statSync(`${filename}-wal`, { throwIfNoEntry: false })?.size ?? 0

const percentile = (samples: ReadonlyArray<number>, p: number): number => {
  if (samples.length === 0) return 0
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!
}

/**
 * The worker program. Plain CommonJS evaluated on its own thread; each worker
 * opens one connection. A writer commits `rows` rows one transaction each,
 * retrying SQLITE_BUSY with a short real sleep; a reader polls until the
 * shared stop flag is raised.
 */
const workerSource = String.raw`
const { parentPort, workerData } = require("node:worker_threads")
const { DatabaseSync } = require("node:sqlite")
const { filename, role, writer, rows, busyTimeout, payloadBytes, stop } = workerData
const flag = new Int32Array(stop)
const sleeper = new Int32Array(new SharedArrayBuffer(4))
const isBusy = (error) => /database is (locked|busy)|SQLITE_BUSY/i.test(String(error && error.message)) ||
  (error && (error.errcode & 0xff) === 5)
const db = new DatabaseSync(filename)
try {
  db.exec("PRAGMA busy_timeout = " + busyTimeout)
  if (role === "writer") {
    const insert = db.prepare("INSERT INTO items (writer, n, payload) VALUES (?, ?, ?)")
    const payload = "x".repeat(payloadBytes)
    const latencies = []
    let busy = 0
    for (let n = 0; n < rows; n++) {
      for (;;) {
        const start = performance.now()
        let began = false
        try {
          db.exec("BEGIN IMMEDIATE")
          began = true
          insert.run(writer, n, payload)
          db.exec("COMMIT")
          latencies.push(performance.now() - start)
          break
        } catch (error) {
          if (began) { try { db.exec("ROLLBACK") } catch {} }
          if (!isBusy(error)) throw error
          busy++
          Atomics.wait(sleeper, 0, 0, 1)
        }
      }
    }
    parentPort.postMessage({ role, latencies, busy })
  } else if (role === "busy-probe") {
    const start = performance.now()
    try {
      db.exec("BEGIN IMMEDIATE")
      db.prepare("INSERT INTO items (writer, n, payload) VALUES (?, ?, ?)").run(writer, 0, "probe")
      db.exec("COMMIT")
      parentPort.postMessage({ role, outcome: "committed", waitedMs: performance.now() - start })
    } catch (error) {
      parentPort.postMessage({
        role,
        outcome: isBusy(error) ? "busy" : "error:" + String(error && error.message),
        waitedMs: performance.now() - start
      })
    }
  } else {
    const query = db.prepare("SELECT COUNT(*) AS c, COALESCE(MAX(id), 0) AS m FROM items")
    const latencies = []
    let reads = 0
    let regressions = 0
    let inconsistent = 0
    let last = -1
    while (Atomics.load(flag, 0) === 0) {
      const start = performance.now()
      const row = query.get()
      if (reads % 16 === 0) latencies.push(performance.now() - start)
      reads++
      const count = Number(row.c)
      // AUTOINCREMENT ids in one table: a committed prefix never has more rows than its max id.
      if (count > Number(row.m)) inconsistent++
      if (count < last) regressions++
      last = count
    }
    parentPort.postMessage({ role, latencies, reads, regressions, inconsistent, last })
  }
} finally {
  db.close()
}
`

interface WriterReport {
  readonly role: "writer"
  readonly latencies: ReadonlyArray<number>
  readonly busy: number
}
interface ReaderReport {
  readonly role: "reader"
  readonly latencies: ReadonlyArray<number>
  readonly reads: number
  readonly regressions: number
  readonly inconsistent: number
  readonly last: number
}
interface ProbeReport {
  readonly role: "busy-probe"
  readonly outcome: string
  readonly waitedMs: number
}

const spawnWorker = <A>(data: Record<string, unknown>): Promise<A> =>
  new Promise<A>((resolve, reject) => {
    const worker = new Worker(workerSource, { eval: true, workerData: data })
    let message: A | undefined
    worker.once("message", (value: A) => (message = value))
    worker.once("error", reject)
    worker.once("exit", (code) => {
      if (code !== 0 || message === undefined) reject(new Error(`worker exited ${code} without a report`))
      else resolve(message)
    })
  })

interface ScenarioResult {
  readonly elapsedMs: number
  readonly writers: ReadonlyArray<WriterReport>
  readonly readers: ReadonlyArray<ReaderReport>
}

const runScenario = async (
  filename: string,
  writerCount: number,
  readerCount: number,
  rowsPerWriter: number,
  busyTimeout: number,
  writerOffset: number
): Promise<ScenarioResult> => {
  const stop = new SharedArrayBuffer(4)
  const flag = new Int32Array(stop)
  const start = performance.now()
  const readers = Array.from(
    { length: readerCount },
    () => spawnWorker<ReaderReport>({ filename, role: "reader", busyTimeout, stop })
  )
  const writers = await Promise.all(Array.from({ length: writerCount }, (_, index) =>
    spawnWorker<WriterReport>({
      filename,
      role: "writer",
      writer: writerOffset + index,
      rows: rowsPerWriter,
      busyTimeout,
      payloadBytes: 256,
      stop
    })))
  const elapsedMs = performance.now() - start
  Atomics.store(flag, 0, 1)
  return { elapsedMs, writers, readers: await Promise.all(readers) }
}

/** Every committed (writer, n) is readable exactly once. */
const verifyCommitted = (filename: string, writers: ReadonlyArray<number>, rowsPerWriter: number) => {
  const db = new DatabaseSync(filename, { readOnly: true })
  try {
    for (const writer of writers) {
      const row = db.prepare(
        "SELECT COUNT(*) AS c, COUNT(DISTINCT n) AS d, MIN(n) AS lo, MAX(n) AS hi FROM items WHERE writer = ?"
      ).get(writer) as { c: number; d: number; lo: number; hi: number }
      expect({ ...row }).toEqual({ c: rowsPerWriter, d: rowsPerWriter, lo: 0, hi: rowsPerWriter - 1 })
    }
  } finally {
    db.close()
  }
}

const summarize = (label: string, rowsPerWriter: number, result: ScenarioResult) => {
  const writeLatencies = result.writers.flatMap((report) => report.latencies)
  const readLatencies = result.readers.flatMap((report) => report.latencies)
  const committed = result.writers.length * rowsPerWriter
  const reads = result.readers.reduce((total, report) => total + report.reads, 0)
  const busy = result.writers.reduce((total, report) => total + report.busy, 0)
  console.log(
    `\n${label}\n` +
      `  ${committed} commits in ${result.elapsedMs.toFixed(1)}ms = ${
        (committed / (result.elapsedMs / 1_000)).toFixed(0)
      } commits/s; commit p50=${percentile(writeLatencies, 50).toFixed(3)}ms p95=${
        percentile(writeLatencies, 95).toFixed(3)
      }ms p99=${percentile(writeLatencies, 99).toFixed(3)}ms; SQLITE_BUSY retries=${busy}\n` +
      `  ${reads} snapshot reads = ${(reads / (result.elapsedMs / 1_000)).toFixed(0)} reads/s; read p50=${
        percentile(readLatencies, 50).toFixed(3)
      }ms p99=${percentile(readLatencies, 99).toFixed(3)}ms`
  )
}

describe("@smthrs/database SQLite WAL concurrency (on-disk)", () => {
  test("1 writer + 4 readers on worker threads", async ({ bench }) => {
    const { directory, filename } = freshDatabase()
    const rowsPerWriter = 400
    let round = 0
    let last: ScenarioResult | undefined
    const result = await bench("1 writer (400 commits) + 4 readers", async () => {
      last = await runScenario(filename, 1, 4, rowsPerWriter, 5_000, 1_000 * round++)
    }).run({ iterations: 3, warmupIterations: 0, time: 0, warmupTime: 0 })
    summarize("1 writer + 4 readers (busy_timeout 5000)", rowsPerWriter, last!)
    console.log(`  round p50=${result.latency.p50.toFixed(1)}ms over ${round} rounds`)
    verifyCommitted(filename, Array.from({ length: round }, (_, index) => 1_000 * index), rowsPerWriter)
    for (const reader of last!.readers) {
      expect(reader.reads).toBeGreaterThan(0)
      expect(reader.regressions).toBe(0)
      expect(reader.inconsistent).toBe(0)
    }
    // One writer never contends with itself; readers never block it in WAL.
    expect(last!.writers[0]!.busy).toBe(0)
    expect(openHandles(filename)).toBe(0)
    rmSync(directory, { recursive: true, force: true })
  })

  test("4 concurrent writers + 4 readers on worker threads", async ({ bench }) => {
    const { directory, filename } = freshDatabase()
    const rowsPerWriter = 200
    let round = 0
    let last: ScenarioResult | undefined
    let totalBusy = 0
    await bench("4 writers (4×200 commits) + 4 readers", async () => {
      last = await runScenario(filename, 4, 4, rowsPerWriter, 5_000, 1_000 * round++)
      totalBusy += last.writers.reduce((total, report) => total + report.busy, 0)
    }).run({ iterations: 3, warmupIterations: 0, time: 0, warmupTime: 0 })
    summarize("4 writers + 4 readers (busy_timeout 5000)", rowsPerWriter, last!)
    verifyCommitted(
      filename,
      Array.from({ length: round }, (_, r) => [0, 1, 2, 3].map((w) => 1_000 * r + w)).flat(),
      rowsPerWriter
    )
    for (const reader of last!.readers) {
      expect(reader.regressions).toBe(0)
      expect(reader.inconsistent).toBe(0)
    }
    // With a busy timeout longer than any commit, SQLite's own wait absorbs
    // every collision: no writer saw SQLITE_BUSY.
    expect(totalBusy).toBe(0)
    expect(openHandles(filename)).toBe(0)
    rmSync(directory, { recursive: true, force: true })
  })

  test("4 writers with busy_timeout 0 contend with SQLITE_BUSY and still commit everything", async () => {
    const { directory, filename } = freshDatabase()
    const rowsPerWriter = 200
    const result = await runScenario(filename, 4, 2, rowsPerWriter, 0, 0)
    summarize("4 writers + 2 readers (busy_timeout 0, application retry)", rowsPerWriter, result)
    verifyCommitted(filename, [0, 1, 2, 3], rowsPerWriter)
    for (const reader of result.readers) expect(reader.regressions).toBe(0)
    expect(openHandles(filename)).toBe(0)
    rmSync(directory, { recursive: true, force: true })
  })

  test("SQLITE_BUSY is immediate at busy_timeout 0 and waited out within the timeout", async () => {
    const { directory, filename } = freshDatabase()
    const holdMs = 150
    const holder = new DatabaseSync(filename)
    const outcomes: Array<{ readonly timeout: number; readonly report: ProbeReport }> = []
    try {
      for (const timeout of [0, 2_000]) {
        holder.exec("BEGIN IMMEDIATE")
        holder.exec(`INSERT INTO items (writer, n, payload) VALUES (${9_000 + timeout}, 0, 'held')`)
        const probe = spawnWorker<ProbeReport>({
          filename,
          role: "busy-probe",
          writer: 8_000 + timeout,
          busyTimeout: timeout,
          stop: new SharedArrayBuffer(4)
        })
        await new Promise((resolve) => setTimeout(resolve, holdMs))
        holder.exec("COMMIT")
        outcomes.push({ timeout, report: await probe })
      }
    } finally {
      holder.close()
    }
    console.log(
      "\nbusy timeout against a write lock held " + holdMs + "ms\n" +
        outcomes.map(({ report, timeout }) =>
          `  busy_timeout=${timeout}: ${report.outcome} after ${report.waitedMs.toFixed(1)}ms`
        ).join("\n")
    )
    expect(outcomes[0]!.report.outcome).toBe("busy")
    expect(outcomes[0]!.report.waitedMs).toBeLessThan(holdMs)
    expect(outcomes[1]!.report.outcome).toBe("committed")
    // It waited for the holder, and not for its whole timeout.
    expect(outcomes[1]!.report.waitedMs).toBeLessThan(2_000)
    const db = new DatabaseSync(filename, { readOnly: true })
    try {
      const committed = db.prepare("SELECT COUNT(*) AS c FROM items WHERE writer >= 8000").get() as { c: number }
      // Both holder rows and the patient probe's row; the refused probe wrote nothing.
      expect(committed.c).toBe(3)
    } finally {
      db.close()
    }
    expect(openHandles(filename)).toBe(0)
    rmSync(directory, { recursive: true, force: true })
  })

  test("WAL growth, PASSIVE vs TRUNCATE checkpoint latency", async ({ bench }) => {
    const { directory, filename } = freshDatabase()
    const writer = new DatabaseSync(filename)
    const reader = new DatabaseSync(filename)
    try {
      writer.exec("PRAGMA wal_autocheckpoint = 0")
      const insert = writer.prepare("INSERT INTO items (writer, n, payload) VALUES (?, ?, ?)")
      const payload = "y".repeat(1_024)
      let next = 0
      const writeBatch = (count: number) => {
        writer.exec("BEGIN")
        for (let index = 0; index < count; index++) insert.run(7, next++, payload)
        writer.exec("COMMIT")
      }
      writer.exec("PRAGMA wal_checkpoint(TRUNCATE)")
      expect(walBytes(filename)).toBe(0)

      // Growth: the WAL only grows while nothing checkpoints it.
      const growth: Array<number> = []
      for (let step = 0; step < 4; step++) {
        writeBatch(500)
        growth.push(walBytes(filename))
      }
      for (let step = 1; step < growth.length; step++) expect(growth[step]!).toBeGreaterThan(growth[step - 1]!)
      // About 1 KiB of payload per row plus page overhead: at least that much WAL.
      expect(growth.at(-1)!).toBeGreaterThan(2_000 * 1_024)

      // A pinned reader's snapshot stops PASSIVE short of the WAL's end.
      reader.exec("BEGIN")
      const pinned = reader.prepare("SELECT COUNT(*) AS c FROM items").get() as { c: number }
      writeBatch(200)
      const passive = writer.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as {
        busy: number
        log: number
        checkpointed: number
      }
      expect(passive.busy).toBe(0)
      expect(passive.checkpointed).toBeLessThan(passive.log)
      // The reader still sees its snapshot, not the 200 rows committed after it.
      expect((reader.prepare("SELECT COUNT(*) AS c FROM items").get() as { c: number }).c).toBe(pinned.c)
      reader.exec("COMMIT")
      const sizeBeforeTruncate = walBytes(filename)
      const truncated = writer.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as {
        busy: number
        log: number
        checkpointed: number
      }
      expect(truncated).toEqual({ busy: 0, log: 0, checkpointed: 0 })
      expect(walBytes(filename)).toBe(0)
      expect(sizeBeforeTruncate).toBeGreaterThan(0)

      // Latency: each sample checkpoints 200 freshly committed rows.
      const walBeforeCheckpoint: Array<number> = []
      const passiveResult = await bench("PRAGMA wal_checkpoint(PASSIVE) after 200 rows", {
        beforeEach: () => {
          writeBatch(200)
          walBeforeCheckpoint.push(walBytes(filename))
        }
      }, () => {
        const row = writer.prepare("PRAGMA wal_checkpoint(PASSIVE)").get() as { log: number; checkpointed: number }
        if (row.checkpointed !== row.log) throw new Error("PASSIVE left frames behind with no reader")
      }).run({ iterations: 30, warmupIterations: 2, time: 0, warmupTime: 0 })
      // PASSIVE copies frames back but never shrinks the file.
      const walAfterPassive = walBytes(filename)
      expect(walAfterPassive).toBeGreaterThan(0)
      const truncateResult = await bench("PRAGMA wal_checkpoint(TRUNCATE) after 200 rows", {
        beforeEach: () => writeBatch(200)
      }, () => {
        writer.exec("PRAGMA wal_checkpoint(TRUNCATE)")
        if (walBytes(filename) !== 0) throw new Error("TRUNCATE left a non-empty WAL")
      }).run({ iterations: 30, warmupIterations: 2, time: 0, warmupTime: 0 })

      console.log(
        "\nWAL growth (auto-checkpoint off, 500 × 1 KiB rows per step): " +
          growth.map((bytes) => `${(bytes / 1_024).toFixed(0)}KiB`).join(" → ") +
          `\n  PASSIVE with pinned reader: ${passive.checkpointed}/${passive.log} frames` +
          `\n  PASSIVE  p50=${passiveResult.latency.p50.toFixed(3)}ms p99=${
            passiveResult.latency.p99.toFixed(3)
          }ms (WAL stays ${(walAfterPassive / 1_024).toFixed(0)}KiB)` +
          `\n  TRUNCATE p50=${truncateResult.latency.p50.toFixed(3)}ms p99=${
            truncateResult.latency.p99.toFixed(3)
          }ms (WAL reset to 0 bytes)`
      )
      // Checkpointing 200 rows is a bounded copy, far under a second.
      expect(passiveResult.latency.p50).toBeLessThan(250)
      expect(truncateResult.latency.p50).toBeLessThan(250)

      const total = writer.prepare("SELECT COUNT(*) AS c FROM items WHERE writer = 7").get() as { c: number }
      expect(total.c).toBe(next)
    } finally {
      reader.close()
      writer.close()
    }
    expect(openHandles(filename)).toBe(0)
    rmSync(directory, { recursive: true, force: true })
  })

  test("NodeDatabase + DurableWriter: 4 writer clients and 4 reader clients interleaved", async ({ bench }) => {
    const { directory, filename } = freshDatabase()
    const rowsPerWriter = 100
    let round = 0
    const result = await bench("4 DurableWriter clients × 100 writes + 4 readers", async () => {
      const base = 100 * ++round
      await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
        const client = Effect.map(
          Layer.build(Layer.provideMerge(DurableWriter.layer(), NodeDatabase.layer({ filename }))),
          (context) => ({
            sql: Context.get(context, SqlClient.SqlClient),
            writer: Context.get(context, DurableWriter.DurableWriter)
          })
        )
        const writers = yield* Effect.all(Array.from({ length: 4 }, () => client))
        const readers = yield* Effect.all(Array.from({ length: 4 }, () => client))
        let done = false
        let regressions = 0
        const readLoop = (reader: (typeof readers)[number]) =>
          Effect.gen(function*() {
            let last = -1
            while (!done) {
              const rows = yield* reader.sql<{ readonly c: number }>`SELECT COUNT(*) AS c FROM items`
              const count = Number(rows[0]!.c)
              if (count < last) regressions++
              last = count
              yield* Effect.yieldNow
            }
          })
        const writeLoop = (index: number) =>
          Effect.forEach(
            Array.from({ length: rowsPerWriter }, (_, n) => n),
            (n) =>
              writers[index]!.writer.write(
                writers[index]!.sql`INSERT INTO items (writer, n, payload) VALUES (${base + index}, ${n}, ${"z"})`
              ),
            { discard: true }
          )
        const readerFibers = yield* Effect.forkChild(Effect.all(readers.map(readLoop), { concurrency: "unbounded" }))
        yield* Effect.all([0, 1, 2, 3].map(writeLoop), { concurrency: "unbounded" })
        done = true
        yield* Fiber.join(readerFibers)
        if (regressions !== 0) throw new Error(`a reader saw the count go backwards ${regressions} times`)
      })))
    }).run({ iterations: 5, warmupIterations: 1, time: 0, warmupTime: 0 })
    const writes = 4 * rowsPerWriter
    console.log(
      `\nNodeDatabase + DurableWriter (4 writers × ${rowsPerWriter}, 4 readers)\n` +
        `  round p50=${result.latency.p50.toFixed(1)}ms p99=${result.latency.p99.toFixed(1)}ms = ${
          (writes / (result.latency.p50 / 1_000)).toFixed(0)
        } durable writes/s`
    )
    verifyCommitted(
      filename,
      Array.from({ length: round }, (_, r) => [0, 1, 2, 3].map((w) => 100 * (r + 1) + w)).flat(),
      rowsPerWriter
    )
    // Every client the scopes opened was closed with them.
    expect(openHandles(filename)).toBe(0)
    rmSync(directory, { recursive: true, force: true })
  })
})
