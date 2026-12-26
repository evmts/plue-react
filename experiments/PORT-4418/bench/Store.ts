/** The published stores over one SQLite file, with the experiment's own tables beside them. */

import { DurableWriter } from "@smthrs/database"
import * as DatabaseMigrations from "@smthrs/database/Migrations"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import { Migrations, RunCatalogRead, RunChangeFeed, RunInspection } from "@smthrs/engine-store"
import * as RunStore from "@smthrs/run-store/RunStore"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as CauseIndex from "../src/CauseIndex.ts"
import type { Facets } from "../src/Failure.ts"
import * as IndexedSql from "../src/IndexedSql.ts"

/** The facets every fixture's runs carry, named once for each approach. */
export const facets: Facets = {
  version: "1",
  of: ({ payload }) => {
    const { model, region } = (payload ?? {}) as { model?: unknown; region?: unknown }
    return {
      ...(typeof region === "string" ? { region } : {}),
      ...(typeof model === "string" ? { model } : {})
    }
  }
}
export const facetPaths: IndexedSql.FacetPaths = { region: "$.payload.region", model: "$.payload.model" }

export interface Options {
  /** Which experimental tables or indexes to install. */
  readonly install?: ReadonlyArray<"causes" | "indexes">
  readonly page?: number
}

/** Every read and write the comparison uses, over one connection. */
export const layer = (filename: string, options: Options = {}) => {
  const sets = [
    ...Migrations.sets,
    ...(options.install?.includes("causes") ? [CauseIndex.migrations] : []),
    ...(options.install?.includes("indexes") ? [IndexedSql.migrations(facetPaths)] : [])
  ]
  const database = NodeDatabase.layer({ filename, busyTimeout: 5_000 })
  const reads = Layer.mergeAll(RunChangeFeed.layer, RunCatalogRead.layer, RunInspection.layer, RunStore.layer)
  return reads.pipe(
    Layer.provideMerge(DurableWriter.layer()),
    Layer.provideMerge(DatabaseMigrations.layer(sets)),
    Layer.provideMerge(database)
  )
}

type Provided = Layer.Success<ReturnType<typeof layer>>

/** Runs one program over the file. */
export const run = <A, E>(filename: string, options: Options, program: Effect.Effect<A, E, Provided>): Promise<A> =>
  Effect.runPromise(program.pipe(Effect.provide(layer(filename, options)), Effect.scoped) as Effect.Effect<A, E>)

export const causeIndex = (page?: number) => CauseIndex.make({ facets, ...(page === undefined ? {} : { page }) })
