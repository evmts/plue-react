/** Node's SQLite as the database handle a tab gives `Persistence.layer`. */
import { createBrowserWASQLitePersistence } from "@tanstack/browser-db-sqlite-persistence"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { Persistence } from "../../../packages/effect-tanstack-db/src/index.ts"

export const open = (path: string) => {
  const database = new DatabaseSync(path)
  database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL")
  let failing: ((sql: string) => boolean) | undefined
  return {
    execute: async <T>(sql: string, params: ReadonlyArray<unknown> = []): Promise<ReadonlyArray<T>> => {
      if (failing?.(sql)) throw new Error("injected fault")
      const statement = database.prepare(sql)
      if (statement.columns().length > 0) return statement.all(...params as Array<SQLInputValue>) as Array<T>
      statement.run(...params as Array<SQLInputValue>)
      return []
    },
    close: () => database.close(),
    failWhen: (when: ((sql: string) => boolean) | undefined) => {
      failing = when
    }
  }
}
export type NodeDatabase = ReturnType<typeof open>

/** One program over the file at `path`: closing it and opening the next is a reload. */
export const program = <A, E>(
  path: string,
  body: (database: NodeDatabase) => Effect.Effect<A, E, Persistence.Persistence | Scope.Scope>
): Promise<A> => {
  const database = open(path)
  return Effect.runPromise(
    Effect.scoped(body(database)).pipe(Effect.provide(Persistence.layer({
      open: () => database,
      make: (database) => createBrowserWASQLitePersistence({ database })
    })))
  )
}
