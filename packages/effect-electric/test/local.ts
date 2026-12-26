import { type Outbox, Persistence } from "@smthrs/effect-tanstack-db"
import { BrowserCollectionCoordinator, createBrowserWASQLitePersistence } from "@tanstack/browser-db-sqlite-persistence"
import { createPersistedTableName } from "@tanstack/db-sqlite-persistence-core"
import { Effect, Option, Schedule } from "effect"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { sqlite } from "./sqlite.ts"

/** Retries `check` every 20 ms for up to 10 s. */
export const eventually = (check: () => boolean): Effect.Effect<void> =>
  Effect.suspend(() => (check() ? Effect.void : Effect.fail("not yet"))).pipe(
    Effect.retry({ schedule: Schedule.spaced("20 millis"), times: 500 }),
    Effect.orDie
  )

/** A SQLite file of the test's own. */
export const databaseFile = () => join(tmpdir(), `effect-electric-${crypto.randomUUID()}.sqlite`)

/**
 * `Persistence` over a SQLite file in Node, through TanStack DB's own browser persistence: its database is
 * node:sqlite, as a tab's is OPFS.
 */
export const persistenceOn = (path: string, device?: string, makeCoordinator?: () => BrowserCollectionCoordinator) =>
  Persistence.layer({
    open: () => sqlite(path),
    make: (database, coordinator) =>
      createBrowserWASQLitePersistence({ database, ...(coordinator ? { coordinator } : {}) }),
    ...(device === undefined ? {} : {
      coordinator: makeCoordinator ?? (() => new BrowserCollectionCoordinator({ dbName: device })),
      lock: deviceLocks(device)
    })
  })

// The host's real Web Locks, shared by programs on one test device. No lock is stolen in these suites.
const deviceLocks = (device: string): Outbox.Lock => {
  const request = (name: string, ifAvailable: boolean) =>
    Effect.acquireRelease(
      Effect.callback<(() => void) | undefined>((resume, signal) => {
        void navigator.locks.request(`${device}/${name}`, ifAvailable ? { ifAvailable: true } : { signal }, (held) => {
          if (held === null) return void resume(Effect.succeed(undefined))
          return new Promise<void>((release) => resume(Effect.succeed(release)))
        }).catch(() => undefined)
      }).pipe(Effect.interruptible),
      (release) => Effect.sync(() => release?.())
    ).pipe(Effect.map((release) => release === undefined ? Option.none() : Option.some({ lost: Effect.never })))
  return {
    hold: (name) => Effect.map(request(name, false), Option.getOrThrow),
    tryHold: (name) => request(name, true)
  }
}

/**
 * How many rows of collection `id` the SQLite file at `path` holds, read on a connection of its own. A synced row is
 * stored a moment after the collection shows it, so a test that closes a program waits for this first.
 */
export const storedRows = (path: string, id: string): number => {
  const database = new DatabaseSync(path)
  try {
    const table = createPersistedTableName(id)
    const found = database.prepare("select name from sqlite_master where type = 'table' and name = ?").get(table)
    if (found === undefined) return 0
    const count = database.prepare(`select count(*) as n from ${table}`).get()
    if (count === undefined) throw new Error("Missing SQLite row count")
    return Number(count.n)
  } finally {
    database.close()
  }
}
