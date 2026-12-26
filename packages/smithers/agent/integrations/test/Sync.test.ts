import * as Dialect from "@smthrs/database/Dialect"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Deferred, Effect, Fiber, Layer, Option } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { describe, expect, it } from "vitest"
import { IntegrationError } from "../src/core/IntegrationError.ts"
import {
  type CheckpointedSourceStore,
  layerMemory,
  makeMemory,
  type Page,
  SourceStore
} from "../src/core/SourceStore.ts"
import { type Changes, DEFAULT_MAX_PAGES, MAX_PAGES_LIMIT, runSync, type SyncAdapter } from "../src/core/Sync.ts"
import { record, runWith, sqlLayer } from "./SourceStoreFixtures.ts"

/**
 * A provider stand-in that serves a fixed sequence of pages keyed by the
 * cursor it is asked with, and records every cursor it was asked for.
 */
const scripted = (
  pages: Readonly<Record<string, Changes | IntegrationError>>,
  overrides: Partial<SyncAdapter> = {}
) => {
  const asked: Array<string | null> = []
  const adapter: SyncAdapter = {
    provider: "example",
    connectionId: "team-chat",
    stream: "c-general",
    changes: (cursor) =>
      Effect.suspend(() => {
        asked.push(cursor)
        const answer = pages[cursor ?? "<start>"]
        if (answer === undefined) return Effect.die(new Error(`unscripted cursor ${cursor}`))
        return answer instanceof IntegrationError ? Effect.fail(answer) : Effect.succeed(answer)
      }),
    ...overrides
  }
  return { adapter, asked }
}

const changes = (ids: ReadonlyArray<string>, cursor: string | null, extra: Partial<Changes> = {}): Changes => ({
  records: ids.map((externalId) => record({ externalId })),
  cursor,
  reset: false,
  done: false,
  ...extra
})

const contract = (name: string, layer: Layer.Layer<SourceStore>) => {
  const run = runWith(layer)

  describe(name, () => {
    it("rejects a delayed final page even when the reset reuses the same cursor", async () => {
      const result = await run(Effect.gen(function*() {
        const store = yield* SourceStore
        yield* runSync({ adapter: scripted({ "<start>": changes(["a", "b"], "same", { done: true }) }).adapter })
        const started = yield* Deferred.make<void>()
        const finish = yield* Deferred.make<Changes>()
        const older = scripted({}, {
          changes: () => Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(finish))
        }).adapter
        const delayed = yield* Effect.forkChild(Effect.flip(runSync({ adapter: older })))
        yield* Deferred.await(started)
        const { adapter } = scripted({ same: changes(["a"], "same", { reset: true }) })
        const maxPages = 1
        yield* runSync({ adapter, maxPages })
        yield* Deferred.succeed(finish, changes(["stale"], "old", { done: true }))
        const failure = yield* Fiber.join(delayed)
        const cursor = yield* store.cursor("team-chat", "c-general")
        const b = Option.getOrThrow(yield* store.get("team-chat", "b"))
        const stale = yield* store.get("team-chat", "stale")
        const resumed = yield* runSync({ adapter: scripted({ same: changes(["b"], "end", { done: true }) }).adapter })
        return { failure, cursor, b, stale, resumed }
      }))
      expect(result.failure.details).toMatchObject({ retryable: true })
      expect(result.cursor).toBe("same")
      expect(result.b.record.deleted).toBe(false)
      expect(Option.isNone(result.stale)).toBe(true)
      expect(result.resumed.swept).toBe(0)
    })

    it("commits page after page until the adapter is done, and reports the counts", async () => {
      const { adapter, asked } = scripted({
        "<start>": changes(["a", "b"], "p1"),
        p1: changes(["b", "c"], "p2"),
        p2: changes([], "p3", { done: true })
      })
      const report = await run(runSync({ adapter }))
      expect(asked).toEqual([null, "p1", "p2"])
      expect(report).toEqual({
        provider: "example",
        connectionId: "team-chat",
        stream: "c-general",
        pages: 3,
        inserted: 3,
        updated: 0,
        unchanged: 1,
        tombstoned: 0,
        swept: 0,
        cursor: "p3",
        reset: false,
        done: true
      })
    })

    it("stops at the page budget and the next run resumes from the committed cursor", async () => {
      const { adapter, asked } = scripted({
        "<start>": changes(["a"], "p1"),
        p1: changes(["b"], "p2"),
        p2: changes(["c"], "p3", { done: true })
      })
      const [first, second, stored] = await run(Effect.gen(function*() {
        const first = yield* runSync({ adapter, maxPages: 2 })
        const second = yield* runSync({ adapter })
        return [first, second, yield* Effect.flatMap(SourceStore, (store) => store.get("team-chat", "c"))] as const
      }))
      expect(first).toMatchObject({ pages: 2, cursor: "p2", done: false })
      expect(second).toMatchObject({ pages: 1, inserted: 1, cursor: "p3", done: true })
      expect(asked).toEqual([null, "p1", "p2"])
      expect(Option.isSome(stored)).toBe(true)
    })

    it("keeps the cursor when a page names none, and re-applies a repeated page idempotently", async () => {
      const { adapter } = scripted({
        "<start>": changes(["a"], null, { done: true })
      })
      const [first, second] = await run(Effect.gen(function*() {
        return [yield* runSync({ adapter }), yield* runSync({ adapter })] as const
      }))
      expect(first).toMatchObject({ inserted: 1, cursor: null, done: true })
      expect(second).toMatchObject({ inserted: 0, unchanged: 1, cursor: null, done: true })
    })

    it("leaves earlier pages committed when the adapter fails, and resumes after them", async () => {
      const failing = scripted({
        "<start>": changes(["a"], "p1"),
        p1: new IntegrationError("poll-failed", "provider unavailable", { retryable: true })
      })
      const recovered = scripted({
        p1: changes(["b"], "p2", { done: true })
      })
      const [failure, cursor, report] = await run(Effect.gen(function*() {
        const failure = yield* Effect.flip(runSync({ adapter: failing.adapter }))
        const cursor = yield* Effect.flatMap(SourceStore, (store) => store.cursor("team-chat", "c-general"))
        return [failure, cursor, yield* runSync({ adapter: recovered.adapter })] as const
      }))
      expect(failure.reason).toBe("poll-failed")
      expect(cursor).toBe("p1")
      expect(recovered.asked).toEqual(["p1"])
      expect(report).toMatchObject({ inserted: 1, cursor: "p2", done: true })
    })

    it("tombstones what a reset listing no longer contains once the listing completes", async () => {
      const incremental = scripted({ "<start>": changes(["a", "b", "c"], "i1", { done: true }) })
      const full = scripted({
        i1: changes(["a"], "f1", { reset: true }),
        f1: changes(["c"], "f2", { done: true })
      })
      const [report, visible] = await run(Effect.gen(function*() {
        yield* runSync({ adapter: incremental.adapter })
        const report = yield* runSync({ adapter: full.adapter })
        const visible = yield* Effect.flatMap(
          SourceStore,
          (store) => store.retrieve({ allowed: [{ connectionId: "team-chat", containers: ["*"] }], limit: 10 })
        )
        return [report, visible.map((found) => found.externalId)] as const
      }))
      expect(report).toMatchObject({ pages: 2, unchanged: 2, swept: 1, reset: true, done: true })
      expect(visible).toEqual(["a", "c"])
    })

    it("carries a full listing across runs and sweeps only when it completes", async () => {
      const incremental = scripted({ "<start>": changes(["a", "b"], "i1", { done: true }) })
      const full = scripted({
        i1: changes(["a"], "f1", { reset: true }),
        f1: changes([], "f2", { done: true })
      })
      const [first, second] = await run(Effect.gen(function*() {
        yield* runSync({ adapter: incremental.adapter })
        return [
          yield* runSync({ adapter: full.adapter, maxPages: 1 }),
          yield* runSync({ adapter: full.adapter, maxPages: 1 })
        ] as const
      }))
      expect(first).toMatchObject({ swept: 0, reset: true, done: false })
      expect(second).toMatchObject({ swept: 1, reset: false, done: true })
    })

    it("refuses a revoked connection before calling the provider", async () => {
      const { adapter, asked } = scripted({ "<start>": changes(["a"], "p1", { done: true }) })
      const failure = await run(Effect.gen(function*() {
        yield* Effect.flatMap(SourceStore, (store) => store.revokeConnection("team-chat"))
        return yield* Effect.flip(runSync({ adapter }))
      }))
      expect(failure.reason).toBe("permission-denied")
      expect(asked).toEqual([])
    })

    it("refuses a page that promises more without a cursor, writing nothing", async () => {
      const { adapter } = scripted({ "<start>": changes(["a"], null) })
      const [failure, stored] = await run(Effect.gen(function*() {
        const failure = yield* Effect.flip(runSync({ adapter }))
        return [failure, yield* Effect.flatMap(SourceStore, (store) => store.get("team-chat", "a"))] as const
      }))
      expect(failure.reason).toBe("decode-failed")
      expect(Option.isNone(stored)).toBe(true)
    })

    it("refuses records from another connection", async () => {
      const { adapter } = scripted({
        "<start>": { records: [record({ connectionId: "other-chat" })], cursor: "p1", reset: false, done: true }
      })
      const failure = await run(Effect.flip(runSync({ adapter })))
      expect(failure.reason).toBe("invalid-config")
    })

    it("refuses a page budget outside 1 to the limit", async () => {
      const { adapter, asked } = scripted({})
      const failures = await run(
        Effect.forEach([0, MAX_PAGES_LIMIT + 1, 2.5], (maxPages) => Effect.flip(runSync({ adapter, maxPages })))
      )
      expect(failures.map((failure) => failure.reason)).toEqual(["invalid-config", "invalid-config", "invalid-config"])
      expect(asked).toEqual([])
      expect(DEFAULT_MAX_PAGES).toBe(10)
    })
  })
}

contract("runSync (memory)", layerMemory)
contract("runSync (SQLite)", sqlLayer as unknown as Layer.Layer<SourceStore>)

describe("runSync with custom source stores", () => {
  const scope = { provider: "example", connectionId: "team-chat", stream: "c-general" }

  it("passes the original page shape to a cursor-only store and resumes a failed commit", async () => {
    const { checkpoint, ...legacy } = await Effect.runPromise(makeMemory)
    const failure = new IntegrationError("delivery-failed", "second page refused")
    const attempts: Array<Page> = []
    const store: SourceStore = {
      ...legacy,
      commit: (page) => {
        attempts.push(page)
        return attempts.length === 2 ? Effect.fail(failure) : legacy.commit(page)
      }
    }
    const run = runWith(Layer.succeed(SourceStore, store))
    const first = changes(["a"], "p1", { reset: true })
    const last = changes(["b"], null, { done: true })
    const { adapter, asked } = scripted({ "<start>": first, p1: last })

    expect(await run(Effect.flip(runSync({ adapter })))).toBe(failure)
    expect(await run(store.cursor(scope.connectionId, scope.stream))).toBe("p1")
    expect(Option.isNone(await run(store.get(scope.connectionId, "b")))).toBe(true)
    expect(await run(runSync({ adapter }))).toMatchObject({ pages: 1, inserted: 1, swept: 0, cursor: "p1", done: true })
    expect(asked).toEqual([null, "p1", "p1"])
    expect(attempts).toStrictEqual([
      { ...scope, changes: first },
      { ...scope, changes: last },
      { ...scope, changes: last }
    ])
    const visible = await run(store.retrieve({
      allowed: [{ connectionId: scope.connectionId, containers: ["*"] }],
      limit: 2
    }))
    expect(visible.map(({ externalId }) => externalId)).toEqual(["a", "b"])
    expect(await run(checkpoint(scope.connectionId, scope.stream))).toEqual({ cursor: "p1", revision: 2 })
  })

  it("rejects a stale reset when a custom store advances its revision without moving the cursor", async () => {
    const memory = await Effect.runPromise(makeMemory)
    const expected: Array<Page["expected"]> = []
    const store: CheckpointedSourceStore = {
      ...memory,
      cursor: () => Effect.die(new Error("checkpoint reads must not fall back to cursor")),
      commit: (page) => {
        expected.push(page.expected)
        return memory.commit(page)
      }
    }
    const run = runWith(Layer.succeed(SourceStore, store))
    await run(memory.commit({ ...scope, changes: changes(["seed"], null, { done: true }) }))
    const adapter: SyncAdapter = {
      ...scope,
      changes: (cursor) =>
        cursor === null
          ? Effect.succeed(changes(["a"], "same"))
          : Effect.as(
            memory.commit({ ...scope, changes: changes(["winner"], "same", { done: true }) }),
            changes(["stale"], "old", { reset: true, done: true })
          )
    }

    const failure = await run(Effect.flip(runSync({ adapter })))
    expect(failure.reason).toBe("delivery-failed")
    expect(failure.details).toMatchObject({ retryable: true })
    expect(expected).toEqual([{ cursor: null, revision: 1 }, { cursor: "same", revision: 2 }])
    expect(await run(store.checkpoint(scope.connectionId, scope.stream))).toEqual({ cursor: "same", revision: 3 })
    expect(Option.getOrThrow(await run(store.get(scope.connectionId, "winner"))).record.deleted).toBe(false)
    expect(Option.isNone(await run(store.get(scope.connectionId, "stale")))).toBe(true)
  })

  it("propagates a checkpoint read failure before fetching or committing a page", async () => {
    const memory = await Effect.runPromise(makeMemory)
    const failure = new IntegrationError("delivery-failed", "checkpoint unavailable")
    const store: CheckpointedSourceStore = {
      ...memory,
      checkpoint: () => Effect.fail(failure),
      cursor: () => Effect.die(new Error("a failed checkpoint must stop the sync"))
    }
    const run = runWith(Layer.succeed(SourceStore, store))
    const { adapter, asked } = scripted({ "<start>": changes(["a"], "p1", { done: true }) })

    expect(await run(Effect.flip(runSync({ adapter })))).toBe(failure)
    expect(asked).toEqual([])
    expect(await run(memory.checkpoint(scope.connectionId, scope.stream))).toEqual({ cursor: null, revision: 0 })
  })
})

describe("runSync (SQLite) crash between page and checkpoint", () => {
  // The page's write fails inside its transaction, as a crash between writing
  // the records and checkpointing the cursor would. The earlier page stays
  // committed, the failed page leaves nothing, and a rerun resumes from the
  // earlier page's cursor.
  it("keeps the previous page, drops the failed one, and resumes from the last checkpoint", async () => {
    const run = runWith(sqlLayer)
    const { adapter, asked } = scripted({
      "<start>": changes(["a"], "p1"),
      p1: changes(["b", "poison"], "p2", { done: true })
    })
    const result = await run(Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      const store = yield* SourceStore
      yield* Dialect.trigger(sql, {
        name: `poison`,
        table: `smithers_integration_records`,
        event: `BEFORE INSERT`,
        when: `NEW.external_id = 'poison'`,
        reject: "deliberate failure"
      })
      const failure = yield* Effect.flip(runSync({ adapter }))
      const checkpoint = yield* store.cursor("team-chat", "c-general")
      const partial = yield* store.get("team-chat", "b")
      yield* TestDatabase.dropTrigger(sql, "poison")
      const resumed = yield* runSync({ adapter })
      return { failure, checkpoint, partial, resumed }
    }))
    expect(result.failure.reason).toBe("delivery-failed")
    expect(result.checkpoint).toBe("p1")
    expect(Option.isNone(result.partial)).toBe(true)
    expect(result.resumed).toMatchObject({ pages: 1, inserted: 2, cursor: "p2", done: true })
    expect(asked).toEqual([null, "p1", "p1"])
  })
})
