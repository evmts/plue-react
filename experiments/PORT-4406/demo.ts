/** `node demo.ts` runs a flow 200 times on the real engine, then keeps its history three ways and asks each about run 1. */

import * as CacheStore from "@smthrs/step-cache/CacheStore"
import * as TimeTravel from "@smthrs/time-travel/TimeTravel"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import { statSync } from "node:fs"
import { join } from "node:path"
import { Journal, type JournalEvent } from "../../packages/smithers/flows/journal/src/index.ts"
import { executionId, runEngine } from "./bench/engine.ts"
import * as setup from "./bench/setup.ts"
import { PackedHistory } from "./src/PackedHistory.ts"

const directory = setup.freshDirectory()
const today = join(directory, "today.db")
await setup.run(runEngine(today, 200))

/** Folds run 1 with the published time-travel reader, and sends its first event again. */
const ask = Effect.gen(function*() {
  const journal = yield* Journal.Journal
  const runId = executionId(0) as JournalEvent.RunId
  const first = JSON.parse(setup.liveRows(today).find((row) => row.includes(`"run_id":"${runId}"`))!) as Record<
    string,
    any
  >
  const reader = yield* TimeTravel.ReadOnlyTimeTravel
  const replayed = yield* reader.replay(
    { runId, frame: { lineageId: JSON.parse(first["meta_json"]).lineageId, seq: 11 } } as TimeTravel.Position,
    { initial: 0, reduce: (total: number) => total + 1 }
  ).pipe(Effect.map((total) => `${total} events`), Effect.catch(({ message }) => Effect.succeed(message)))
  const again = yield* journal.emitDurableUnfenced({
    runId,
    sourceId: first["source_id"],
    sourceSeq: first["source_seq"],
    eventType: first["event_type"],
    payload: JSON.parse(first["payload_json"]),
    meta: JSON.parse(first["meta_json"])
  } as JournalEvent.Input)
  return `replay of run 1: ${replayed}\n    its first event sent again: ${again._tag} of sequence ${again.seq}`
})

const report = async (
  title: string,
  filename: string,
  journal: Layer.Layer<any, any>,
  before: Effect.Effect<unknown, any, any>
) => {
  await setup.run(before.pipe(Effect.provide(journal), Effect.scoped) as Effect.Effect<unknown>)
  const history = setup.inspect(filename, (database) => {
    database.exec("VACUUM")
    return Number(
      database.prepare(`SELECT SUM(pgsize) AS n FROM dbstat
      WHERE name LIKE '%flows_journal%' OR name LIKE '%flows_history%'`).get()!["n"]
    )
  })
  const reader = TimeTravel.readOnly.pipe(
    Layer.provide(CacheStore.layerNoop({ get: () => Effect.succeed(Option.none()) })),
    Layer.provideMerge(journal as Layer.Layer<Journal.Journal>)
  )
  const answer = await setup.run(ask.pipe(Effect.provide(reader), Effect.scoped) as Effect.Effect<string>)
  console.log(
    `${title}\n    history ${Math.round(history / 1024)} KiB of a ${
      Math.round(statSync(filename).size / 1024)
    } KiB file\n    ${answer}`
  )
}

const compacted = setup.copy(today, join(directory, "compacted.db"))
const packed = setup.copy(today, join(directory, "packed.db"))
await report("today", today, setup.current(today), Effect.void)
await report("today, compacted", compacted, setup.current(compacted), setup.compactAll)
await report(
  "packed",
  packed,
  setup.packed(packed),
  Effect.flatMap(PackedHistory, (history) => history.pack({ idleBefore: setup.always }))
)
