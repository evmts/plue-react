/** Stands in for the package's `SqlJournal` module under `suite.config.ts`. */

import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as SqlClient from "effect/sql/SqlClient"
import * as Journal from "../../../packages/smithers/flows/journal/src/Journal.ts"
import * as SqlConsensus from "../../../packages/smithers/flows/journal/src/SqlConsensus.ts"
import * as Real from "../../../packages/smithers/flows/journal/src/SqlJournal.ts"
import * as PackedHistory from "../src/PackedHistory.ts"
import * as PackedJournal from "../src/PackedJournal.ts"

export * from "../../../packages/smithers/flows/journal/src/SqlJournal.ts"

/** Real time, because the suite runs on a test clock. */
const patience = Effect.promise(() => new Promise<void>((resolve) => void setTimeout(resolve, 500)))

/**
 * Packs everything before each call made outside a transaction, so that every call meets a packed run. A call that
 * another fiber's transaction waits for goes ahead without, as it would if a pass ran on its own.
 */
const eagerly = (journal: Journal.Service) =>
  Effect.gen(function*() {
    const history = yield* PackedHistory.PackedHistory
    const sql = yield* SqlClient.SqlClient
    const pack = Effect.flatMap(Effect.serviceOption(sql.transactionService), (open) =>
      Option.isSome(open)
        ? Effect.void
        : Effect.raceFirst(
          Effect.ignore(history.pack({ idleBefore: Number.MAX_SAFE_INTEGER, rowsPerSegment: 8 })),
          patience
        ))
    return Journal.make({
      ...journal,
      emitDurable: (input, owner) => Effect.andThen(pack, journal.emitDurable(input, owner)),
      emitDurableUnfenced: (input) => Effect.andThen(pack, journal.emitDurableUnfenced(input)),
      entries: (options) => Effect.andThen(pack, journal.entries(options)),
      latestCheckpoint: (runId) => Effect.andThen(pack, journal.latestCheckpoint(runId)),
      checkpoint: (options, owner) => Effect.andThen(pack, journal.checkpoint(options, owner)),
      compact: (options, owner) => Effect.andThen(pack, journal.compact(options, owner))
    })
  })

export const make = (options: Real.SqlJournalOptions) =>
  Effect.gen(function*() {
    const inner = yield* Real.make(options)
    const history = yield* PackedHistory.make()
    return yield* PackedJournal.make.pipe(
      Effect.flatMap((journal) => process.env["PACK_EAGERLY"] === "1" ? eagerly(journal) : Effect.succeed(journal)),
      Effect.provideService(Journal.Journal, inner),
      Effect.provideService(PackedHistory.PackedHistory, history)
    )
  })

export const layerWith = (options: Real.SqlJournalOptions) => Layer.effect(Journal.Journal, make(options))

export const layer = (options: Real.SqlJournalOptions) => layerWith(options).pipe(Layer.provide(SqlConsensus.layer))
