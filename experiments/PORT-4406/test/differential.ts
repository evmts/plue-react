/**
 * One random script of journal calls, run against the current package and against the packed journal, with packing,
 * thawing and restarts thrown in on the packed side. Everything a caller can observe is recorded and compared.
 */

import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import type * as Layer from "effect/Layer"
import * as Result from "effect/Result"
import * as SqlClient from "effect/sql/SqlClient"
import { join } from "node:path"
import { type Consensus, Journal, JournalEvent } from "../../../packages/smithers/flows/journal/src/index.ts"
import * as setup from "../bench/setup.ts"
import { random } from "../bench/workload.ts"

type Services = Consensus.Consensus | Journal.Journal | SqlClient.SqlClient
export type Open = (filename: string) => Layer.Layer<Services, unknown>
/** What the side under test does between calls. The current package does nothing. */
export type Upkeep = (kind: "pack" | "thaw", runId: string) => Effect.Effect<unknown, unknown, never>

const runIds = ["run-alpha-0001", "run-beta-0002", "r3"]
const sources = ["engine", "agent/run-alpha-0001/trace", "clock"]
const types = ["control.agent.turn-opened", "flows.engine.node-settled", "telemetry.log"]
const owners = ["first", "second"].map(setup.ownerOf)

/** The parts of an outcome a caller can act on. */
const outcome = (exit: Exit.Exit<unknown, unknown>): unknown => {
  if (Exit.isSuccess(exit)) return JSON.parse(JSON.stringify(exit.value ?? null))
  const found = Exit.findError(exit)
  if (Result.isFailure(found)) return { defect: String(exit.cause) }
  const { checkpointSeq, code, message } = found.success as Journal.JournalError
  return { code, ...(checkpointSeq === undefined ? {} : { checkpointSeq }), ...(code === undefined ? { message } : {}) }
}

export const script = async (options: {
  readonly seed: number
  readonly calls: number
  readonly open: Open
  readonly upkeep: Effect.Effect<Upkeep, never, any>
}): Promise<ReadonlyArray<string>> => {
  const source = random(options.seed)
  const filename = join(setup.freshDirectory(), "journal.db")
  const log: Array<string> = []
  let now = 1_790_000_000_000
  const past: Array<JournalEvent.Input> = []

  const input = (): JournalEvent.Input => {
    const again = past.length > 0 && source.below(4) === 0 ? source.pick(past) : undefined
    if (again !== undefined) {
      const kind = source.below(3)
      if (kind === 0) return again
      if (kind === 1) return { ...again, payload: { changed: source.below(5) } }
      // From here on the current package's own answer for this event depends on whether it has restarted since, so
      // the script leaves it alone. `journal.test.ts` pins that difference by itself.
      const same = (known: JournalEvent.Input) =>
        known.runId === again.runId && known.sourceId === again.sourceId && known.sourceSeq === again.sourceSeq
      past.splice(0, past.length, ...past.filter((known) => !same(known)))
      return { ...again, payload: { changed: 1 }, dedupe: "identity" }
    }
    const runId = source.pick(runIds) as JournalEvent.RunId
    const made = {
      runId,
      sourceId: source.pick(sources) as JournalEvent.SourceId,
      eventType: source.pick(types),
      payload: { runId, digest: source.hex(64), n: source.below(1_000), text: "é\n".repeat(source.below(40)) },
      meta: { lineageId: runId },
      ...(source.below(3) === 0 ? {} : { sourceSeq: source.below(60) as JournalEvent.SourceSeq })
    } as JournalEvent.Input
    if (made.sourceSeq !== undefined) past.push(made)
    return made
  }

  const call = Effect.gen(function*() {
    const journal = yield* Journal.Journal
    const kind = source.below(100)
    const runId = source.pick(runIds) as JournalEvent.RunId
    const owner = source.pick(owners)
    if (kind < 18) return ["lossy", yield* Effect.exit(journal.emitLossy(input())), yield* Effect.exit(journal.flush)]
    if (kind < 36) return ["durable", yield* Effect.exit(journal.emitDurable(input(), owner))]
    if (kind < 48) return ["unfenced", yield* Effect.exit(journal.emitDurableUnfenced(input()))]
    if (kind < 54) return ["deferred", yield* Effect.exit(journal.emitDeferred!(input(), owner))]
    if (kind < 60) {
      const [first, second] = [input(), input()]
      const abandon = source.below(3) === 0
      const body = Effect.gen(function*() {
        const receipts = [yield* journal.emitDurableUnfenced(first), yield* journal.emitDurable(second, owner)]
        return abandon ? yield* Effect.fail({ code: "abandoned" }) : receipts
      })
      return ["transact", yield* Effect.exit(journal.transact(body, { partition: first.runId }))]
    }
    if (kind < 66) {
      yield* setup.own(runId, owner)
      return ["own", runId, owner.nonce]
    }
    if (kind < 86) {
      const after = source.below(3) === 0 ? {} : { after: source.below(80) as JournalEvent.Seq }
      const order = source.pick([{}, { order: "asc" as const }, { order: "desc" as const }])
      const eventTypes = source.below(3) === 0 ? { eventTypes: [source.pick(types), "none.such"] } : {}
      const read = { runId, limit: 1 + source.below(30), ...after, ...order, ...eventTypes }
      return ["entries", JSON.stringify(read), yield* Effect.exit(journal.entries(read))]
    }
    if (kind < 90) {
      return ["heads", yield* Effect.exit(journal.heads!([...runIds, "absent"] as Array<JournalEvent.RunId>))]
    }
    if (kind < 93) return ["latest", yield* Effect.exit(journal.latestCheckpoint(runId))]
    if (kind < 95) {
      if (past.length === 0) return ["recorded", false]
      const known = source.pick(past)
      return ["recorded", yield* Effect.exit(journal.recall!(known.runId)), yield* journal.recorded!(known)]
    }
    if (kind < 97) {
      const at = { runId, seq: source.below(40) as JournalEvent.Seq, state: { folded: true } }
      return [
        "checkpoint",
        yield* Effect.exit(journal.checkpoint(at, owner)),
        yield* Effect.exit(journal.compact({ runId }, owner))
      ]
    }
    return ["flush", yield* Effect.exit(journal.flush)]
  })

  for (let done = 0; done < options.calls;) {
    // Each round is one process lifetime: the journal's in-memory state is lost between them.
    const round = Math.min(options.calls - done, 20 + source.below(60))
    done += round
    await setup.run(
      setup.clocked(
        () => now,
        Effect.gen(function*() {
          const upkeep = yield* options.upkeep
          for (let at = 0; at < round; at++) {
            now += source.below(3) === 0 ? 0 : source.between(1, 9_000)
            const kind = source.below(100)
            if (kind < 12) yield* upkeep("pack", "").pipe(Effect.orDie)
            else if (kind < 16) yield* upkeep("thaw", source.pick(runIds)).pipe(Effect.orDie)
            const [name, ...seen] = yield* call
            log.push(`${name} ${JSON.stringify(seen.map((value) => Exit.isExit(value) ? outcome(value) : value))}`)
          }
        }).pipe(Effect.provide(options.open(filename)), Effect.scoped)
      ) as Effect.Effect<void>
    )
  }
  return [
    ...log,
    ...await setup.run(
      Effect.gen(function*() {
        const upkeep = yield* options.upkeep
        yield* Effect.forEach(runIds, (runId) => upkeep("thaw", runId)).pipe(Effect.orDie)
      }).pipe(Effect.provide(options.open(filename)), Effect.scoped) as Effect.Effect<void>
    ).then(() => setup.liveRows(filename)),
    ...setup.inspect(
      filename,
      (database) =>
        ["flows_journal_dedup", "flows_journal_checkpoints"].flatMap((table) =>
          database.prepare(`SELECT * FROM ${table}`).all().map((row) => `${table} ${JSON.stringify(row)}`).sort()
        )
    )
  ]
}
