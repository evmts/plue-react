/**
 * One application process on the real package: `NodeDatabase`, `DurableWriter`
 * and `Migrations` from `packages/smithers/flows/database`. Every write reads
 * the last row and inserts the next link of a hash chain, so any lost,
 * repeated or reordered commit breaks the chain a reader can recompute.
 *
 *   node host.ts <database> <name> <writes> <mode> [archive] [poll-ms]
 *
 * mode: plain (no follower), async (follower beside it), acked (writes wait for it)
 */
import { Effect, Layer } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { createHash } from "node:crypto"
import * as DurableWriter from "../../../packages/smithers/flows/database/src/DurableWriter.ts"
import * as Migrations from "../../../packages/smithers/flows/database/src/Migrations.ts"
import * as NodeDatabase from "../../../packages/smithers/flows/database/src/node/NodeDatabase.ts"
import * as StoreTimeline from "../src/StoreTimeline.ts"

export const link = (previous: string, writer: string, body: string) =>
  createHash("sha256").update(`${previous}\n${writer}\n${body}`).digest("hex")

export const chainSet: Migrations.MigrationSet = {
  namespace: "chain",
  idOffset: 0,
  migrations: {
    "0001_initial": Effect.gen(function*() {
      const sql = yield* SqlClient.SqlClient
      yield* sql`CREATE TABLE links (rev INTEGER PRIMARY KEY, writer TEXT NOT NULL, body TEXT NOT NULL, hash TEXT NOT NULL)`
      yield* sql`CREATE INDEX links_writer ON links (writer, rev)`
    })
  }
}

/** The store as an application composes it, with or without a timeline. */
export const store = (filename: string, mode: string, directory: string, pollMillis?: number) => {
  const database = Layer.provideMerge(
    Migrations.layer([chainSet]),
    Layer.provideMerge(DurableWriter.layer(), NodeDatabase.layer({ filename }))
  )
  if (mode === "plain") return database
  const followed = Layer.provideMerge(StoreTimeline.layer({ filename, directory, pollMillis }), database)
  return mode === "acked" ? Layer.provideMerge(StoreTimeline.layerWriter, followed) : followed
}

/** Appends one link; answers its revision once `DurableWriter` says it committed. */
export const append = (name: string, i: number) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const writer = yield* DurableWriter.DurableWriter
    return yield* writer.write(Effect.gen(function*() {
      const [last] = yield* sql<{ rev: number; hash: string }>`SELECT rev, hash FROM links ORDER BY rev DESC LIMIT 1`
      const rev = (last?.rev ?? 0) + 1
      const body = `${name} ${i} ${"payload ".repeat(20 + (i % 40))}`
      yield* sql`INSERT INTO links ${sql.insert({ rev, writer: name, body, hash: link(last?.hash ?? "", name, body) })}`
      return rev
    }))
  })

if (import.meta.main) {
  const [filename, name, writes, mode, directory, poll] = process.argv.slice(2)
  const program = Effect.gen(function*() {
    if (mode !== "plain") {
      const timeline = yield* StoreTimeline.StoreTimeline
      process.stdout.write(`follower ${timeline.pid()}\n`)
    }
    for (let i = 0; i < Number(writes); i++) process.stdout.write(`${yield* append(name!, i)}\n`)
  })
  const layer = store(filename!, mode!, directory ?? "", poll === undefined ? undefined : Number(poll)) as Layer.Layer<
    DurableWriter.DurableWriter | SqlClient.SqlClient | StoreTimeline.StoreTimeline
  >
  await Effect.runPromise(Effect.scoped(Effect.provide(program, layer)))
}
