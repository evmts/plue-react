/**
 * An upgrade ruins the store and nobody took a backup. Go back anyway.
 *
 *   node demo.ts <empty directory>
 */
import { Effect, Layer } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { execFileSync } from "node:child_process"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath } from "node:url"
import * as StoreTimeline from "./src/StoreTimeline.ts"
import { append, store } from "./test/host.ts"

const directory = process.argv[2]!
const file = join(directory, "store.db")
const archive = join(directory, "archive")
const cli = (...args: ReadonlyArray<string>) => {
  process.stdout.write(`\n$ cli.ts ${args.map((arg) => arg.replace(`${directory}/`, "")).join(" ")}\n`)
  process.stdout.write(
    execFileSync(process.execPath, ["--no-warnings", fileURLToPath(new URL("./src/cli.ts", import.meta.url)), ...args])
  )
}

const program = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const timeline = yield* StoreTimeline.StoreTimeline
  for (let i = 0; i < 5; i++) yield* append("work", i)
  yield* timeline.sync
  // The "upgrade": a schema change that throws the history away.
  yield* sql.withTransaction(Effect.gen(function*() {
    yield* sql`DELETE FROM links WHERE rev < 5`
    yield* sql`ALTER TABLE links ADD COLUMN upgraded INTEGER`
  }))
  yield* timeline.sync
})
await Effect.runPromise(
  Effect.scoped(Effect.provide(program, store(file, "async", archive) as Layer.Layer<any, any, never>)) as Effect.Effect<void, unknown>
)

const count = (path: string) =>
  (new DatabaseSync(path, { readOnly: true }).prepare("SELECT count(*) AS n FROM links").get() as { n: number }).n
process.stdout.write(`after the upgrade the store holds ${count(file)} of 5 links\n`)
cli("log", archive)
cli("query", archive, "before-schema-change", "SELECT rev, writer FROM links")
cli("restore", archive, "before-schema-change", join(directory, "restored.db"))
process.stdout.write(`the restored store holds ${count(join(directory, "restored.db"))} of 5 links\n`)
