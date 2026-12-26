import * as DatabaseMigrations from "@smthrs/database/Migrations"
import * as TestDatabase from "@smthrs/database/test/TestDatabase"
import { Effect, Layer } from "effect"
import * as EffectDigest from "effect/crypto/Digest"
import * as SqlClient from "effect/sql/SqlClient"
import { describe, expect, it } from "vitest"
import * as MemoryStore from "../src/MemoryStore.ts"
import * as TestMemory from "../src/test/TestMemory.ts"

const namespace = { kind: "flow", id: "project-1" } as const

const createThreads = (count: number) =>
  Effect.gen(function*() {
    const store = yield* MemoryStore.MemoryStore
    const ids: Array<string> = []
    for (let index = 0; index < count; index += 1) {
      const thread = yield* store.createThread({ namespace })
      ids.push(thread.id)
    }
    return ids
  })

describe("TestMemory", () => {
  it("provides deterministic digest bytes to tests", async () => {
    const input = new Uint8Array([0, 1, 255])
    const result = await Effect.runPromise(
      Effect.gen(function*() {
        const crypto = yield* EffectDigest.Digest
        return {
          bytes: yield* crypto.digest(EffectDigest.sha256, input),
          hex: yield* crypto.digestHex(EffectDigest.sha256, input)
        }
      }).pipe(Effect.provide(TestMemory.layerWithDatabase))
    )
    expect(result).toEqual({ bytes: input, hex: "0001ff" })
  })

  it("generates a distinct thread id past the 256th request", async () => {
    const ids = await Effect.runPromise(createThreads(257).pipe(Effect.provide(TestMemory.layer)))

    expect(new Set(ids).size).toBe(257)
  })

  it("restarts its generated ids on every build of the same layer", async () => {
    const first = await Effect.runPromise(createThreads(3).pipe(Effect.provide(TestMemory.layer)))
    const second = await Effect.runPromise(createThreads(3).pipe(Effect.provide(TestMemory.layer)))

    expect(second).toEqual(first)
  })

  it("exposes the database that contains its own writes", async () => {
    const rows = await Effect.runPromise(
      Effect.gen(function*() {
        const [id] = yield* createThreads(1)
        const sql = yield* SqlClient.SqlClient
        return yield* sql`SELECT thread_id FROM memory_threads WHERE thread_id = ${id!}`
      }).pipe(Effect.provide(TestMemory.layerWithDatabase))
    )
    expect(rows).toHaveLength(1)
  })

  it.each(
    [
      ["layer", TestMemory.layer],
      ["layerWithDatabase", TestMemory.layerWithDatabase]
    ] as const
  )("%s keeps its migrations out of another fixture's database in the same build", async (_, layer) => {
    // Block 0 stands in for the journal. Building memory first is the order in
    // which a shared ledger refuses the lower block as skipped.
    const lowerBlock = DatabaseMigrations.layer([
      { namespace: "lower", idOffset: 0, migrations: { "0001_initial": Effect.void } }
    ]).pipe(Layer.provideMerge(TestDatabase.layer))

    const ledger = await Effect.runPromise(
      Effect.gen(function*() {
        yield* createThreads(1)
        const sql = yield* SqlClient.SqlClient
        return yield* sql`SELECT migration_id, name FROM flows_migrations ORDER BY migration_id`
      }).pipe(Effect.provide(Layer.provideMerge(lowerBlock, layer)))
    )

    expect(ledger).toEqual([{ migration_id: 1, name: "lower_initial" }])
  })
})
