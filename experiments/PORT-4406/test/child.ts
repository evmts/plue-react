/**
 * A process for the tests to kill or to race against: `node child.ts <what> <file> [argument]`.
 *
 * - `die-before-commit <pack|thaw>` sends itself SIGKILL when every statement of its first transaction has run and
 *   COMMIT has not.
 * - `churn` packs and thaws every run until it is killed, saying when a transaction opens and closes.
 * - `append <count>` writes that many events across the runs, through the packed journal.
 */

import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as SqlClient from "effect/sql/SqlClient"
import { writeSync } from "node:fs"
import { Journal, type JournalEvent } from "../../../packages/smithers/flows/journal/src/index.ts"
import * as setup from "../bench/setup.ts"
import * as PackedHistory from "../src/PackedHistory.ts"

const [what, filename, argument] = process.argv.slice(2) as [string, string, string | undefined]
const everything = { idleBefore: setup.always, rowsPerSegment: 256 }

/** Wraps each transaction the packed history opens. */
const observed = (around: DurableWriter.Service["write"] extends infer Write ? (write: Write) => Write : never) =>
  PackedHistory.layer.pipe(Layer.provide(Layer.effect(
    DurableWriter.DurableWriter,
    Effect.map(DurableWriter.DurableWriter, (writer) => DurableWriter.DurableWriter.of({ write: around(writer.write) }))
  )))

const runIds = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const found = yield* sql<{ readonly runId: string }>`
    SELECT DISTINCT run_id AS "runId" FROM flows_journal_events UNION SELECT run_id FROM flows_history_extents`
  return found.map(({ runId }) => runId)
})

const programs: Record<string, () => Effect.Effect<unknown, unknown>> = {
  "die-before-commit": () => {
    const dying = observed((write) => (effect, options) =>
      write(Effect.tap(effect, () => Effect.sync(() => process.kill(process.pid, "SIGKILL"))), options)
    )
    return Effect.gen(function*() {
      const history = yield* PackedHistory.PackedHistory
      if (argument === "pack") return yield* history.pack(everything)
      return yield* history.thaw((yield* runIds)[0]!)
    }).pipe(Effect.provide(setup.packed(filename, dying)), Effect.scoped)
  },
  churn: () => {
    const say = (text: string) => Effect.sync(() => writeSync(1, text))
    const telling = observed((write) => (effect, options) =>
      say("(").pipe(Effect.andThen(write(effect, options)), Effect.tap(() => say(")")))
    )
    return Effect.gen(function*() {
      const history = yield* PackedHistory.PackedHistory
      const runs = yield* runIds
      for (;;) {
        yield* history.pack(everything)
        yield* Effect.forEach(runs, history.thaw)
      }
    }).pipe(Effect.provide(setup.packed(filename, telling)), Effect.scoped)
  },
  append: () =>
    Effect.gen(function*() {
      const journal = yield* Journal.Journal
      const runs = yield* runIds
      let accepted = 0
      for (let at = 0; at < Number(argument); at++) {
        const receipt = yield* journal.emitDurableUnfenced({
          runId: runs[at % runs.length],
          sourceId: "append",
          eventType: "append",
          payload: at,
          meta: {}
        } as unknown as JournalEvent.Input)
        if (receipt._tag === "Accepted") accepted++
        yield* Effect.sleep("40 millis")
      }
      writeSync(1, String(accepted))
    }).pipe(Effect.provide(setup.packed(filename)), Effect.scoped)
}

await setup.run(programs[what]!())
