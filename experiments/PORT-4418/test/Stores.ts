/** Throwaway stores for the tests, in a new directory under `TMPDIR` that is left behind. */

import * as Effect from "effect/Effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import * as Fixture from "../bench/Fixture.ts"
import * as Store from "../bench/Store.ts"
import type * as CauseIndex from "../src/CauseIndex.ts"
import type * as IndexedSql from "../src/IndexedSql.ts"

const directory = mkdtempSync(join(tmpdir(), "port-4418-"))
let stores = 0
export const install = ["causes", "indexes"] as const
const messages = await Fixture.provoke(200)

export const store = async (runs = 0, shape: Partial<Fixture.Shape> = {}): Promise<string> => {
  const filename = join(directory, `${stores++}.db`)
  await Store.run(filename, { install }, Effect.void)
  if (runs > 0) Fixture.fill(filename, runs, messages, { ...Fixture.everyday, ...shape })
  return filename
}

const all = { limit: 1_000_000 }

/** Everything an approach can answer, in the oracle's shape. */
export const everything = (service: Pick<CauseIndex.Service, "causes" | "explain" | "openRuns"> | IndexedSql.Service) =>
  Effect.gen(function*() {
    const { causes } = yield* service.causes(all)
    const open: Record<string, unknown> = {}
    const explained: Record<string, unknown> = {}
    for (const { id } of causes) {
      open[id] = yield* service.openRuns(id, all)
      explained[id] = yield* service.explain(id)
    }
    return { causes, open, explained }
  })

export const indexed = (filename: string, page?: number) =>
  Store.run(filename, { install }, Effect.flatMap(Store.causeIndex(page), everything))

/** The index's own rows, whichever order they were written in. */
export const contents = (filename: string) => {
  const db = new DatabaseSync(filename, { readOnly: true })
  const rows = ["cursor", "shapes", "runs", "cells"].map((table) =>
    db.prepare(`SELECT * FROM flows_cause_${table}`).all().map((row) => JSON.stringify(row)).sort())
  db.close()
  return rows
}

export const sql = (filename: string, text: string) => {
  const db = new DatabaseSync(filename)
  db.exec("PRAGMA busy_timeout = 5000")
  db.exec(text)
  db.close()
}

/** Throws the index away, so the next read rebuilds it from the engine's rows. */
export const forget = (filename: string) => sql(filename, "DELETE FROM flows_cause_cursor")

export const rebuilt = async (filename: string) => {
  forget(filename)
  await indexed(filename)
  return contents(filename)
}
