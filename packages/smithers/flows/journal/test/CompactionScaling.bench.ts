/**
 * Scaling of the durable journal's write → checkpoint → compact → reopen and
 * replay cycle on a real on-disk SQLite file, at 128, 512 and 2,048 entries.
 *
 * Each size runs the production stack (`NodeDatabase`, `DurableWriter`,
 * migrations, `SqlJournal`) over its own temporary file, with a counter on the
 * SQL client so the statement budget is deterministic rather than timed:
 *
 * - `emitDurable` (the fenced channel) issues the same statements per entry at
 *   every size, so its cost per entry stays flat.
 * - `compact` retains each retired entry's identity (one dedup INSERT per
 *   entry, read in pages of 256) and then truncates with one ranged DELETE, so
 *   its statement count is exactly `deleted + pages + 6`: linear in what it
 *   retires, with no hidden per-entry reads beyond the pages.
 * - Exactly the entries below the checkpoint are deleted; reopening the file
 *   finds the checkpoint, replays every surviving entry in order without a
 *   gap, refuses a read from below the floor as `compacted`, and allocates the
 *   next sequence after the last one ever written.
 * - The WAL stays bounded and a TRUNCATE checkpoint empties it.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false test/CompactionScaling.bench.ts`.
 */
import { layer as writerLayer } from "@smthrs/database/DurableWriter"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Scope from "effect/Scope"
import * as SqlClient from "effect/sql/SqlClient"
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "vitest"
import { Journal, type Service } from "../src/Journal.ts"
import { Input, type RunId, type Seq, type SourceId, type SourceSeq } from "../src/JournalEvent.ts"
import * as Migrations from "../src/Migrations.ts"
import type { OwnerId } from "../src/OwnerId.ts"
import * as SqlJournal from "../src/SqlJournal.ts"
import * as Leases from "./fixtures/leases.ts"

const sizes = [128, 512, 2_048] as const
const run = "compaction-scaling" as RunId
const source = "producer" as SourceId
const owner: OwnerId = { hostId: "bench-host", pid: 4242, nonce: "bench-nonce" }
const options: SqlJournal.SqlJournalOptions = { capacity: 64, overflow: "reject" }
const pageLimit = 256

const created: Array<string> = []
afterAll(() => {
  for (const directory of created) rmSync(directory, { recursive: true, force: true })
  for (const directory of created) expect(existsSync(directory)).toBe(false)
})

const input = (sequence: number): Input =>
  new Input({
    runId: run,
    sourceId: source,
    sourceSeq: sequence as SourceSeq,
    eventType: "step.completed",
    payload: { stepId: `step-${sequence}`, status: "ok", durationMs: 10 + (sequence % 50) }
  }, { disableChecks: true })

/** Counts every SQL statement built through the client beneath the writer and the journal. */
const counted = (counter: { statements: number }, filename: string) =>
  Layer.effect(
    SqlClient.SqlClient,
    Effect.map(Effect.service(SqlClient.SqlClient), (base) =>
      new Proxy(base, {
        apply(target, thisArgument, argumentsList) {
          counter.statements++
          return Reflect.apply(target, thisArgument, argumentsList)
        }
      }))
  ).pipe(Layer.provide(NodeDatabase.layer({ filename })))

const migrated = (counter: { statements: number }, filename: string) =>
  Layer.provideMerge(Migrations.layer, Layer.provideMerge(writerLayer(), counted(counter, filename)))

/** Opens one journal connection on `filename` in a fresh scope the caller closes. */
const open = async (counter: { statements: number }, filename: string) => {
  const scope = Effect.runSync(Scope.make())
  const context = await Effect.runPromise(
    Layer.buildWithScope(Layer.provideMerge(SqlJournal.layer(options), migrated(counter, filename)), scope)
  )
  return {
    journal: Context.get(context, Journal) as Service,
    sql: Context.get(context, SqlClient.SqlClient),
    close: () => Effect.runPromise(Scope.close(scope, Exit.void))
  }
}

const timed = async <A>(body: () => Promise<A>): Promise<readonly [A, number]> => {
  const start = performance.now()
  const value = await body()
  return [value, performance.now() - start] as const
}

const walBytes = (filename: string) => statSync(`${filename}-wal`, { throwIfNoEntry: false })?.size ?? 0

/** Replays everything after the checkpoint, page by page, from a freshly opened connection. */
const replay = (journal: Service, after: Seq) =>
  Effect.runPromise(Effect.gen(function*() {
    const checkpoint = yield* journal.latestCheckpoint(run)
    const seqs: Array<number> = []
    let cursor = after
    for (;;) {
      const page = yield* journal.entries({ runId: run, after: cursor, limit: pageLimit })
      for (const entry of page.entries) seqs.push(entry.seq)
      if (!page.hasMore || page.entries.length === 0) break
      cursor = page.entries.at(-1)!.seq
    }
    return { checkpoint, seqs }
  }))

interface Row {
  readonly size: number
  readonly emitUs: number
  readonly statementsPerEmit: number
  readonly checkpointMs: number
  readonly compactMs: number
  readonly compactStatements: number
  readonly deleted: number
  readonly reopenReplayP50Ms: number
  readonly reopenReplayP99Ms: number
  readonly replayed: number
  readonly walKiB: number
}

describe("@smthrs/journal SqlJournal compaction scaling (on-disk SQLite)", () => {
  test("emitDurable + checkpoint + compact + reopen-replay at 128, 512 and 2,048 entries", async ({ bench }) => {
    const rows: Array<Row> = []
    for (const size of sizes) {
      const directory = mkdtempSync(join(tmpdir(), "journal-compaction-scaling-"))
      created.push(directory)
      const filename = join(directory, "journal.sqlite")
      const counter = { statements: 0 }
      try {
        // The run's lease, so the fenced channel admits this owner.
        const claim = await open(counter, filename)
        await Effect.runPromise(Leases.hold(claim.sql, run, owner))
        await claim.close()

        const writer = await open(counter, filename)
        // Warm the connection (statement cache, producer floor) before counting.
        await Effect.runPromise(writer.journal.emitDurable(input(0), owner))
        counter.statements = 0
        const [, emitMs] = await timed(() =>
          Effect.runPromise(Effect.forEach(
            Array.from({ length: size - 1 }, (_, index) => index + 1),
            (index) =>
              Effect.tap(writer.journal.emitDurable(input(index), owner), (receipt) =>
                Effect.sync(() => {
                  if (receipt._tag !== "Accepted" || receipt.seq !== index) {
                    throw new Error(`entry ${index} was not accepted at its own sequence: ${JSON.stringify(receipt)}`)
                  }
                })),
            { discard: true }
          ))
        )
        const statementsPerEmit = counter.statements / (size - 1)

        // Checkpoint three quarters of the way in and compact everything below it.
        const checkpointSeq = Math.floor((size * 3) / 4) as Seq
        const [, checkpointMs] = await timed(() =>
          Effect.runPromise(
            writer.journal.checkpoint({ runId: run, seq: checkpointSeq, state: { applied: checkpointSeq + 1 } }, owner)
          )
        )
        counter.statements = 0
        const [compacted, compactMs] = await timed(() =>
          Effect.runPromise(writer.journal.compact({ runId: run }, owner))
        )
        const compactStatements = counter.statements
        expect(compacted).toEqual({ runId: run, checkpointSeq, deleted: checkpointSeq })
        const [{ surviving, low, high }] = await Effect.runPromise(writer.sql<{
          readonly surviving: number
          readonly low: number
          readonly high: number
        }>`
          SELECT COUNT(*) AS surviving, MIN(seq) AS low, MAX(seq) AS high
          FROM flows_journal_events WHERE run_id = ${run}
        `) as unknown as [{ readonly surviving: number; readonly low: number; readonly high: number }]
        expect({ surviving, low, high }).toEqual({
          surviving: size - checkpointSeq,
          low: checkpointSeq,
          high: size - 1
        })
        const wal = walBytes(filename)
        await writer.close()

        // Reopen-replay, measured repeatedly: each sample opens the file, finds
        // the checkpoint, pages through every survivor, and closes.
        let replayed = 0
        const reopen = await bench(`reopen + replay (${size} written, ${size - checkpointSeq} kept)`, async () => {
          const reader = await open(counter, filename)
          try {
            const { checkpoint, seqs } = await replay(reader.journal, checkpointSeq)
            const found = Option.getOrThrow(checkpoint)
            if (found.seq !== checkpointSeq || found.compactedAtMs === null) throw new Error("checkpoint lost")
            if (seqs.length !== size - 1 - checkpointSeq) throw new Error(`replayed ${seqs.length}`)
            for (let index = 0; index < seqs.length; index++) {
              if (seqs[index] !== checkpointSeq + 1 + index) throw new Error(`gap at ${index}`)
            }
            replayed = seqs.length
          } finally {
            await reader.close()
          }
        }).run({ iterations: size === 2_048 ? 12 : 20, warmupIterations: 2, time: 0, warmupTime: 0 })

        // After reopening: below the floor is `compacted`, and the next
        // sequence follows the last ever written, never a truncated one.
        const after = await open(counter, filename)
        try {
          const behind = await Effect.runPromise(Effect.flip(after.journal.entries({ runId: run, limit: 10 })))
          expect(behind.code).toBe("compacted")
          expect(behind.checkpointSeq).toBe(checkpointSeq)
          const next = await Effect.runPromise(after.journal.emitDurable(input(size), owner))
          expect(next).toEqual({ _tag: "Accepted", seq: size, sourceSeq: size })
          const duplicate = await Effect.runPromise(after.journal.emitDurable(input(1), owner))
          expect(duplicate._tag).toBe("Duplicate")
          await Effect.runPromise(after.sql`PRAGMA wal_checkpoint(TRUNCATE)`)
          expect(walBytes(filename)).toBe(0)
        } finally {
          await after.close()
        }

        rows.push({
          size,
          emitUs: (emitMs * 1_000) / (size - 1),
          statementsPerEmit,
          checkpointMs,
          compactMs,
          compactStatements,
          deleted: compacted.deleted,
          reopenReplayP50Ms: reopen.latency.p50,
          reopenReplayP99Ms: reopen.latency.p99,
          replayed,
          walKiB: wal / 1_024
        })
      } finally {
        rmSync(directory, { recursive: true, force: true })
      }
      expect(existsSync(directory)).toBe(false)
    }

    console.log(
      "\nSqlJournal compaction scaling (on-disk SQLite)\n" +
        rows.map((row) =>
          `  n=${String(row.size).padStart(5)}  emitDurable=${row.emitUs.toFixed(1)}µs (${
            row.statementsPerEmit.toFixed(2)
          } stmts)  checkpoint=${row.checkpointMs.toFixed(2)}ms  compact=${
            row.compactMs.toFixed(2)
          }ms (${row.compactStatements} stmts, ${row.deleted} deleted)  reopen+replay p50=${
            row.reopenReplayP50Ms.toFixed(2)
          }ms p99=${row.reopenReplayP99Ms.toFixed(2)}ms (${row.replayed} entries)  wal=${row.walKiB.toFixed(0)}KiB`
        ).join("\n")
    )
    const first = rows[0]!
    const last = rows.at(-1)!
    // Deterministic SQL budgets. A fenced emit is two statements at every size.
    for (const row of rows) expect(row.statementsPerEmit).toBe(2)
    // compact: fence guard, checkpoint read, doomed COUNT, the paged identity
    // reads (one per 256 plus the empty page that ends them), one dedup INSERT
    // per retired entry, then the ranged DELETE, the checkpoint DELETE and the
    // floor UPDATE.
    for (const row of rows) {
      const pages = Math.ceil(row.deleted / 256) + 1
      expect(row.compactStatements).toBe(row.deleted + pages + 6)
    }
    // Compaction time per retired entry: linear work, so it stays within a
    // small factor across 16× the entries.
    const compactPerEntry = rows.map((row) => (row.compactMs * 1_000) / row.deleted)
    console.log(
      `  compact per retired entry: ${compactPerEntry.map((us) => `${us.toFixed(1)}µs`).join(" → ")}`
    )
    expect(compactPerEntry.at(-1)! / compactPerEntry[0]!).toBeLessThan(8)
    // Per-entry emit cost stays flat (16× entries); generous for a loaded host.
    expect(last.emitUs / first.emitUs).toBeLessThan(4)
    // Replay is linear in survivors (16×), plus a constant open cost: never quadratic.
    expect(last.reopenReplayP50Ms / first.reopenReplayP50Ms).toBeLessThan(16 * 3)
    // The WAL is bounded by SQLite's auto-checkpoint, not by history length.
    for (const row of rows) expect(row.walKiB).toBeLessThan(16 * 1_024)
  })
})
