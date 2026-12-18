/**
 * Scaling of the SQL cache store on a real on-disk SQLite file (WAL mode, the
 * production `NodeDatabase` + `DurableWriter` stack) at 250, 1,000 and 4,000
 * cached steps.
 *
 * - `put` cost and SQL statements per put: the statement count must be the
 *   same at every size, since a put is an insert-or-compare on two keyed rows.
 * - `get` hit and miss latency: both are primary-key lookups, so 16× the rows
 *   must not cost anything close to 16× the time. `EXPLAIN QUERY PLAN` proves
 *   the lookup searches an index instead of scanning, and the sweep's range
 *   delete uses the `created_at_ms` index.
 * - `sweepExpired`: exactly the expired half is reclaimed, the fresh half is
 *   still served, and the expired keys miss.
 *
 * Every size runs in its own temporary directory, removed in `finally`; the
 * suite checks nothing it created is left behind.
 *
 * Run: `pnpm exec vitest bench --run --coverage.enabled=false test/StepCacheScaling.bench.ts`.
 */
import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import * as Option from "effect/Option"
import * as SqlClient from "effect/sql/SqlClient"
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, describe, expect, test } from "vitest"
import * as CacheStore from "../src/CacheStore.ts"
import * as Migrations from "../src/Migrations.ts"

const sizes = [250, 1_000, 4_000] as const
const hourMs = 60 * 60 * 1_000

const created: Array<string> = []
afterAll(() => {
  for (const directory of created) rmSync(directory, { recursive: true, force: true })
  for (const directory of created) expect(existsSync(directory)).toBe(false)
})

/** Counts every SQL statement the writer and the store build through the client. */
const counted = (counter: { statements: number }) =>
  Layer.effect(
    SqlClient.SqlClient,
    Effect.map(Effect.service(SqlClient.SqlClient), (base) =>
      new Proxy(base, {
        apply(target, thisArgument, argumentsList) {
          counter.statements++
          return Reflect.apply(target, thisArgument, argumentsList)
        }
      }))
  )

const keyOf = (index: number) => `key1_${index.toString(16).padStart(64, "0")}`

const sampleResult = (index: number) => ({
  files: ["src/index.ts", "src/Plan.ts", `src/generated/${index}.ts`],
  metrics: { elapsedMs: 40 + (index % 17), tokens: 1_250 + index },
  summary: "sealed step output payload for the scaling benchmark"
})

interface Row {
  readonly size: number
  readonly putUs: number
  readonly statementsPerPut: number
  readonly hitP50Us: number
  readonly hitP99Us: number
  readonly missP50Us: number
  readonly sweepMs: number
  readonly swept: number
  readonly walKiB: number
}

describe("@smthrs/step-cache SqlCacheStore scaling (on-disk SQLite)", () => {
  test("put / get / sweepExpired at 250, 1,000 and 4,000 rows", async ({ bench }) => {
    const rows: Array<Row> = []
    for (const size of sizes) {
      const directory = mkdtempSync(join(tmpdir(), "step-cache-scaling-"))
      created.push(directory)
      const filename = join(directory, "cache.sqlite")
      const counter = { statements: 0 }
      const database = counted(counter).pipe(Layer.provide(NodeDatabase.layer({ filename })))
      const runtime = ManagedRuntime.make(
        Layer.provideMerge(
          CacheStore.layer,
          Layer.provideMerge(Migrations.layer, Layer.provideMerge(DurableWriter.layer(), database))
        )
      )
      try {
        const store = await runtime.runPromise(Effect.service(CacheStore.CacheStore))
        const sql = await runtime.runPromise(Effect.service(SqlClient.SqlClient))
        const now = Date.now()

        // Seed: even rows are two hours old (expired under a one-hour sweep),
        // odd rows are fresh.
        counter.statements = 0
        const seedStart = performance.now()
        await runtime.runPromise(Effect.forEach(
          Array.from({ length: size }, (_, index) => index),
          (index) =>
            store.put({
              keyDigest: keyOf(index),
              result: sampleResult(index),
              meta: { source: "scaling", slot: index },
              createdAtMs: index % 2 === 0 ? now - 2 * hourMs : now,
              recordedRunId: "scaling-run",
              recordedEventSeq: index
            }).pipe(Effect.tap((result) => Effect.sync(() => expect(result._tag).toBe("Inserted")))),
          { discard: true }
        ))
        const putUs = ((performance.now() - seedStart) * 1_000) / size
        const statementsPerPut = counter.statements / size

        const [{ heads }] = await runtime.runPromise(sql<{ readonly heads: number }>`
          SELECT COUNT(*) AS heads FROM flows_step_cache
        `) as unknown as [{ readonly heads: number }]
        expect(heads).toBe(size)

        // The lookup must search the primary-key index, never scan the table.
        const lookupPlan = await runtime.runPromise(sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN SELECT key_digest, result_json FROM flows_step_cache WHERE key_digest = ${keyOf(1)}
        `)
        const lookupDetail = lookupPlan.map((row) => row.detail).join(" | ")
        expect(lookupDetail).toMatch(/SEARCH .*USING (INDEX|PRIMARY KEY|COVERING INDEX)/)
        expect(lookupDetail).not.toMatch(/\bSCAN\b/)
        const sweepPlan = await runtime.runPromise(sql<{ readonly detail: string }>`
          EXPLAIN QUERY PLAN DELETE FROM flows_step_cache WHERE created_at_ms < ${now}
        `)
        expect(sweepPlan.map((row) => row.detail).join(" | ")).toContain("flows_step_cache_created_at_ms")

        // A hit decodes the stored JSON byte-for-byte.
        const probe = await runtime.runPromise(store.get(keyOf(size - 1)))
        expect(Option.getOrThrow(probe).result).toEqual(sampleResult(size - 1))

        let cursor = 0
        const hit = await bench(`get hit (${size} rows)`, async () => {
          // Walk keys with a stride coprime to the size so the page cache sees spread keys.
          cursor = (cursor + 7_919) % size
          const found = await runtime.runPromise(store.get(keyOf(cursor)))
          if (Option.isNone(found)) throw new Error(`expected a hit for slot ${cursor}`)
        }).run({ time: 200, warmupTime: 40 })
        let missCursor = 0
        const miss = await bench(`get miss (${size} rows)`, async () => {
          const found = await runtime.runPromise(store.get(keyOf(size + missCursor++)))
          if (Option.isSome(found)) throw new Error("expected a miss")
        }).run({ time: 200, warmupTime: 40 })

        // Sweep: exactly the expired half goes.
        const walBytes = statSync(`${filename}-wal`, { throwIfNoEntry: false })?.size ?? 0
        const sweepStart = performance.now()
        const swept = await runtime.runPromise(store.sweepExpired(hourMs))
        const sweepMs = performance.now() - sweepStart
        expect(swept).toBe(size / 2)
        const [{ remaining }] = await runtime.runPromise(sql<{ readonly remaining: number }>`
          SELECT COUNT(*) AS remaining FROM flows_step_cache
        `) as unknown as [{ readonly remaining: number }]
        expect(remaining).toBe(size / 2)
        expect(Option.isNone(await runtime.runPromise(store.get(keyOf(0))))).toBe(true)
        expect(Option.isSome(await runtime.runPromise(store.get(keyOf(1))))).toBe(true)
        // A second sweep has nothing left to reclaim.
        expect(await runtime.runPromise(store.sweepExpired(hourMs))).toBe(0)

        rows.push({
          size,
          putUs,
          statementsPerPut,
          hitP50Us: hit.latency.p50 * 1_000,
          hitP99Us: hit.latency.p99 * 1_000,
          missP50Us: miss.latency.p50 * 1_000,
          sweepMs,
          swept,
          walKiB: walBytes / 1_024
        })
      } finally {
        await runtime.dispose()
        rmSync(directory, { recursive: true, force: true })
      }
      expect(existsSync(directory)).toBe(false)
    }

    console.log(
      "\nSqlCacheStore on-disk scaling\n" +
        rows.map((row) =>
          `  rows=${String(row.size).padStart(5)}  put=${row.putUs.toFixed(1)}µs (${row.statementsPerPut} stmts)` +
          `  get-hit p50=${row.hitP50Us.toFixed(1)}µs p99=${row.hitP99Us.toFixed(1)}µs` +
          `  get-miss p50=${row.missP50Us.toFixed(1)}µs` +
          `  sweep=${row.sweepMs.toFixed(2)}ms for ${row.swept} rows  wal=${row.walKiB.toFixed(0)}KiB`
        ).join("\n")
    )
    const first = rows[0]!
    const last = rows.at(-1)!
    console.log(
      `  16× rows → get-hit p50 ${(last.hitP50Us / first.hitP50Us).toFixed(2)}×, get-miss p50 ${
        (last.missP50Us / first.missP50Us).toFixed(2)
      }×, put ${(last.putUs / first.putUs).toFixed(2)}×`
    )

    // Deterministic SQL budget: a put issues the same statements at every size.
    for (const row of rows) expect(row.statementsPerPut).toBe(first.statementsPerPut)
    // The provenance insert and the head upsert: two statements, never a read-back.
    expect(first.statementsPerPut).toBe(2)
    // Indexed: 16× the rows stays far from 16× the lookup time (a B-tree adds
    // one or two levels). Generous for a loaded host; a table scan fails it.
    expect(last.hitP50Us / first.hitP50Us).toBeLessThan(4)
    expect(last.missP50Us / first.missP50Us).toBeLessThan(4)
    expect(last.putUs / first.putUs).toBeLessThan(4)
    // The WAL stays bounded by SQLite's auto-checkpoint, not by the row count.
    for (const row of rows) expect(row.walKiB).toBeLessThan(16 * 1_024)
  })
})
