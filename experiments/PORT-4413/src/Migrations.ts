/**
 * The plan history's own tables.
 *
 * They are a projection beside `@smthrs/plan-store`'s three tables, in their
 * own namespace, over the database the host already injects. No existing
 * migration or table changes, and nothing here is a connection, queue, lease
 * or command ledger. Blocks 0 to 9 belong to shipped packages, so this
 * experiment reserves block 44.
 */
import * as Dialect from "@smthrs/database/Dialect"
import * as DatabaseMigrations from "@smthrs/database/Migrations"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as SqlClient from "effect/sql/SqlClient"

const initial = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const bytes = sql.literal(Dialect.isPostgres(sql) ? "BYTEA" : "BLOB")
  yield* sql`CREATE TABLE flows_plan_history_objects (
    hash ${bytes} PRIMARY KEY CHECK (length(hash) = 32),
    bytes ${bytes} NOT NULL
  )`
  yield* sql`CREATE TABLE flows_plan_history_versions (
    flow TEXT NOT NULL CHECK (length(flow) > 0),
    seq ${Dialect.integer(sql)} NOT NULL CHECK (${Dialect.isInteger(sql, sql`seq`)} AND seq >= 0),
    plan_id TEXT NOT NULL CHECK (length(plan_id) > 0),
    generation ${Dialect.integer(sql)} NOT NULL CHECK (${Dialect.isInteger(sql, sql`generation`)} AND generation >= 0),
    digest TEXT NOT NULL CHECK (length(digest) > 0),
    receipt ${bytes} NOT NULL UNIQUE CHECK (length(receipt) = 32),
    tree ${bytes} NOT NULL CHECK (length(tree) = 32),
    envelope ${bytes} NOT NULL,
    created_at_ms ${Dialect.integer(sql)} NOT NULL CHECK (
      ${Dialect.isInteger(sql, sql`created_at_ms`)} AND created_at_ms >= 0 AND created_at_ms <= 9007199254740991
    ),
    PRIMARY KEY (flow, seq),
    UNIQUE (plan_id, generation)
  )`
  yield* sql`CREATE INDEX flows_plan_history_versions_digest ON flows_plan_history_versions (digest)`
  for (const table of ["flows_plan_history_objects", "flows_plan_history_versions"]) {
    yield* Dialect.trigger(sql, {
      name: `${table}_no_update`,
      table,
      event: "BEFORE UPDATE",
      reject: `${table} is append-only`
    })
    yield* Dialect.trigger(sql, {
      name: `${table}_no_delete`,
      table,
      event: "BEFORE DELETE",
      reject: `${table} is append-only`
    })
  }
})

/** The history's migration set, for composition with the other storage packages. */
export const set: DatabaseMigrations.MigrationSet = {
  namespace: "plan-history",
  idOffset: DatabaseMigrations.idBlock * 44,
  migrations: { "0001_initial": initial }
}

/** Creates the history tables in the injected database. */
export const layer = Layer.effectDiscard(DatabaseMigrations.run([set]))
