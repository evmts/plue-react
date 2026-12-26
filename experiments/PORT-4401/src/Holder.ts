/**
 * The holder's half: it stores each call, runs it through the package's own
 * `FlowProxyServer` handlers, and keeps the exit until the caller asks.
 *
 * No request stays open for a run. A holder that restarts asks its engine
 * again for every call it still owes, under the same execution id, so the
 * engine joins the run it recorded.
 */
import * as DurableWriter from "@smthrs/database/DurableWriter"
import { FlowProxy, FlowProxyServer } from "@smthrs/engine"
import type { Flow } from "@smthrs/flow"
import { Cause, Context, Effect, Exit, FiberMap, Layer, Schema } from "effect"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Rpc from "effect/rpc/Rpc"
import type * as RpcGroup from "effect/rpc/RpcGroup"
import * as SqlClient from "effect/sql/SqlClient"
import {
  batch,
  type Call,
  interrupted,
  isCancel,
  makePulse,
  maxBatch,
  refused,
  Rpcs,
  type Settlement
} from "./Protocol.ts"

interface InboxRow {
  readonly link: string
  readonly call_key: string
  readonly operation: string
  readonly execution_id: string
  readonly request_json: string
}

export interface HolderOptions {
  readonly prefix?: string
  readonly executionId?: FlowProxyServer.ExecutionIdScope
}

type Handler = (payload: unknown, options: object) => Effect.Effect<unknown, unknown>

const tables = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE IF NOT EXISTS courier_epoch (only INTEGER PRIMARY KEY CHECK (only = 1), epoch TEXT NOT NULL)`
  yield* sql`CREATE TABLE IF NOT EXISTS courier_inbox (
    link TEXT NOT NULL, call_key TEXT NOT NULL, operation TEXT NOT NULL, execution_id TEXT NOT NULL,
    request_json TEXT NOT NULL, settled_seq INTEGER, exit_json TEXT, PRIMARY KEY (link, call_key))`
  yield* sql`CREATE UNIQUE INDEX IF NOT EXISTS courier_inbox_settled ON courier_inbox (link, settled_seq)
    WHERE settled_seq IS NOT NULL`
  yield* sql`CREATE INDEX IF NOT EXISTS courier_inbox_run ON courier_inbox (link, execution_id)`
})

/** Runs calls through the served handlers and answers the courier's two requests. */
const make = (group: RpcGroup.RpcGroup<Rpc.Any>) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const writer = yield* DurableWriter.DurableWriter
    const context = yield* Effect.context<never>()
    const minted = yield* (yield* SecureRandom.SecureRandom).uuidV4()
    yield* writer.write(tables)
    yield* writer.write(sql`INSERT INTO courier_epoch (only, epoch) VALUES (1, ${minted})
      ON CONFLICT (only) DO NOTHING`)
    const epoch = (yield* sql<{ epoch: string }>`SELECT epoch FROM courier_epoch`)[0]!.epoch
    const running = yield* FiberMap.make<string>()
    const settled = makePulse()
    let closing = false
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        closing = true
      })
    )

    /** The call's exit as its own RPC codec writes it. */
    const answer = (row: InboxRow): Effect.Effect<string> => {
      const rpc = group.requests.get(row.operation) as unknown as Rpc.AnyWithProps | undefined
      if (rpc === undefined) return Effect.succeed(refused(`This holder serves no operation ${row.operation}`))
      return Effect.gen(function*() {
        const handler = (yield* group.accessHandler(row.operation as never)) as unknown as Handler
        const payload = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(rpc.payloadSchema))(
          JSON.parse(row.request_json)
        )
        const ask = Effect.exit(handler(payload, { client: undefined, requestId: 0, headers: {} }))
        let exit = yield* ask
        // Interrupted can mean this process lost the run rather than that the run ended: ask the engine once more.
        if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) exit = yield* Effect.delay(ask, "250 millis")
        return JSON.stringify(
          yield* Schema.encodeUnknownEffect(Schema.toCodecJson(Rpc.exitSchema(rpc as never)))(exit)
        )
      }).pipe(
        Effect.catch((error) => Effect.succeed(refused(`Unreadable call ${row.operation}: ${String(error)}`))),
        Effect.provideContext(context)
      ) as Effect.Effect<string>
    }

    const settle = (row: InboxRow, exit: string) =>
      writer.write(sql`UPDATE courier_inbox SET exit_json = ${exit}, settled_seq =
        (SELECT COALESCE(MAX(settled_seq), 0) + 1 FROM courier_inbox WHERE link = ${row.link})
        WHERE link = ${row.link} AND call_key = ${row.call_key} AND settled_seq IS NULL`).pipe(
        Effect.andThen(settled.fire)
      )

    /**
     * An interrupt that overtakes its run's admission names a run the engine
     * does not know yet, and is ignored. Asking until no call for that run is
     * open closes the gap; a second request of one id changes nothing.
     */
    const outlast = (row: InboxRow) =>
      Effect.gen(function*() {
        let waitMs = 50
        while (
          (yield* sql`SELECT 1 FROM courier_inbox WHERE link = ${row.link} AND execution_id = ${row.execution_id}
            AND settled_seq IS NULL AND call_key <> ${row.call_key} LIMIT 1`).length > 0
        ) {
          yield* Effect.sleep(waitMs)
          waitMs = Math.min(waitMs * 2, 2_000)
          yield* answer(row)
        }
      })

    const run = (row: InboxRow) =>
      FiberMap.run(running, `${row.link}/${row.call_key}`, { onlyIfMissing: true })(
        answer(row).pipe(
          Effect.tap(() => isCancel(row.call_key) ? outlast(row) : Effect.void),
          Effect.flatMap((exit) => closing ? Effect.void : settle(row, exit)),
          Effect.tapCause((cause) => Effect.logWarning("courier.holder.call_failed", cause))
        )
      )
    for (const row of yield* sql<InboxRow>`SELECT * FROM courier_inbox WHERE settled_seq IS NULL`) yield* run(row)

    /** Stores one call. A call new here whose run was already cancelled is answered without running. */
    const admit = (link: string, call: Call) =>
      Effect.gen(function*() {
        const next = sql`(SELECT COALESCE(MAX(settled_seq), 0) + 1 FROM courier_inbox WHERE link = ${link})`
        const known = yield* sql<{ settled_seq: number | null }>`SELECT settled_seq FROM courier_inbox
          WHERE link = ${link} AND call_key = ${call.key}`
        if (known.length > 0) {
          // Sent again after it settled: the caller lost the answer, so number it anew for the cursor to reach.
          if (known[0]!.settled_seq === null) return
          return yield* sql`UPDATE courier_inbox SET settled_seq = ${next}
            WHERE link = ${link} AND call_key = ${call.key}`
        }
        yield* sql`INSERT INTO courier_inbox (link, call_key, operation, execution_id, request_json)
          VALUES (${link}, ${call.key}, ${call.operation}, ${call.executionId}, ${call.request})`
        if (isCancel(call.key)) return
        yield* sql`UPDATE courier_inbox SET exit_json = ${interrupted}, settled_seq = ${next}
          WHERE link = ${link} AND call_key = ${call.key} AND EXISTS (SELECT 1 FROM courier_inbox
            WHERE link = ${link} AND execution_id = ${call.executionId} AND call_key LIKE 'cancel:%')`
      })

    return Rpcs.of({
      "Courier/Send": ({ calls, link }) =>
        Effect.gen(function*() {
          yield* writer.write(Effect.forEach(calls, (call) => admit(link, call), { discard: true }))
          for (const call of calls) {
            const open = yield* sql<InboxRow>`SELECT * FROM courier_inbox
              WHERE link = ${link} AND call_key = ${call.key} AND settled_seq IS NULL`
            if (open.length > 0) yield* run(open[0]!)
          }
          yield* settled.fire
          return { epoch }
        }).pipe(Effect.orDie),
      "Courier/Receive": (request) =>
        Effect.gen(function*() {
          if (request.epoch !== epoch) return { epoch, settled: [] }
          const deadline = Date.now() + request.waitMs
          while (true) {
            const nudge = settled.arm()
            const rows = yield* sql<Settlement>`SELECT call_key AS "key", settled_seq AS "seq", exit_json AS "exit"
              FROM courier_inbox WHERE link = ${request.link} AND settled_seq > ${request.after}
              ORDER BY settled_seq LIMIT ${maxBatch}`
            const left = deadline - Date.now()
            if (rows.length > 0 || left <= 0) return { epoch, settled: batch(rows, (row) => row.exit.length) }
            yield* Effect.raceFirst(nudge, Effect.sleep(left))
          }
        }).pipe(Effect.orDie)
    })
  })

/**
 * Serves `flows` to couriers: handlers for `Rpcs`, over the same
 * `FlowProxyServer` handlers a direct caller reaches. Authenticate the route
 * as the serving guide says; the courier adds no policy.
 */
export const layer = (flows: readonly [Flow.Any, ...Array<Flow.Any>], options: HolderOptions = {}) => {
  const group = FlowProxy.toRpcGroup(flows, { prefix: options.prefix ?? "" }) as unknown as RpcGroup.RpcGroup<Rpc.Any>
  const handlers = FlowProxyServer.layerRpcHandlers(flows, options) as unknown as Layer.Layer<never>
  return Rpcs.toLayer(
    Effect.gen(function*() {
      const served = yield* Layer.build(handlers)
      return yield* make(group).pipe(Effect.provide(served as Context.Context<never>))
    }) as never
  ) as unknown as Layer.Layer<
    Rpc.ToHandler<RpcGroup.Rpcs<typeof Rpcs>>,
    never,
    SqlClient.SqlClient | DurableWriter.DurableWriter | SecureRandom.SecureRandom
  >
}
