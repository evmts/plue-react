/**
 * The database-side fence: one row per moved run, and triggers that refuse
 * every durable write to a run whose latest move left this database.
 *
 * The rule sits in the database rather than in this module's callers, so it
 * holds for a process that has never heard of a move: an unmodified engine
 * already driving the run, one started later, or an approval that arrives late.
 */
import * as Dialect from "@smthrs/database/Dialect"
import * as Effect from "effect/Effect"
import type { SqlClient } from "effect/sql/SqlClient"

/**
 * - `departed`: another host may run it. Nothing here can write to it.
 * - `adopted`: it arrived here in this hop and is an ordinary run.
 * - `declined`: this database promised never to adopt this hop.
 * - `held`: a declined hop came back; an ordinary run again.
 */
export type State = "departed" | "adopted" | "declined" | "held"

/** Every table the engine writes a run's execution state to. */
const guarded: ReadonlyArray<readonly [table: string, event: string, column: string]> = [
  ["flows_runs", "INSERT", "run_id"],
  ["flows_runs", "UPDATE", "run_id"],
  ["flows_attempts", "INSERT", "run_id"],
  ["flows_attempts", "UPDATE", "run_id"],
  ["flows_deferred_completions", "INSERT", "execution_id"],
  ["flows_deferred_completions", "UPDATE", "execution_id"],
  ["flows_clock_deadlines", "INSERT", "execution_id"],
  ["flows_clock_deadlines", "UPDATE", "execution_id"],
  ["flows_journal_events", "INSERT", "run_id"],
  ["flows_journal_checkpoints", "INSERT", "run_id"],
  ["flows_run_parents", "INSERT", "parent_id"],
  ["flows_run_parents", "INSERT", "child_id"]
]

export const rejection = "run moved to another host"

const nowMs = (sql: SqlClient) =>
  Dialect.isPostgres(sql) ? "extract(epoch FROM clock_timestamp()) * 1000" : "unixepoch('subsec') * 1000"

const count = (from: string, what = "*") => `(SELECT count(${what}) FROM ${from})`

/**
 * How many of a run's steps are doing something. `run` is an SQL expression.
 *
 * A plan opens its waits as soon as nothing precedes them, so an agent that
 * works while it listens for a message has an attempt `running` that only
 * waits. Its row does not say so; the plan's journal does, so what the plan
 * still waits for is subtracted. Every lag in that journal counts a wait as
 * work, which delays a move and never cuts a step short, and no more than the
 * sealed steps, which may repeat, are ever taken for waits.
 */
export const working = (sql: SqlClient, run: string) => {
  const attempts = `flows_attempts WHERE run_id = ${run} AND state = 'running'`
  // By node, because every host that drives the run journals its plan again.
  const node = Dialect.isPostgres(sql) ? "payload_json::json ->> 'nodeId'" : "json_extract(payload_json, '$.nodeId')"
  const waits = (event: string) =>
    count(`flows_journal_events WHERE run_id = ${run} AND event_type = 'flows.engine.${event}'
      AND (payload_json LIKE '%"action":"system/wait-for"%' OR payload_json LIKE '%"action":"system/sleep"%')`, `DISTINCT ${node}`)
  const over = `flows_deferred_completions WHERE execution_id = ${run} AND consumed_at_ms IS NOT NULL`
  const [least, greatest] = Dialect.isPostgres(sql) ? ["LEAST", "GREATEST"] : ["MIN", "MAX"]
  return `(${count(attempts)} - ${least}(${count(`${attempts} AND meta_json LIKE '%"tier":"sealed"%'`)},
    ${greatest}(0, ${waits("node-scheduled")} - ${greatest}(${waits("node-settled")}, ${count(over)}))))`
}

/**
 * The step boundary. While a run is asked to leave, the write that would start
 * its next step instead answers that this owner no longer holds the run, which
 * is what the engine already does with a run it lost: it stops the drive and
 * releases the run, with every finished step recorded and none started. The
 * update is what makes the owner check fail; it rolls back with the refused
 * admission. A run whose other steps are still working is left alone until
 * they end, and an expired request holds nothing, so a mover that died cannot
 * strand the run.
 */
const boundary = (sql: SqlClient) =>
  Dialect.trigger(sql, {
    name: "flows_attempts_departing",
    table: "flows_attempts",
    event: "BEFORE INSERT",
    when: `EXISTS (SELECT 1 FROM flows_run_departing WHERE run_id = NEW.run_id AND until_ms > ${nowMs(sql)})
      AND ${working(sql, "NEW.run_id")} = 0`,
    body: `UPDATE flows_runs SET status = 'suspended', owner_host_id = NULL, owner_pid = NULL, owner_nonce = NULL,
      heartbeat_at_ms = NULL WHERE run_id = NEW.run_id;
      ${Dialect.isPostgres(sql) ? "RETURN NULL;" : "SELECT RAISE(IGNORE);"}`
  })

/** Creates the tables and their triggers once. Call inside a write transaction. */
export const install = (sql: SqlClient) =>
  Effect.gen(function*() {
    if ((yield* Dialect.tables(sql)).some((table) => table.name === "flows_run_handoffs")) return
    yield* sql`CREATE TABLE flows_run_handoffs (
      run_id TEXT PRIMARY KEY,
      root_id TEXT NOT NULL,
      hop ${Dialect.integer(sql)} NOT NULL CHECK (hop > 0),
      state TEXT NOT NULL CHECK (state IN ('departed', 'adopted', 'declined', 'held')),
      peer TEXT,
      address TEXT,
      digest TEXT,
      parked_json TEXT,
      at_ms ${Dialect.integer(sql)} NOT NULL
    )`
    yield* sql`CREATE TABLE flows_run_departing (run_id TEXT PRIMARY KEY, until_ms ${Dialect.integer(sql)} NOT NULL)`
    yield* boundary(sql)
    yield* sql`CREATE INDEX flows_run_handoffs_root_idx ON flows_run_handoffs (root_id)`
    // The engine reads both by flow name; a move reads them by run.
    yield* sql`CREATE INDEX flows_deferred_completions_run_idx ON flows_deferred_completions (execution_id)`
    yield* sql`CREATE INDEX flows_clock_deadlines_run_idx ON flows_clock_deadlines (execution_id)`
    for (const [table, event, column] of guarded) {
      yield* Dialect.trigger(sql, {
        name: `${table}_moved_${event.toLowerCase()}_${column}`,
        table,
        event: `BEFORE ${event}`,
        when: `EXISTS (SELECT 1 FROM flows_run_handoffs WHERE run_id = NEW.${column} AND state = 'departed')`,
        reject: rejection
      })
    }
  })
