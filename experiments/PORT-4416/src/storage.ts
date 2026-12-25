/** The slice of a Durable Object's storage the hosts use, and its adapter to `ExecutionObject.Storage`. */
import type { ExecutionObject, ObjectDatabase } from "@smthrs/platform-cloudflare"
import * as Effect from "effect/Effect"

/** The key-value and alarm operations a transaction of the storage offers too. */
export interface RawOperations {
  get(key: string): Promise<unknown>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<boolean>
  getAlarm(): Promise<number | null>
  setAlarm(scheduledTime: number): Promise<void>
  deleteAlarm(): Promise<void>
}

/** `ctx.storage` of a SQLite-backed Durable Object. */
export type RawStorage = RawOperations & ObjectDatabase.Storage & {
  transaction<A>(body: (transaction: RawOperations) => Promise<A>): Promise<A>
  transactionSync<A>(body: () => A): A
  sync(): Promise<void>
}

const operations = (raw: RawOperations): ExecutionObject.Storage => ({
  get: <A>(key: string) => Effect.promise(() => raw.get(key) as Promise<A | undefined>),
  put: (key, value) => Effect.promise(() => raw.put(key, value)),
  delete: (key) => Effect.promise(() => raw.delete(key)),
  setAlarm: (scheduledTime) => Effect.promise(() => raw.setAlarm(scheduledTime)),
  deleteAlarm: () => Effect.promise(() => raw.deleteAlarm())
})

/** The adapter the package's quickstart documents. */
export const storageOf = (raw: RawStorage): ExecutionObject.Storage => ({
  ...operations(raw),
  transaction: (body) =>
    Effect.promise((signal) =>
      raw.transaction((transaction: RawOperations) => Effect.runPromise(body(operations(transaction)), { signal }))
    )
})

/** Runs one statement and reads its rows. */
export const rows = <T>(storage: ObjectDatabase.Storage, query: string, ...bindings: Array<unknown>): Array<T> =>
  storage.sql.exec(query, ...bindings).toArray() as unknown as Array<T>
