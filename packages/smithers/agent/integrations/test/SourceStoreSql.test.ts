import * as Dialect from "@smthrs/database/Dialect"
import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as DatabaseMigrations from "@smthrs/database/Migrations"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Effect, Layer, Option } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, it } from "vitest"
import { CursorStore, layerSql as cursorLayerSql } from "../src/core/CursorStore.ts"
import { integrationCursors } from "../src/core/IntegrationCursorMigration.ts"
import * as Migrations from "../src/core/Migrations.ts"
import { layerSql, SourceStore } from "../src/core/SourceStore.ts"
import { record, runWith, sqlLayer } from "./SourceStoreFixtures.ts"

const run = runWith(sqlLayer)

describe("SourceStore search contract", () => {
  it("searches case-insensitively within grants and keeps the newest matching record first", async () => {
    const found = await run(Effect.gen(function*() {
      const store = yield* SourceStore
      yield* store.apply([
        record({ externalId: "older", text: "Deploy Release", updatedAtMs: 1_000 }),
        record({ externalId: "newer", text: "release notes", updatedAtMs: 3_000 }),
        record({
          externalId: "other",
          text: "Release private",
          updatedAtMs: 4_000,
          access: { scope: "container", containerId: "c-private" },
          thread: { containerId: "c-private", threadId: null, parentId: null }
        }),
        record({ externalId: "unmatched", text: "lunch", updatedAtMs: 5_000 })
      ])
      return (yield* store.retrieve({
        allowed: [{ connectionId: "team-chat", containers: ["c-general"] }],
        query: "RELEASE",
        limit: 10
      })).map(({ externalId }) => externalId)
    }))
    expect(found).toEqual(["newer", "older"])
  })
})

it("explicit SQLite text search matches the selected SQL backend case-insensitively and treats wildcards literally", async () => {
  const search = Effect.gen(function*() {
    const store = yield* SourceStore
    yield* store.apply([
      record({ externalId: "older", text: "Deploy ReLeAsE 100%_ready", updatedAtMs: 1_000 }),
      record({ externalId: "newer", text: "release notes", updatedAtMs: 3_000 }),
      record({
        externalId: "private",
        text: "RELEASE 100%_ready",
        updatedAtMs: 4_000,
        access: { scope: "container", containerId: "c-private" },
        thread: { containerId: "c-private", threadId: null, parentId: null }
      }),
      record({ externalId: "unmatched", text: "lunch 100XXready", updatedAtMs: 5_000 }),
      record({ externalId: "deleted", text: "RELEASE 100%_ready", deleted: true, updatedAtMs: 6_000 })
    ])
    return yield* Effect.forEach(["RELEASE", "release", "100%_READY", "missing"], (query) =>
      Effect.map(
        store.retrieve({
          allowed: [{ connectionId: "team-chat", containers: ["c-general"] }],
          query,
          limit: 10
        }),
        (rows) => rows.map(({ externalId }) => externalId)
      ))
  })
  // This client stays SQLite even when the matrix selects PostgreSQL for TestDatabase.layer.
  const sqlite = Layer.orDie(Layer.provideMerge(
    layerSql,
    Layer.provideMerge(Migrations.layer, TestDatabase.sqliteLayer)
  ))
  const actualSqlite = await runWith(sqlite)(search)
  const selectedBackend = await run(search)
  const expected = [["newer", "older"], ["newer", "older"], ["older"], []]
  expect(actualSqlite).toEqual(expected)
  expect(selectedBackend).toEqual(expected)
  expect(actualSqlite).toEqual(selectedBackend)
})

const commitPage = (externalIds: ReadonlyArray<string>, cursor: string) =>
  Effect.flatMap(SourceStore, (store) =>
    store.commit({
      provider: "example",
      connectionId: "team-chat",
      stream: "c-general",
      changes: {
        records: externalIds.map((externalId) => record({ externalId })),
        cursor,
        reset: false,
        done: true
      }
    }))

describe("SourceStore (SQLite) transactions", () => {
  it("uses retrieval time when a legacy record has no observation time", async () => {
    const result = await run(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const store = yield* SourceStore
      yield* store.apply([record({ text: "current", retrievedAtMs: 2_000 })])
      yield* sql`UPDATE smithers_integration_records SET observed_at_ms = NULL
        WHERE connection_id = 'team-chat' AND external_id = 'm-1'`
      const delayed = yield* store.apply([record({ text: "delayed", retrievedAtMs: 1_500 })])
      const before = Option.getOrThrow(yield* store.get("team-chat", "m-1")).record
      const newer = yield* store.apply([record({ text: "newer", retrievedAtMs: 2_500 })])
      const after = Option.getOrThrow(yield* store.get("team-chat", "m-1")).record
      return { delayed, before, newer, after }
    }))
    expect(result.delayed.unchanged).toBe(1)
    expect(result.before).toMatchObject({ text: "current", retrievedAtMs: 2_000 })
    expect(result.newer.updated).toBe(1)
    expect(result.after).toMatchObject({ text: "newer", retrievedAtMs: 2_500 })
  })

  it("rejects a zero-row checkpoint update as a lost claim and accepts a fresh attempt", async () => {
    const result = await run(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const store = yield* SourceStore
      if (store.checkpoint === undefined) return yield* Effect.die(new Error("SQL store must support checkpoints"))
      yield* commitPage(["before"], "c0")
      // Reproduce the row count of a competing revision change after the stream read.
      yield* Dialect.trigger(sql, {
        name: "skip_checkpoint",
        table: "smithers_integration_streams",
        event: "BEFORE UPDATE",
        ignore: true
      })
      const failure = yield* Effect.flip(commitPage(["next"], "c1"))
      const checkpoint = yield* store.checkpoint("team-chat", "c-general")
      const next = yield* store.get("team-chat", "next")
      yield* TestDatabase.dropTrigger(sql, "skip_checkpoint")
      const retried = yield* commitPage(["next"], "c1")
      return { failure, checkpoint, next, retried, after: yield* store.checkpoint("team-chat", "c-general") }
    }))
    expect(result.failure.reason).toBe("delivery-failed")
    expect(result.failure.details).toMatchObject({ retryable: true })
    expect(result.checkpoint).toEqual({ cursor: "c0", revision: 1 })
    expect(Option.isNone(result.next)).toBe(true)
    expect(result.retried.inserted).toBe(1)
    expect(result.after).toEqual({ cursor: "c1", revision: 2 })
  })

  // A deliberately failing write inside the page's transaction: the first
  // record is written, the second aborts. Nothing of the page, and not its
  // cursor, may survive.
  it("rolls back a page's records and cursor together when a write fails mid-transaction", async () => {
    const result = await run(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const store = yield* SourceStore
      yield* commitPage(["before"], "c0")
      yield* Dialect.trigger(sql, {
        name: `poison`,
        table: `smithers_integration_records`,
        event: `BEFORE INSERT`,
        when: `NEW.external_id = 'poison'`,
        reject: "deliberate failure"
      })
      const failure = yield* Effect.flip(commitPage(["first", "poison"], "c1"))
      const afterFailure = {
        cursor: yield* store.cursor("team-chat", "c-general"),
        first: yield* store.get("team-chat", "first")
      }
      yield* TestDatabase.dropTrigger(sql, "poison")
      const retried = yield* commitPage(["first", "poison"], "c1")
      return {
        failure,
        afterFailure,
        retried,
        cursor: yield* store.cursor("team-chat", "c-general"),
        first: yield* store.get("team-chat", "first")
      }
    }))
    expect(result.failure.reason).toBe("delivery-failed")
    expect(result.afterFailure.cursor).toBe("c0")
    expect(Option.isNone(result.afterFailure.first)).toBe(true)
    expect(result.retried.inserted).toBe(2)
    expect(result.cursor).toBe("c1")
    expect(Option.isSome(result.first)).toBe(true)
  })

  it("writes no records when claiming the stream checkpoint fails", async () => {
    const result = await run(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const store = yield* SourceStore
      yield* Dialect.trigger(sql, {
        name: `poison_cursor`,
        table: `smithers_integration_streams`,
        event: `BEFORE INSERT`,
        reject: "deliberate cursor failure"
      })
      const failure = yield* Effect.flip(commitPage(["first"], "c1"))
      return {
        failure,
        first: yield* store.get("team-chat", "first"),
        cursor: yield* store.cursor("team-chat", "c-general")
      }
    }))
    expect(result.failure.reason).toBe("delivery-failed")
    expect(Option.isNone(result.first)).toBe(true)
    expect(result.cursor).toBeNull()
  })

  it("does not expose a new sync cursor to a poller", async () => {
    const cursor = await Effect.runPromise(
      Effect.gen(function*() {
        yield* commitPage(["a"], "shared")
        return yield* Effect.flatMap(CursorStore, (cursors) => cursors.get("team-chat:c-general"))
      }).pipe(
        Effect.provide(Layer.provideMerge(
          Layer.merge(layerSql, cursorLayerSql),
          Layer.provideMerge(Migrations.layer, TestDatabase.layer)
        )),
        Effect.scoped
      )
    )
    expect(cursor).toBeNull()
  })

  it("fails typed, naming the operation, over an unmigrated database", async () => {
    const failures = await Effect.runPromise(
      Effect.gen(function*() {
        const store = yield* SourceStore
        return [
          yield* Effect.flip(store.apply([record()])),
          yield* Effect.flip(store.get("team-chat", "m-1")),
          yield* Effect.flip(store.retrieve({ allowed: [{ connectionId: "team-chat", containers: ["*"] }], limit: 1 })),
          yield* Effect.flip(store.validate({
            allowed: [],
            references: [{
              connectionId: "team-chat",
              externalId: "m-1",
              updatedAtMs: null,
              version: null,
              retrievedAtMs: 1
            }]
          })),
          yield* Effect.flip(store.revokeConnection("team-chat")),
          yield* Effect.flip(store.reinstate("team-chat")),
          yield* Effect.flip(store.isRevoked("team-chat")),
          yield* Effect.flip(store.cursor("team-chat", "c-general")),
          yield* Effect.flip(commitPage(["a"], "c"))
        ]
      }).pipe(Effect.provide(Layer.provideMerge(layerSql, TestDatabase.layer)), Effect.scoped)
    )
    expect(failures.map((failure) => [failure.reason, failure.details?.["operation"]])).toEqual([
      ["delivery-failed", "revocation read"],
      ["delivery-failed", "read"],
      ["delivery-failed", "retrieve"],
      ["delivery-failed", "validate"],
      ["delivery-failed", "revoke"],
      ["delivery-failed", "reinstate"],
      ["delivery-failed", "revocation read"],
      ["delivery-failed", "stream read"],
      ["delivery-failed", "stream read"]
    ])
  })

  it("fails decode-failed on a stored row it cannot read back", async () => {
    const failure = await run(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const store = yield* SourceStore
      yield* store.apply([record()])
      yield* sql`UPDATE smithers_integration_records SET payload_json = '{not json' WHERE external_id = 'm-1'`
      return yield* Effect.flip(store.get("team-chat", "m-1"))
    }))
    expect(failure.reason).toBe("decode-failed")
    expect(failure.details).toMatchObject({ connectionId: "team-chat", externalId: "m-1" })
  })
})

describe("SourceStore (SQLite) durability and migrations", () => {
  const directories: Array<string> = []

  afterAll(() => {
    for (const directory of directories) rmSync(directory, { recursive: true, force: true })
  })

  const database = () => {
    const directory = mkdtempSync(join(tmpdir(), "integrations-records-"))
    directories.push(directory)
    return join(directory, "control.db")
  }

  const open = (filename: string, sets: ReadonlyArray<DatabaseMigrations.MigrationSet> = [Migrations.set]) =>
  <A>(
    effect: Effect.Effect<A, unknown, SourceStore | CursorStore | SqlClient.SqlClient>
  ): Promise<A> =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          Layer.provideMerge(
            Layer.merge(layerSql, cursorLayerSql),
            Layer.provideMerge(
              Layer.effectDiscard(DatabaseMigrations.run(sets)),
              Layer.provideMerge(DurableWriter.layer(), NodeDatabase.layer({ filename }))
            )
          )
        ),
        Effect.scoped,
        Effect.orDie
      )
    )

  it("migrates a legacy stream and preserves independent positions and observations after reopening", async () => {
    const filename = database()
    const { migrations } = Migrations.set
    await open(filename, [{
      ...Migrations.set,
      migrations: Object.fromEntries(Object.entries(migrations).filter(([key]) => !key.startsWith("0004")))
    }])(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      yield* sql`INSERT INTO smithers_integration_streams VALUES ('ops', 'bot', 1, 1, 0)`
      yield* (yield* CursorStore).set("ops:bot", "legacy")
    }))
    const before = await open(filename)(Effect.gen(function*() {
      const store = yield* SourceStore
      const cursor = yield* store.cursor("ops", "bot")
      const poll = yield* (yield* CursorStore).get("ops:bot")
      yield* (yield* CursorStore).set("ops:bot", "42")
      yield* store.commit({
        connectionId: "ops",
        stream: "bot",
        provider: "example",
        changes: { records: [], reset: false, done: true, cursor: "next" }
      })
      yield* store.apply([record({ text: "A", retrievedAtMs: 1000 }), record({ text: "A", retrievedAtMs: 3000 })])
      return { cursor, poll }
    }))
    expect(before).toEqual({ cursor: "legacy", poll: null })
    const result = await open(filename)(Effect.gen(function*() {
      const store = yield* SourceStore
      yield* store.apply([record({ text: "B", retrievedAtMs: 2000 })])
      return {
        copy: Option.getOrThrow(yield* store.get("team-chat", "m-1")).record,
        poll: yield* (yield* CursorStore).get("ops:bot"),
        sync: yield* store.cursor("ops", "bot")
      }
    }))
    expect(result).toMatchObject({ copy: { text: "A", retrievedAtMs: 1000 }, poll: "42", sync: "next" })
  })

  it("keeps records, cursors and revocations across a second open of the same file", async () => {
    const filename = database()
    await open(filename)(Effect.gen(function*() {
      const store = yield* SourceStore
      yield* commitPage(["a", "b"], "c1")
      yield* store.revokeContainer("other-chat", "c-private")
    }))
    const reopened = await open(filename)(Effect.gen(function*() {
      const store = yield* SourceStore
      return {
        cursor: yield* store.cursor("team-chat", "c-general"),
        found:
          (yield* store.retrieve({ allowed: [{ connectionId: "team-chat", containers: ["c-general"] }], limit: 10 }))
            .map((found) => found.externalId),
        revoked: yield* store.isRevoked("other-chat", "c-private")
      }
    }))
    expect(reopened).toEqual({ cursor: "c1", found: ["a", "b"], revoked: true })
  })

  // A control database that already holds the cursor table gains the record
  // tables as an append to the integrations block, without losing a cursor.
  it("appends the record tables to a database that only has the cursor migration", async () => {
    const filename = database()
    const cursorsOnly: DatabaseMigrations.MigrationSet = {
      ...Migrations.set,
      migrations: { "0001_integration_cursors": integrationCursors }
    }
    await open(filename, [cursorsOnly])(
      Effect.flatMap(CursorStore, (cursors) => cursors.set("telegram", "42"))
    )
    const [cursor, ledger] = await open(filename)(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      yield* commitPage(["a"], "c1")
      const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM flows_migrations ORDER BY migration_id`
      return [
        yield* Effect.flatMap(CursorStore, (cursors) => cursors.get("telegram")),
        rows.map((row) => [Number(row.migration_id), row.name])
      ] as const
    }))
    expect(cursor).toBe("42")
    expect(ledger).toEqual([
      [8001, "integrations_integration_cursors"],
      [8002, "integrations_integration_records"],
      [8003, "integrations_integration_records_swept"],
      [8004, "integrations_integration_checkpoints"]
    ])
  })
})
