/**
 * A durable host for situations on one SQLite file. The log of what arrived is
 * the only state: a restart, a new situation and a backtest all read it.
 *
 * An event and the starts it causes are one transaction, so a crash loses
 * neither or both. Starts are handed out at least once under a stable
 * idempotency key, the contract `Scheduler.RunnerService.start` already asks
 * of a runner.
 *
 * This is the experiment's host, on `node:sqlite` directly. In the package it
 * would be a layer over `SqlClient`, asleep on the flow engine's durable timer
 * until `nextDue()`.
 */
import { DatabaseSync, type StatementSync } from "node:sqlite"
import { backtest, Engine, reach, type Row } from "./Engine.ts"
import type { NextBoundary } from "./Matcher.ts"
import type { Event, Situation, Start } from "./Situation.ts"

export interface HostOptions {
  readonly path: string
  readonly next: NextBoundary
  readonly now: () => number
  /**
   * How long deadlines wait after a restart, for senders to deliver what they
   * kept while the host was down. Longer than the senders' first retries.
   */
  readonly settle: number
}

/** What the package's `Runner.start` takes. */
export interface StartInput {
  readonly flowId: string
  readonly input: unknown
  readonly idempotencyKey: string
}

const schema = `
CREATE TABLE IF NOT EXISTS situation_log (
  seq INTEGER PRIMARY KEY,
  now INTEGER NOT NULL,
  clock INTEGER NOT NULL,
  kind TEXT NOT NULL,
  until INTEGER,
  event_id TEXT UNIQUE,
  type TEXT,
  at INTEGER,
  data TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS situations (
  id TEXT PRIMARY KEY,
  registered_at INTEGER NOT NULL,
  declaration TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS situation_starts (
  id TEXT PRIMARY KEY,
  situation TEXT NOT NULL,
  flow_id TEXT NOT NULL,
  key TEXT NOT NULL,
  at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  evidence TEXT NOT NULL,
  run_id TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS situation_starts_pending ON situation_starts (started_at) WHERE run_id IS NULL;
`

interface LogRow {
  readonly now: number
  readonly kind: Row["kind"]
  readonly until: number | null
  readonly event_id: string | null
  readonly type: string | null
  readonly at: number | null
  readonly data: string | null
}

const toRow = (row: LogRow): Row => {
  switch (row.kind) {
    case "event":
      return {
        kind: "event",
        now: row.now,
        event: { id: row.event_id!, type: row.type!, at: row.at!, data: JSON.parse(row.data!) }
      }
    case "resume":
      return { kind: "resume", now: row.now, until: row.until! }
    case "tick":
      return { kind: "tick", now: row.now }
  }
}

export class Host {
  private readonly db: DatabaseSync
  private readonly options: HostOptions
  private readonly append: StatementSync
  private readonly start: StatementSync
  private engine: Engine
  private started: Array<Start> = []
  private lastNow = 0

  private constructor(options: HostOptions) {
    this.options = options
    this.db = new DatabaseSync(options.path)
    // As `@smthrs/database` opens a file: a write-ahead log, flushed on commit.
    this.db.exec(`PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; ${schema}`)
    this.append = this.db.prepare(
      `INSERT INTO situation_log (now, clock, kind, until, event_id, type, at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING`
    )
    this.start = this.db.prepare(
      `INSERT INTO situation_starts (id, situation, flow_id, key, at, started_at, evidence)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING`
    )
    this.engine = this.rebuild()
  }

  static open(options: HostOptions): Host {
    const host = new Host(options)
    if (host.lastNow > 0) {
      const now = host.now()
      host.commit(() => {
        const row: Row = { kind: "resume", now, until: now + options.settle }
        host.engine.apply(row)
        host.append.run(now, host.engine.clock(), "resume", row.until, null, null, null, null)
      })
    }
    return host
  }

  close(): void {
    this.db.close()
  }

  situations(): Array<Situation> {
    return this.registered().map((one) => one.situation)
  }

  /**
   * Adds or replaces a situation. It already knows what the log holds, so two
   * failures from before it existed count towards the third; it starts nothing
   * for what was already over.
   */
  register(situation: Situation): void {
    const now = this.now()
    this.commit(() => {
      this.engine.advance(now)
      this.db.prepare(
        `INSERT INTO situations (id, registered_at, declaration) VALUES (?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET registered_at = excluded.registered_at, declaration = excluded.declaration`
      ).run(situation.id, now, JSON.stringify(situation))
      this.append.run(now, this.engine.clock(), "tick", null, null, null, null, null)
    })
    this.engine = this.rebuild()
  }

  /**
   * Records what happened and what it starts, durably, before it returns. An
   * event id seen before changes nothing, so a sender may deliver it again.
   */
  ingest(events: ReadonlyArray<Event>): { readonly recorded: number; readonly repeated: number } {
    let recorded = 0
    const now = this.now()
    this.commit(() => {
      this.engine.advance(now)
      for (const event of events) {
        if (!Number.isSafeInteger(event.at)) throw new RangeError(`event ${event.id}: at must be whole milliseconds`)
        const { changes } = this.append.run(
          now,
          this.engine.clock(),
          "event",
          null,
          event.id,
          event.type,
          event.at,
          JSON.stringify(event.data)
        )
        if (changes === 0) continue
        recorded++
        this.engine.ingest(event, now)
      }
    })
    return { recorded, repeated: events.length - recorded }
  }

  /** Acts on time alone. Call it at `nextDue()`; earlier or later changes nothing but the delay. */
  tick(): void {
    const now = this.now()
    this.engine.advance(now)
    if (this.started.length === 0) return
    this.commit(() => {
      this.append.run(now, this.engine.clock(), "tick", null, null, null, null, null)
    })
  }

  /** When to wake next, or `undefined` when only an event can matter. */
  nextDue(): number | undefined {
    return this.engine.nextDue()
  }

  /** Starts not yet accepted by a runner, oldest first. */
  pending(): Array<StartInput> {
    return this.starts("WHERE run_id IS NULL ORDER BY started_at, rowid").map((start) => ({
      flowId: start.flowId,
      input: { situation: start.situation, key: start.key, at: start.at, evidence: start.evidence },
      idempotencyKey: start.id
    }))
  }

  /** Hands every pending start to `run`, and records each run id it answers. */
  async dispatch(run: (input: StartInput) => Promise<string>): Promise<void> {
    const launched = this.db.prepare("UPDATE situation_starts SET run_id = ? WHERE id = ?")
    for (const input of this.pending()) launched.run(await run(input), input.idempotencyKey)
  }

  starts(clause = "ORDER BY started_at, rowid"): Array<Start & { readonly startedAt: number }> {
    return (this.db.prepare(`SELECT * FROM situation_starts ${clause}`).all() as unknown as Array<{
      id: string
      situation: string
      flow_id: string
      key: string
      at: number
      started_at: number
      evidence: string
    }>).map((row) => ({
      id: row.id,
      situation: row.situation,
      flowId: row.flow_id,
      key: row.key,
      at: row.at,
      startedAt: row.started_at,
      evidence: JSON.parse(row.evidence)
    }))
  }

  /** The recorded log, oldest first, from the first row at or after `since`. */
  *log(since = Number.NEGATIVE_INFINITY): Generator<Row> {
    const read = this.db.prepare(
      "SELECT now, kind, until, event_id, type, at, data FROM situation_log WHERE seq >= ? ORDER BY seq"
    )
    for (const row of read.iterate(this.firstSince(since))) yield toRow(row as unknown as LogRow)
  }

  /** What `situations` would have started over the recorded log. Reads only. */
  backtest(
    situations: ReadonlyArray<Situation>,
    window: { readonly since?: number; readonly until?: number } = {}
  ): Array<Start> {
    const first = this.db.prepare("SELECT now FROM situation_log ORDER BY seq LIMIT 1").get()?.["now"] as
      | number
      | undefined
    return backtest(situations, this.log(window.since), {
      next: this.options.next,
      since: window.since ?? first ?? this.now(),
      until: window.until ?? this.now()
    })
  }

  private now(): number {
    // A clock that steps back would put the log out of order.
    return this.lastNow = Math.max(this.lastNow, Math.floor(this.options.now()))
  }

  private registered(): Array<{ readonly situation: Situation; readonly since: number }> {
    return this.db.prepare("SELECT registered_at, declaration FROM situations ORDER BY id").all().map((row) => ({
      since: row["registered_at"] as number,
      situation: JSON.parse(row["declaration"] as string) as Situation
    }))
  }

  /** The engine as the log leaves it, read from as far back as any situation can remember. */
  private rebuild(): Engine {
    const { next } = this.options
    const registered = this.registered()
    const situations = registered.map((one) => one.situation)
    const last = this.db.prepare("SELECT now, clock FROM situation_log ORDER BY seq DESC LIMIT 1").get() as
      | { readonly now: number; readonly clock: number }
      | undefined
    let live = false
    const engine = new Engine(situations, {
      next,
      // Boundaries long decided need not be walked again.
      since: (situation) =>
        Math.max(
          registered.find((one) => one.situation === situation)!.since,
          last === undefined ? 0 : last.clock - reach([situation], next)
        ),
      onStart: (start) => {
        if (live) this.started.push(start)
      }
    })
    if (last !== undefined) {
      for (const row of this.log(last.clock - reach(situations, next))) engine.apply(row)
      this.lastNow = last.now
    }
    live = true
    return engine
  }

  /** The first row at or after `since`: `now` never goes back, so a binary search finds it. */
  private firstSince(since: number): number {
    const probe = this.db.prepare("SELECT seq, now FROM situation_log WHERE seq >= ? ORDER BY seq LIMIT 1")
    let low = 0
    let high = (this.db.prepare("SELECT max(seq) AS seq FROM situation_log").get()!["seq"] as number | null ?? 0) + 1
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      const row = probe.get(middle) as { readonly seq: number; readonly now: number } | undefined
      if (row !== undefined && row.now < since) low = row.seq + 1
      else high = middle
    }
    return low
  }

  /** Runs `write` and the starts it causes as one transaction. */
  private commit(write: () => void): void {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      write()
      for (const start of this.started) {
        const { at, evidence, flowId, id, key, situation } = start
        this.start.run(id, situation, flowId, key, at, this.lastNow, JSON.stringify(evidence))
      }
      this.db.exec("COMMIT")
      this.started = []
    } catch (error) {
      // The engine is ahead of what was written; the log says where it was.
      this.started = []
      if (this.db.isTransaction) this.db.exec("ROLLBACK")
      this.engine = this.rebuild()
      throw error
    }
  }
}
