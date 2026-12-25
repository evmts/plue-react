/** The real wa-sqlite build on its in-memory VFS, through the package's own `BrowserSqlite.make`. */
import * as WaSqlite from "@journeyapps/wa-sqlite"
import { MemoryVFS } from "@journeyapps/wa-sqlite/src/examples/MemoryVFS.js"
import { BrowserSqlite } from "@smthrs/platform-browser"
import * as Effect from "effect/Effect"
import * as Reactivity from "effect/reactivity/Reactivity"
import { readFileSync } from "node:fs"

export const open = Effect.gen(function*() {
  const { default: factory } = yield* Effect.promise(() => import("@journeyapps/wa-sqlite/dist/wa-sqlite.mjs"))
  const module = yield* Effect.promise(() => factory({ wasmBinary: readFileSync(process.env.PORT_4414_WASM!) }))
  const sqlite3 = WaSqlite.Factory(module)
  sqlite3.vfs_register(new MemoryVFS("memory", module), false)
  const db = yield* Effect.acquireRelease(
    Effect.promise(() => sqlite3.open_v2("engine.db", undefined, "memory")),
    (db) => Effect.promise(() => sqlite3.close(db))
  )
  return yield* BrowserSqlite.make({ sqlite3, db }).pipe(Effect.provide(Reactivity.layer))
})
