/** The original SQLite score store over one file. */

import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import * as SqlScoreStore from "@smthrs/scorers/SqlScoreStore"
import { Layer } from "effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

/** A new file name in a new directory. Nothing here deletes it. */
export const fresh = (): string => join(mkdtempSync(join(tmpdir(), "port-4391-")), "scores.db")

export const layer = (filename: string) =>
  SqlScoreStore.layer.pipe(
    // Empty settings keep a `DATABASE_URL` in the environment from being used.
    Layer.provide(DurableWriter.layer().pipe(Layer.provideMerge(NodeDatabase.layer({ filename, settings: {} }))))
  )
