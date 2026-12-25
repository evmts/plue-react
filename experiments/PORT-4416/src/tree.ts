/**
 * Candidate B: the best tree host today's pieces allow without a database
 * server. One object holds a whole flow tree: every execution keeps its own
 * unmodified `ExecutionObject`, but its storage and its alarm are rows of the
 * object's one SQLite store, and one real alarm pumps whichever are due.
 *
 * Because every execution shares the store, the engine's cross-run writes work
 * as they do over Postgres and no message is needed.
 */
import type { Flow } from "@smthrs/flow"
import { ExecutionObject, ObjectDatabase } from "@smthrs/platform-cloudflare"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import * as SqlClient from "effect/sql/SqlClient"
import { type RawStorage, rows } from "./storage.ts"

const schema = [
  `CREATE TABLE IF NOT EXISTS tree_values (execution TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (execution, key))`,
  `CREATE TABLE IF NOT EXISTS tree_alarms (execution TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS tree_alarms_at ON tree_alarms (at)`
]

/**
 * When work is due again if the object is reset before its alarm ends: the
 * first delay of `ExecutionObject.retryPolicy`, so a reset costs this host what
 * it costs an object per execution.
 */
const watchdogMs = 1_000

/** Longest the pump waits without looking at the rows again. */
const idleMs = 15_000

/** The handlers of one execution inside the object. */
interface Held {
  readonly start: (intent: ExecutionObject.Intent) => Effect.Effect<unknown, ExecutionObject.IntentConflict>
  readonly wake: () => Effect.Effect<boolean>
  readonly cancel: () => Effect.Effect<void, unknown>
  readonly alarm: () => Effect.Effect<ExecutionObject.Outcome>
}

export const make = (raw: RawStorage, options: {
  readonly flows: ReadonlyArray<Flow.Any>
  readonly runtime: (
    intent: ExecutionObject.Intent
  ) => Layer.Layer<ExecutionObject.Services, unknown, SqlClient.SqlClient>
  readonly driveBudgetMs?: number | undefined
}) => {
  for (const statement of schema) raw.sql.exec(statement)

  // One client for the object: its semaphore is what keeps one execution's
  // statements out of another's open transaction.
  const scope = Scope.makeUnsafe()
  let client: Promise<SqlClient.SqlClient> | undefined
  const connect = Effect.promise(() =>
    client ??= Effect.runPromise(
      Layer.buildWithScope(ObjectDatabase.layer(raw), scope).pipe(
        Effect.map((context) => Context.get(context, SqlClient.SqlClient))
      )
    )
  )

  /** Wakes a running pump when a row's alarm moves; `moved` keeps a move that lands while it is not waiting. */
  let moved = false
  let notify: (() => void) | undefined

  const operations = (sql: SqlClient.SqlClient, execution: string): ExecutionObject.Storage => ({
    get: <A>(key: string) =>
      sql<{ value: string }>`SELECT value FROM tree_values WHERE execution = ${execution} AND key = ${key}`.pipe(
        Effect.map((found) => found[0] === undefined ? undefined : JSON.parse(found[0].value) as A),
        Effect.orDie
      ),
    put: (key, value) =>
      sql`INSERT INTO tree_values (execution, key, value) VALUES (${execution}, ${key}, ${JSON.stringify(value)})
          ON CONFLICT (execution, key) DO UPDATE SET value = excluded.value`.pipe(Effect.asVoid, Effect.orDie),
    delete: (key) =>
      sql`DELETE FROM tree_values WHERE execution = ${execution} AND key = ${key} RETURNING key`.pipe(
        Effect.map((gone) => gone.length > 0),
        Effect.orDie
      ),
    setAlarm: (at) =>
      sql`INSERT INTO tree_alarms (execution, at) VALUES (${execution}, ${at})
          ON CONFLICT (execution) DO UPDATE SET at = excluded.at`.pipe(
        Effect.andThen(Effect.sync(() => {
          moved = true
          notify?.()
        })),
        Effect.orDie
      ),
    deleteAlarm: () => sql`DELETE FROM tree_alarms WHERE execution = ${execution}`.pipe(Effect.asVoid, Effect.orDie)
  })

  const storageFor = (sql: SqlClient.SqlClient, execution: string): ExecutionObject.Storage => ({
    ...operations(sql, execution),
    transaction: (body) => sql.withTransaction(body(operations(sql, execution)))
  })

  const objects = new Map<string, Held>()
  const compose = (sql: SqlClient.SqlClient, execution: string): Held =>
    ExecutionObject.make(storageFor(sql, execution), {
      flows: options.flows,
      runtime: (intent) => options.runtime(intent).pipe(Layer.provide(Layer.succeed(SqlClient.SqlClient, sql))),
      driveBudgetMs: options.driveBudgetMs,
      router: {
        start: (intent) => Effect.asVoid(objectFor(sql, intent.executionId).start(intent)),
        wake: (id) => Effect.asVoid(objectFor(sql, id).wake())
      }
    })
  const objectFor = (sql: SqlClient.SqlClient, execution: string): Held => {
    let object = objects.get(execution)
    if (object === undefined) objects.set(execution, object = compose(sql, execution))
    return object
  }

  const next = (excluding: ReadonlySet<string>) =>
    rows<{ execution: string; at: number }>(raw, `SELECT execution, at FROM tree_alarms ORDER BY at`)
      .filter((row) => !excluding.has(row.execution))

  /** Points the object's one alarm at the earliest row. */
  const arm = Effect.promise(async () => {
    const earliest = next(new Set())[0]
    await (earliest === undefined ? raw.deleteAlarm() : raw.setAlarm(earliest.at))
  })

  return {
    begin: (intent: ExecutionObject.Intent) =>
      Effect.gen(function*() {
        const sql = yield* connect
        yield* objectFor(sql, intent.executionId).start(intent)
        yield* arm
      }),
    cancel: (execution: string) =>
      Effect.gen(function*() {
        const sql = yield* connect
        yield* objectFor(sql, execution).cancel()
        yield* arm
      }),

    /** One alarm: drives every due execution side by side until none is due. */
    alarm: (settled: (execution: string, outcome: ExecutionObject.Outcome) => void) =>
      Effect.gen(function*() {
        const sql = yield* connect
        // Found by this alarm if the object is reset while the pump runs; it waits for the pump otherwise.
        yield* Effect.promise(() => raw.setAlarm(Date.now() + watchdogMs))
        const services = yield* Effect.context<never>()
        const running = new Map<string, Promise<void>>()
        while (true) {
          moved = false
          for (const row of next(new Set(running.keys()))) {
            const now = Date.now()
            if (row.at > now) break
            const guard = now + watchdogMs
            yield* sql`UPDATE tree_alarms SET at = ${guard} WHERE execution = ${row.execution}`
            running.set(
              row.execution,
              Effect.runPromiseExitWith(services)(
                objectFor(sql, row.execution).alarm().pipe(
                  Effect.tap(() => sql`DELETE FROM tree_alarms WHERE execution = ${row.execution} AND at = ${guard}`)
                )
              ).then((exit) => {
                running.delete(row.execution)
                if (Exit.isSuccess(exit)) settled(row.execution, exit.value)
              })
            )
          }
          if (running.size === 0) break
          const upcoming = next(new Set(running.keys()))[0]
          yield* Effect.promise(() =>
            new Promise<void>((resolve) => {
              if (moved) return resolve()
              const timer = setTimeout(
                () => notify?.(),
                upcoming === undefined ? idleMs : Math.min(idleMs, Math.max(0, upcoming.at - Date.now()))
              )
              notify = () => {
                notify = undefined
                clearTimeout(timer)
                resolve()
              }
              void Promise.race(running.values()).then(() => notify?.())
            })
          )
        }
        yield* arm
      })
  }
}
