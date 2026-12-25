import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as DisasterRecovery from "@smthrs/engine-store/DisasterRecovery"
import * as EngineMigrations from "@smthrs/engine-store/Migrations"
import { Journal, type JournalEvent, SqlJournal } from "@smthrs/journal"
import { Effect, Layer } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import { describe, expect, test } from "vitest"
import * as DurableWriter from "../../../packages/smithers/flows/database/src/DurableWriter.ts"
import * as Migrations from "../../../packages/smithers/flows/database/src/Migrations.ts"
import * as NodeDatabase from "../../../packages/smithers/flows/database/src/node/NodeDatabase.ts"
import * as StoreTimeline from "../src/StoreTimeline.ts"
import { Timeline } from "../src/Timeline.ts"
import { digest, fresh, integrity, run, script } from "./harness.ts"
import { append, link, store } from "./host.ts"

interface Link {
  readonly rev: number
  readonly writer: string
  readonly body: string
  readonly hash: string
}

/** Recomputes the hash chain; answers its length, or throws at the first bad link. */
const verifyChain = (db: DatabaseSync): number => {
  let hash = ""
  let rev = 0
  for (const row of db.prepare("SELECT * FROM links ORDER BY rev").iterate() as Iterable<unknown> as Iterable<Link>) {
    hash = link(hash, row.writer, row.body)
    if (row.rev !== ++rev || row.hash !== hash) throw new Error(`link ${rev} is broken`)
  }
  return rev
}

const provided = <A, E>(
  layer: Layer.Layer<never, unknown> | Layer.Layer<DurableWriter.DurableWriter | SqlClient.SqlClient, unknown>,
  effect: Effect.Effect<A, E, DurableWriter.DurableWriter | SqlClient.SqlClient | StoreTimeline.StoreTimeline>
) => Effect.runPromise(Effect.scoped(Effect.provide(effect, layer as never)) as Effect.Effect<A, E>)

describe("beside the real DurableWriter", () => {
  test("four writer processes, one killed, and a follower killed twice: no commit is missing or wrong", async () => {
    const directory = fresh("processes")
    const file = join(directory, "store.db")
    const archive = join(directory, "archive")
    const killed: Array<number> = []
    await provided(
      store(file, "async", archive, 5) as never,
      Effect.gen(function*() {
        const timeline = yield* StoreTimeline.StoreTimeline
        yield* append("main", 0)
        const writers = ["a", "b", "c", "d"].map((name) => run(script("./host.ts"), [file, name, "80", "plain"]))
        const started = () => writers.reduce((total, writer) => total + writer.output().split("\n").length - 1, 0)
        for (const threshold of [60, 140]) {
          while (started() < threshold) yield* Effect.promise(() => sleep(2))
          killed.push(timeline.pid()!)
          process.kill(timeline.pid()!, "SIGKILL")
          if (threshold === 60) writers[0]!.child.kill("SIGKILL")
        }
        const exits = yield* Effect.promise(() => Promise.all(writers.map((writer) => writer.exit)))
        expect(exits.map((exit) => exit.code)).toEqual([null, 0, 0, 0])
        yield* timeline.sync
        expect(timeline.pid()).not.toBe(killed[1])
      })
    )
    expect(new Set(killed).size).toBe(2)
    const timeline = new Timeline(archive)
    const lengths = timeline.commits.map((commit) => {
      const view = timeline.open(commit.seq)
      const length = verifyChain(view.database)
      view.close()
      return { gap: commit.gap, length }
    })
    // Each commit adds exactly one link to the one before it, unless a gap says otherwise.
    let previous = 0
    for (const { gap, length } of lengths) {
      if (!gap) expect(length).toBe(previous + 1)
      previous = length
    }
    const live = new DatabaseSync(file, { readOnly: true })
    const last = timeline.open("latest")
    expect(digest(last.database)).toBe(digest(live))
    expect(integrity(last.database)).toBe("ok")
    expect(previous).toBeGreaterThan(240)
    last.close()
    live.close()
  }, 60_000)

  /** Kills the follower and its host while writes are flowing, then reads the archive alone. */
  const loseTheMachine = async (mode: "acked" | "async") => {
    const directory = fresh(mode)
    const archive = join(directory, "archive")
    const host = run(script("./host.ts"), [join(directory, "store.db"), "w", "100000", mode, archive, "250"])
    while (host.output().split("\n").length < 200) await sleep(1)
    process.kill(Number(/^follower (\d+)/.exec(host.output())![1]), "SIGKILL")
    host.child.kill("SIGKILL")
    await host.exit
    const acknowledged = Number(host.output().split("\n").at(-2))
    const view = new Timeline(archive).open("latest")
    const archived = verifyChain(view.database)
    view.close()
    return { acknowledged, archived }
  }

  test("an acknowledged write is in the archive even when the machine dies at once", async () => {
    const { acknowledged, archived } = await loseTheMachine("acked")
    expect(acknowledged).toBeGreaterThan(100)
    expect(archived).toBeGreaterThanOrEqual(acknowledged)
  }, 30_000)

  test("control: without acknowledgement the last poll's writes are lost", async () => {
    const { acknowledged, archived } = await loseTheMachine("async")
    expect(archived).toBeLessThan(acknowledged)
  }, 30_000)
})

describe("going back", () => {
  test("undoes an upgrade that dropped data, without anyone having taken a backup", async () => {
    const directory = fresh("upgrade")
    const file = join(directory, "store.db")
    const migration = (body: (sql: SqlClient.SqlClient) => Effect.Effect<unknown, unknown>) =>
      Effect.asVoid(Effect.flatMap(SqlClient.SqlClient, body))
    const first = {
      "0001_initial": migration((sql) => sql`CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL)`)
    }
    const second = {
      ...first,
      "0002_shorten": migration((sql) =>
        Effect.gen(function*() {
          yield* sql`CREATE TABLE next (id INTEGER PRIMARY KEY, title TEXT NOT NULL)`
          yield* sql`INSERT INTO next SELECT id, substr(body, 1, 4) FROM notes`
          yield* sql`DROP TABLE notes`
          yield* sql`ALTER TABLE next RENAME TO notes`
        })
      )
    }
    const release = (filename: string, migrations: Migrations.MigrationSet["migrations"]) =>
      Layer.provideMerge(
        Migrations.layer([{ namespace: "app", idOffset: 0, migrations }]),
        Layer.provideMerge(DurableWriter.layer(), NodeDatabase.layer({ filename }))
      )
    const insert = (body: string) =>
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const writer = yield* DurableWriter.DurableWriter
        yield* writer.write(sql`INSERT INTO notes (body) VALUES (${body})`)
        return yield* sql<{ body: string }>`SELECT body FROM notes ORDER BY id`
      })
    await provided(release(file, first), insert("the plan"))
    const archive = join(directory, "archive")
    await provided(
      Layer.provideMerge(StoreTimeline.layer({ filename: file, directory: archive }), release(file, first)) as never,
      Effect.gen(function*() {
        yield* insert("the result")
        yield* (yield* StoreTimeline.StoreTimeline).sync
        yield* Migrations.run([{ namespace: "app", idOffset: 0, migrations: second }])
        yield* (yield* StoreTimeline.StoreTimeline).sync
      })
    )
    // Today: the old release opens the upgraded file without a word, and its first write fails.
    await expect(provided(release(file, first), insert("again"))).rejects.toMatchObject({ code: "unknown" })
    const target = join(directory, "before.db")
    new Timeline(archive).restore("before-schema-change", target)
    expect(await provided(release(target, first), insert("again"))).toEqual([
      { body: "the plan" },
      { body: "the result" },
      { body: "again" }
    ])
  })

  test("any commit of an engine store comes back through DisasterRecovery's own verify, restore and fence", async () => {
    const directory = fresh("engine")
    const file = join(directory, "engine.db")
    const archive = join(directory, "archive")
    const engine = Layer.provideMerge(
      EngineMigrations.layer,
      Layer.provideMerge(DurableWriter.layer(), NodeDatabase.layer({ filename: file }))
    )
    const journal = SqlJournal.layer({ capacity: 64, overflow: "reject" })
    const followed = Layer.provideMerge(StoreTimeline.layer({ filename: file, directory: archive }), engine)
    const middle = await provided(
      Layer.provideMerge(journal, followed) as never,
      Effect.gen(function*() {
        const sql = yield* SqlClient.SqlClient
        const events = yield* Effect.service(Journal.Journal)
        const timeline = yield* StoreTimeline.StoreTimeline
        yield* sql`INSERT INTO flows_runs (run_id, status, created_at_ms, started_at_ms, owner_host_id, owner_pid,
          owner_nonce, heartbeat_at_ms, state_json) VALUES ('run-1', 'running', 0, 0, 'lost-host', 7, 'n', 10, '{}')`
        const emit = (step: number) =>
          events.emitDurableUnfenced({
            runId: "run-1" as JournalEvent.RunId,
            sourceId: "engine" as JournalEvent.SourceId,
            eventType: "step.finished",
            payload: { step, output: "x".repeat(200) }
          })
        for (let step = 0; step < 10; step++) yield* emit(step)
        const seq = yield* timeline.sync
        for (let step = 10; step < 20; step++) yield* emit(step)
        yield* sql`DELETE FROM flows_runs`
        yield* timeline.sync
        return seq
      }) as never
    ) as number
    const backupDirectory = join(directory, "backup")
    new Timeline(archive).backup(middle, backupDirectory)
    const restored = await Effect.runPromise(
      Effect.gen(function*() {
        yield* DisasterRecovery.verify(backupDirectory)
        return yield* DisasterRecovery.restoreAndFence({
          backupDirectory,
          targetDirectory: join(directory, "restored"),
          databaseLayer: (filename) => Layer.provideMerge(DurableWriter.layer(), NodeDatabase.layer({ filename })) as never
        })
      }).pipe(Effect.provide(NodeFileSystem.layer)) as Effect.Effect<DisasterRecovery.FencedRestoredStore>
    )
    expect(restored.fence).toEqual({ clearedClaims: 0, suspendedRuns: 1 })
    const db = new DatabaseSync(restored.databaseFile, { readOnly: true })
    expect(db.prepare("SELECT count(*) AS n FROM flows_journal_events").get()).toMatchObject({ n: 10 })
    expect(db.prepare("SELECT status, owner_host_id FROM flows_runs").get()).toMatchObject({
      status: "suspended",
      owner_host_id: null
    })
    db.close()
  })
})
