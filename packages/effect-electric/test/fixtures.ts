import { PgClient } from "@effect/sql-pg"
import { TestSchemas } from "@smthrs/database"
import { Effect, Redacted } from "effect"
import { SqlClient } from "effect/sql"
import { ShapeSource } from "../src/index.ts"

// Offline suites import these directly so they never start the service health check.
export { databaseFile, eventually, persistenceOn, storedRows } from "./local.ts"

// What the Electric-backed suites need: a real Postgres and Electric, a scratch table per test, and a network with
// switches. Point them at your own with DATABASE_URL and ELECTRIC_URL; the defaults are apps/mvp's
// docker-compose.yml (`pnpm --filter @smthrs/mvp db:up`).

export const DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://smithers:smithers@localhost:54321/smithers"
export const ELECTRIC_URL = process.env.ELECTRIC_URL ?? "http://localhost:30001"

/**
 * Whether Electric answers its health check. Only a refused or timed-out connection counts as absent, and says so;
 * any other answer fails the suite.
 */
export const electricUp: boolean = await fetch(`${ELECTRIC_URL}/v1/health`, { signal: AbortSignal.timeout(2_000) })
  .then((response) => {
    if (!response.ok) throw new Error(`Electric at ${ELECTRIC_URL} answered ${response.status} to /v1/health`)
    return true
  }, (error: unknown) => {
    if (process.env.SMITHERS_ELECTRIC_TEST_REQUIRED === "1") throw error
    const code = (error as { cause?: { code?: string } }).cause?.code
    if (code !== "ECONNREFUSED" && (error as Error).name !== "TimeoutError") throw error
    console.warn(`Electric suites skipped: nothing answers at ELECTRIC_URL=${ELECTRIC_URL}.`)
    return false
  })

/** A Postgres client on DATABASE_URL. */
export const postgres = PgClient.layer({ url: Redacted.make(DATABASE_URL) })

export type Row = { id: string; text: string; n: number }

/** A scratch table `<schema>.notes`, dropped with its schema when the scope closes, and writes to it. */
export const scratchTable = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const schema = TestSchemas.schemaName("effect_electric")
  yield* Effect.acquireRelease(
    sql.unsafe(`create schema ${schema}`).pipe(
      Effect.andThen(
        sql.unsafe(`create table ${schema}.notes (id text primary key, text text not null, n bigint not null)`)
      )
    ),
    () => sql.unsafe(`drop schema ${schema} cascade`).pipe(Effect.ignore)
  )
  const table = `${schema}.notes`
  const write = (row: Row) =>
    sql<{ txid: string }>`insert into ${sql(table)} ${
      sql.insert(row)
    } returning pg_current_xact_id()::xid::text as txid`
      .pipe(Effect.map(([inserted]) => Number(inserted!.txid)), Effect.orDie)
  const rename = (id: string, text: string) =>
    sql`update ${sql(table)} set text = ${text} where id = ${id}`.pipe(Effect.asVoid, Effect.orDie)
  const remove = (id: string) => sql`delete from ${sql(table)} where id = ${id}`.pipe(Effect.asVoid, Effect.orDie)
  return { table, write, rename, remove }
})

/**
 * Runs `make` with `ShapeSource.layerFaulty`, the test source, so the collection it makes sends its shape requests
 * through switches the test throws. Happy-path tests use the real source.
 */
export const faulty = <A, E, R>(make: Effect.Effect<A, E, R>) =>
  Effect.gen(function*() {
    const faults = yield* ShapeSource.Faults
    return { faults, collection: yield* make }
  }).pipe(Effect.provide(ShapeSource.layerFaulty()))
