/**
 * The database's worker: SQLite on OPFS behind `@smthrs/platform-browser`'s own connection, so its write-ahead log
 * settings, its write coalescing, its receipts and its authorizer all apply to what is measured. One tab, no election.
 */
import * as Effect from "effect/Effect"
import * as BrowserSqlite from "../../../../packages/smithers/flows/platform-browser/src/BrowserSqlite.ts"
import * as SqlConnection from "../../../../packages/smithers/flows/platform-browser/src/internal/SqlConnection.ts"
import * as SqlProtocol from "../../../../packages/smithers/flows/platform-browser/src/internal/SqlProtocol.ts"

const owner = crypto.randomUUID()
Effect.runFork(Effect.scoped(Effect.gen(function*() {
  const database = yield* BrowserSqlite.open("app.db")
  const connection = yield* SqlConnection.make(database)
  for (
    const table of [
      `${SqlProtocol.commits} (client TEXT PRIMARY KEY, opened INTEGER NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID`,
      `${SqlProtocol.replies} (client TEXT PRIMARY KEY, request INTEGER NOT NULL, rows TEXT NOT NULL) WITHOUT ROWID`
    ]
  ) yield* connection.run("leader", `CREATE TABLE IF NOT EXISTS ${table}`, [], false)
  const run = Effect.runPromiseWith(yield* Effect.context<never>())
  let open = false
  let number = 0
  let queue: Promise<void> = Promise.resolve()
  self.onmessage = ({ data }: MessageEvent<{ id: number; sql: string; params: ReadonlyArray<unknown> }>) => {
    queue = queue.then(async () => {
      try {
        const request = { id: ++number, at: Date.now(), undecided: false }
        const result = await run(connection.run(owner, data.sql, data.params, open, request))
        open = result.open
        self.postMessage({ id: data.id, rows: result.rows })
      } catch (error) {
        open = connection.isOpen(owner)
        const reason = (error as { reason?: { cause?: unknown } }).reason?.cause
        self.postMessage({ id: data.id, error: String(reason ?? error) })
      }
    })
  }
  self.postMessage({ ready: true })
  return yield* Effect.never
})).pipe(Effect.provide(BrowserSqlite.layerSqlite({
  directory: "port-4165",
  build: {
    module: () => import("@journeyapps/wa-sqlite/dist/wa-sqlite.mjs"),
    wasm: async () => (await fetch("/wa-sqlite.wasm")).arrayBuffer()
  }
}))))
