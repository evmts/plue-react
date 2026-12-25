/**
 * `smthrs gc` keeps what its retention window promises to keep.
 *
 * The window is the only thing between an operator's recent history and an
 * irreversible delete, so it is checked through the command itself, over the
 * two databases a real project migrates. Every run here was created long
 * before any window opens: only the time it finished may decide its fate.
 */
import { NodeCrypto, NodeServices } from "@effect/platform-node"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import { NodeRuntime } from "@smthrs/platform-node"
import { Effect } from "effect"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, expect, it } from "vitest"
import * as ControlDatabaseMigrations from "../src/internal/ControlDatabaseMigrations.ts"
import { invoke } from "./support/unified-cli.ts"

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour

const stores = ["control.db", "engine.db"] as const

const roots: Array<string> = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const on = <A>(root: string, store: string, body: (database: DatabaseSync) => A): A => {
  const database = new DatabaseSync(join(root, ".flows", store))
  try {
    return body(database)
  } finally {
    database.close()
  }
}

/** A migrated project whose two databases each hold a suspended run, settled runs and one event per run. */
const project = async (finishedAgo: Readonly<Record<string, number>>): Promise<string> => {
  const root = mkdtempSync(join(tmpdir(), "smithers-gc-window-"))
  roots.push(root)
  const flows = join(root, ".flows")
  mkdirSync(flows)
  await Effect.runPromise(Effect.void.pipe(
    Effect.provide(NodeRuntime.storage(join(flows, "engine.db"), flows)),
    Effect.provide(NodeServices.layer),
    Effect.provide(NodeCrypto.layer)
  ))
  await Effect.runPromise(Effect.void.pipe(
    Effect.provide(ControlDatabaseMigrations.layer),
    Effect.provide(NodeDatabase.layer({ filename: join(flows, "control.db") }))
  ))
  const now = Date.now()
  for (const store of stores) {
    on(root, store, (database) => {
      const run = database.prepare(
        "INSERT INTO flows_runs(run_id,status,created_at_ms,finished_at_ms,state_json) VALUES(?,?,?,?,'{}')"
      )
      const event = database.prepare(
        `INSERT INTO flows_journal_events(
          run_id,seq,event_id,source_id,source_seq,emitted_at_ms,event_type,payload_json,meta_json
        ) VALUES(?,1,?,'fixture',1,0,'example.output','{}','{}')`
      )
      for (const [runId, ago] of Object.entries(finishedAgo)) {
        run.run(runId, "completed", now - 365 * day, now - ago)
        event.run(runId, `event-${runId}`)
      }
      // Never sweep a suspended run just because it started before the window.
      run.run("suspended", "suspended", now - 365 * day, null)
      event.run("suspended", "event-suspended")
    })
  }
  return root
}

/** The runs, and the runs with journal history, that each database still holds. */
const history = (root: string) =>
  stores.map((store) =>
    on(root, store, (database) => ({
      store,
      runs: database.prepare("SELECT run_id FROM flows_runs ORDER BY run_id").all().map((row) => row["run_id"]),
      journals: database.prepare("SELECT DISTINCT run_id FROM flows_journal_events ORDER BY run_id").all()
        .map((row) => row["run_id"])
    }))
  )

const holding = (...runs: ReadonlyArray<string>) => stores.map((store) => ({ store, runs, journals: runs }))

it.each([
  { window: "the default thirty days", flags: [], kept: 29 * day, expired: 31 * day },
  { window: "2w", flags: ["--older-than", "2w"], kept: 13 * day, expired: 15 * day },
  { window: "36h", flags: ["--older-than", "36h"], kept: 35 * hour, expired: 37 * hour },
  { window: "90m", flags: ["--older-than", "90m"], kept: 80 * minute, expired: 100 * minute }
])("deletes only runs that finished before $window, and previews exactly those", async ({ expired, flags, kept }) => {
  const root = await project({ expired, kept })
  const gc = async (mode: string) => {
    const result = await invoke(["gc", ...flags, mode, "--root", root, "--json"])
    expect(result.codes, result.stdout + result.stderr).toEqual([])
    const swept = JSON.parse(result.stdout) as { readonly reports: ReadonlyArray<{ readonly runs: unknown }> }
    return swept.reports.map((report) => report.runs)
  }

  expect(await gc("--dry-run")).toEqual([["expired"], ["expired"]])
  expect(history(root)).toEqual(holding("expired", "kept", "suspended"))

  expect(await gc("--yes")).toEqual([["expired"], ["expired"]])
  expect(history(root)).toEqual(holding("kept", "suspended"))
})
