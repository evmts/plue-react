/** What the tests, the benchmark and the demo share: the two journals over one file, and ways to look at the file. */

import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import * as SqlClient from "effect/sql/SqlClient"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import {
  Consensus,
  Journal,
  type JournalEvent,
  Migrations,
  type OwnerId,
  SqlConsensus,
  SqlJournal
} from "../../../packages/smithers/flows/journal/src/index.ts"
import * as PackedHistory from "../src/PackedHistory.ts"
import * as PackedJournal from "../src/PackedJournal.ts"
import type { Event } from "./workload.ts"

export const always = Number.MAX_SAFE_INTEGER

export const freshDirectory = (): string => mkdtempSync(join(tmpdir(), "port-4406-"))

/** The current package over one file. */
export const current = (filename: string) =>
  SqlJournal.layer({ capacity: 4_096, overflow: "reject" }).pipe(
    Layer.provideMerge(SqlConsensus.layer),
    Layer.provideMerge(Migrations.layer),
    Layer.provideMerge(DurableWriter.layer()),
    Layer.provideMerge(NodeDatabase.layer({ filename }))
  )

/** The same journal, with packed runs behind it. */
export const packed = (filename: string, history = PackedHistory.layer) =>
  PackedJournal.layer.pipe(Layer.provideMerge(history), Layer.provideMerge(current(filename)))

/** Runs an effect without the journal's log lines, which report the losses these scripts provoke on purpose. */
export const run = <A, E>(effect: Effect.Effect<A, E>): Promise<A> =>
  Effect.runPromise(Effect.provideService(effect, References.MinimumLogLevel, "None"))

/** Runs an effect on a wall clock the caller controls. */
export const clocked = <A, E, R>(now: () => number, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Clock.Clock, (real) =>
    Effect.provideService(
      effect,
      Clock.Clock,
      Object.assign(Object.create(real) as Clock.Clock, {
        currentTimeMillisUnsafe: now,
        currentTimeMillis: Effect.sync(now)
      })
    ))

/** Records events through the current package, at the times the workload gives them. */
export const load = (filename: string, events: Iterable<Event>) => {
  let now = 0
  const record = Effect.gen(function*() {
    const journal = yield* Journal.Journal
    let count = 0
    for (const { at, ...input } of events) {
      now = at
      yield* journal.emitLossy(input as JournalEvent.Input)
      if (++count % 2_000 === 0) yield* journal.flush
    }
    yield* journal.flush
    return count
  })
  return clocked(() => now, record.pipe(Effect.provide(current(filename)), Effect.scoped))
}

export const ownerOf = (name: string): OwnerId.OwnerId => ({ hostId: "synthetic-host", pid: 1, nonce: name })

/** Makes `owner` the run's owner, whoever held it before. */
export const own = (runId: string, owner: OwnerId.OwnerId) =>
  Effect.gen(function*() {
    const consensus = yield* Consensus.Consensus
    const sql = yield* SqlClient.SqlClient
    yield* sql`DELETE FROM flows_consensus_leases WHERE run_id = ${runId}`
    const now = yield* Clock.currentTimeMillis
    const claim = yield* consensus.claim(runId as JournalEvent.RunId, owner, now)
    yield* consensus.activate(
      runId as JournalEvent.RunId,
      owner,
      (claim as { claimedAtMs?: number }).claimedAtMs ?? now,
      now
    )
  })

/** What the current package offers for the same job: checkpoint each run at its tail and compact below it. */
export const compactAll = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const journal = yield* Journal.Journal
  const runs = yield* sql<{ readonly runId: JournalEvent.RunId; readonly tail: JournalEvent.Seq }>`
    SELECT run_id AS "runId", MAX(seq) AS tail FROM flows_journal_events GROUP BY run_id`
  const owner = ownerOf("compactor")
  let deleted = 0
  for (const { runId, tail } of runs) {
    yield* own(runId, owner)
    yield* journal.checkpoint({ runId, seq: tail, state: null }, owner)
    deleted += (yield* journal.compact({ runId }, owner)).deleted
  }
  return deleted
})

/** A run's history, whole unless `from` is given, read a page at a time as a consumer would. */
export const history = (runId: string, from?: number) =>
  Effect.gen(function*() {
    const journal = yield* Journal.Journal
    const all: Array<JournalEvent.Entry> = []
    for (;;) {
      const after = all.at(-1)?.seq ?? from as JournalEvent.Seq | undefined
      const page = yield* journal.entries({
        runId: runId as JournalEvent.RunId,
        limit: 500,
        ...(after === undefined ? {} : { after })
      })
      all.push(...page.entries)
      if (!page.hasMore) return all
    }
  })

export const inspect = <A>(filename: string, read: (database: DatabaseSync) => A): A => {
  const database = new DatabaseSync(filename)
  try {
    return read(database)
  } finally {
    database.close()
  }
}

/** Every live row, exactly as stored. */
export const liveRows = (filename: string): ReadonlyArray<string> =>
  inspect(
    filename,
    (database) =>
      database.prepare("SELECT * FROM flows_journal_events ORDER BY run_id, seq").all().map((row) =>
        JSON.stringify(row)
      )
  )

export const copy = (from: string, to: string): string => {
  inspect(from, (database) => database.prepare("VACUUM INTO ?").run(to))
  return to
}
