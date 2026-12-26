/**
 * The caller's half: a `Hosts` table whose bindings record a placed run's
 * request in the caller's own database and park the parent, and one link per
 * holder that carries every record and every answer.
 *
 * The parent holds no connection, no fiber and no lease while the holder
 * works. Its answer arrives as a deferred completion, the engine's ordinary
 * wake, and is kept here, so a later replay never asks the holder again.
 */
import * as DurableWriter from "@smthrs/database/DurableWriter"
import { FlowProxy, Hosts } from "@smthrs/engine"
import { DurableDeferred, Flow, FlowRuntime } from "@smthrs/flow"
import { Clock, Context, Effect, Exit, Layer, Option, Schema } from "effect"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Rpc from "effect/rpc/Rpc"
import type * as RpcClient from "effect/rpc/RpcClient"
import type * as RpcGroup from "effect/rpc/RpcGroup"
import * as SqlClient from "effect/sql/SqlClient"
import { batch, type Call, cancelKey, interrupted, makePulse, maxBatch, Rpcs, type Settlement } from "./Protocol.ts"

/** Opens an RPC client to a holder: the same function a `Proxy` binding already takes. */
export type Connect = Extract<Hosts.Binding, { readonly _tag: "Proxy" }>["connect"]

export interface CallerOptions {
  /** How long a parent waits live before it parks. Parking costs a replay, so a quick child is cheaper awaited. */
  readonly lingerMs?: number
  /** How long one `Receive` waits for a settlement. It shortens itself when something on the path cuts it off. */
  readonly holdMs?: number
  /** How much longer than expected a request may stay silent before it counts as lost: its connection died unseen. */
  readonly silenceMs?: number
  /** How often a link looks for cancelled parents and for calls another process recorded. */
  readonly sweepMs?: number
  /** The longest wait between attempts to reach a holder that does not answer. The link never gives up. */
  readonly maxBackoffMs?: number
}

/** One placed run this caller is still owed, as an operator lists it. */
export interface Wait {
  readonly target: string
  readonly operation: string
  readonly executionId: string
  readonly parent: string | null
  readonly state: "unsent" | "sent"
  readonly sinceMs: number
}

export interface LinkStatus {
  readonly target: string
  /** What the last failed attempt said, until one succeeds. */
  readonly lastError: string | undefined
  readonly requests: number
}

export class Courier extends Context.Service<Courier, {
  readonly waits: Effect.Effect<ReadonlyArray<Wait>>
  readonly links: Effect.Effect<ReadonlyArray<LinkStatus>>
}>()("experiments/PORT-4401/Courier") {}

type Request = { readonly executionId: string; readonly payload?: unknown }
type Parent = FlowRuntime.FlowInstance["Service"]
type Client = RpcClient.RpcClient<RpcGroup.Rpcs<typeof Rpcs>, unknown>

/** Wakes a parked parent. The value is a receipt; the answer itself is read from `courier_calls`. */
const arrival = (key: string) => DurableDeferred.make(`courier/${key}`)

const tables = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE IF NOT EXISTS courier_links (
    target TEXT PRIMARY KEY, link TEXT NOT NULL, epoch TEXT NOT NULL, cursor_seq INTEGER NOT NULL)`
  yield* sql`CREATE TABLE IF NOT EXISTS courier_calls (
    call_key TEXT PRIMARY KEY, seq INTEGER NOT NULL, target TEXT NOT NULL, operation TEXT NOT NULL,
    execution_id TEXT NOT NULL, request_json TEXT NOT NULL, cancel_operation TEXT, cancel_json TEXT,
    attempted INTEGER NOT NULL DEFAULT 0, sent_epoch TEXT, exit_json TEXT, created_at_ms BIGINT NOT NULL)`
  yield* sql`CREATE INDEX IF NOT EXISTS courier_calls_seq ON courier_calls (seq)`
  yield* sql`CREATE INDEX IF NOT EXISTS courier_calls_open ON courier_calls (target, seq) WHERE exit_json IS NULL`
  yield* sql`CREATE TABLE IF NOT EXISTS courier_waiters (
    call_key TEXT NOT NULL, flow_name TEXT NOT NULL, execution_id TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'live' CHECK (state IN ('live', 'parked', 'told')),
    PRIMARY KEY (call_key, execution_id))`
  yield* sql`CREATE INDEX IF NOT EXISTS courier_waiters_parked ON courier_waiters (call_key) WHERE state = 'parked'`
})

const make = (targets: Readonly<Record<string, Connect>>, options: CallerOptions) =>
  Effect.gen(function*() {
    const sql = yield* SqlClient.SqlClient
    const writer = yield* DurableWriter.DurableWriter
    const digest = yield* Digest.Digest
    const random = yield* SecureRandom.SecureRandom
    // Never less than a turn: siblings started together must all have recorded theirs before the first one parks.
    const turnMs = 5
    const lingerMs = Math.max(turnMs, options.lingerMs ?? 250)
    const holdMs = options.holdMs ?? 25_000
    const silenceMs = options.silenceMs ?? 10_000
    const sweepMs = options.sweepMs ?? 1_000
    const maxBackoffMs = options.maxBackoffMs ?? 5_000
    const recorded = makePulse()
    const settled = makePulse()
    const statuses = new Map<string, LinkStatus>()
    yield* writer.write(tables)

    const exitOf = (key: string) =>
      Effect.map(
        sql<{ exit_json: string | null }>`SELECT exit_json FROM courier_calls WHERE call_key = ${key}`,
        (rows) => Option.fromNullishOr(rows[0]?.exit_json)
      )
    const sequence = sql`(SELECT COALESCE(MAX(seq), 0) + 1 FROM courier_calls)`

    /** Records a request and the run waiting for it; answers its exit if known, and if that run parked on it before. */
    const record = (
      target: string,
      call: Call,
      cancel: { readonly operation: string; readonly request: string } | undefined,
      parent: Parent | undefined
    ) =>
      Effect.gen(function*() {
        const now = yield* Clock.currentTimeMillis
        const known = yield* writer.write(Effect.gen(function*() {
          yield* sql`INSERT INTO courier_calls (call_key, seq, target, operation, execution_id, request_json,
              cancel_operation, cancel_json, created_at_ms)
            VALUES (${call.key}, ${sequence}, ${target}, ${call.operation}, ${call.executionId}, ${call.request},
              ${cancel?.operation ?? null}, ${cancel?.request ?? null}, ${now})
            ON CONFLICT (call_key) DO NOTHING`
          if (parent !== undefined) {
            yield* sql`INSERT INTO courier_waiters (call_key, flow_name, execution_id)
              VALUES (${call.key}, ${parent.flow._tag}, ${parent.executionId}) ON CONFLICT DO NOTHING`
          }
          const parked = parent === undefined ? [] : yield* sql`SELECT 1 FROM courier_waiters
            WHERE call_key = ${call.key} AND execution_id = ${parent.executionId} AND state <> 'live'`
          return { exit: yield* exitOf(call.key), replay: parked.length > 0 }
        }))
        yield* recorded.fire
        return known
      }).pipe(Effect.orDie)

    /** Waits in this process. A caller with no run to park, such as a program at top level, waits here for good. */
    const waitHere = (key: string, forMs = Infinity): Effect.Effect<Option.Option<string>> =>
      Effect.gen(function*() {
        const deadline = Date.now() + forMs
        while (true) {
          const nudge = settled.arm()
          const exit = yield* exitOf(key)
          const left = deadline - Date.now()
          if (Option.isSome(exit) || left <= 0) return exit
          yield* Effect.raceFirst(nudge, Effect.sleep(Math.min(left, sweepMs)))
        }
      }).pipe(Effect.orDie)

    /** Marks the run as parked, in the transaction that finds its answer still missing: no answer can fall between. */
    const park = (key: string, executionId: string) =>
      writer.write(Effect.gen(function*() {
        const exit = yield* exitOf(key)
        if (Option.isNone(exit)) {
          yield* sql`UPDATE courier_waiters SET state = 'parked'
            WHERE call_key = ${key} AND execution_id = ${executionId} AND state = 'live'`
        }
        return exit
      })).pipe(Effect.orDie)

    /** The client a `Proxy` binding hands the engine: every request of `group` that can be stored, is. */
    const connect = (target: string, direct: Connect): Connect => (group) =>
      Effect.sync(() => {
        const requests = [...group.requests] as unknown as ReadonlyArray<readonly [string, Rpc.AnyWithProps]>
        const byAddress = new Map(requests)
        const address = FlowProxy.operationAddresses(requests[0]![0])
        const encode = (schema: Schema.Top, value: unknown) =>
          Effect.map(Schema.encodeUnknownEffect(Schema.toCodecJson(schema))(value), (json) => JSON.stringify(json))

        /** Stores an `execute` or `discard` under its key. */
        const store = (operation: string, rpc: Rpc.AnyWithProps, request: Request, parent: Parent | undefined) =>
          Effect.gen(function*() {
            const text = yield* encode(rpc.payloadSchema, request)
            const key = yield* digest.digestHex(
              Digest.sha256,
              new TextEncoder().encode(JSON.stringify([target, operation, text]))
            )
            const { payload: _, ...rest } = request
            const cancel = operation === address.execute
              ? {
                operation: address.interrupt,
                request: yield* encode(byAddress.get(address.interrupt)!.payloadSchema, rest)
              }
              : undefined
            const known = yield* record(
              target,
              { key, operation, executionId: request.executionId, request: text },
              cancel,
              parent
            )
            return { key, ...known }
          }).pipe(Effect.orDie)

        const ask = (operation: string, rpc: Rpc.AnyWithProps) => (request: Request) =>
          Effect.gen(function*() {
            const parent = Option.getOrUndefined(yield* Effect.serviceOption(FlowRuntime.FlowInstance))
            const stored = store(operation, rpc, request, parent)
            const known = parent === undefined
              ? yield* Effect.flatMap(stored, ({ key }) => waitHere(key))
              // The region a `DurableDeferred` waits in: a parent parks once every sibling it started has parked or
              // answered, so siblings leave together.
              : yield* Flow.wrapActionResult(
                Effect.flatMap(stored, ({ exit, key, replay }) =>
                  Option.isSome(exit) ? Effect.succeed(exit) : waitHere(key, replay ? turnMs : lingerMs).pipe(
                    Effect.flatMap((exit) => Option.isSome(exit) ? Effect.succeed(exit) : park(key, parent.executionId))
                  )),
                Option.isNone
              )
            if (Option.isNone(known)) {
              parent!.waiting = {
                reason: "event",
                request: JSON.stringify({ placedOn: target, operation, executionId: request.executionId })
              }
              return yield* Flow.suspend(parent!)
            }
            if (parent !== undefined) parent.waiting = undefined
            const decode = Schema.decodeUnknownEffect(Schema.toCodecJson(Rpc.exitSchema(rpc as never)))
            return yield* (yield* Effect.orDie(decode(JSON.parse(known.value)))) as Exit.Exit<unknown, unknown>
          })
        const interrupt = (operation: string, rpc: Rpc.AnyWithProps) => (request: Request) =>
          Effect.flatMap(Effect.orDie(encode(rpc.payloadSchema, request)), (text) =>
            Effect.asVoid(record(
              target,
              {
                key: cancelKey(target, request.executionId),
                operation,
                executionId: request.executionId,
                request: text
              },
              undefined,
              undefined
            )))
        // A resume means "drive it now", so it is not stored: it goes out on its own request, as it always did.
        const resume = (request: object) =>
          Effect.scoped(
            Effect.flatMap(direct(group), (client) => (client as Record<string, any>)[address.resume](request))
          )
        return Object.fromEntries(
          requests.map(([operation, rpc]) => [
            operation,
            operation === address.resume
              ? resume
              : operation === address.interrupt
              ? interrupt(operation, rpc)
              : ask(operation, rpc)
          ])
        )
      })

    /** Tells every parked parent whose answer is here. Repeating it is harmless: a deferred completes once. */
    const notify = (target: string) =>
      Effect.gen(function*() {
        const runtime = yield* FlowRuntime.FlowRuntime
        const owed = yield* sql<{ call_key: string; flow_name: string; execution_id: string }>`
          SELECT w.call_key, w.flow_name, w.execution_id FROM courier_waiters w
          JOIN courier_calls c ON c.call_key = w.call_key
          WHERE w.state = 'parked' AND c.target = ${target} AND c.exit_json IS NOT NULL`
        yield* Effect.forEach(owed, (waiter) =>
          runtime.deferredDone(arrival(waiter.call_key), {
            flowName: waiter.flow_name,
            executionId: waiter.execution_id,
            deferredName: arrival(waiter.call_key).name,
            exit: Exit.void
          }).pipe(Effect.andThen(
            sql`UPDATE courier_waiters SET state = 'told'
              WHERE call_key = ${waiter.call_key} AND execution_id = ${waiter.execution_id}`
          )), { discard: true })
        if (owed.length > 0) yield* settled.fire
      })

    /**
     * A placed run ends with the run that asked for it, as a child on this
     * engine does. A call that never left is answered here; one that may have
     * reached the holder gets a stored interrupt, sent whenever the holder
     * can be reached.
     */
    const cancelOrphans = (target: string) =>
      Effect.gen(function*() {
        const orphaned = sql`c.target = ${target} AND c.exit_json IS NULL AND c.cancel_operation IS NOT NULL
          AND EXISTS (SELECT 1 FROM courier_waiters w WHERE w.call_key = c.call_key)
          AND NOT EXISTS (SELECT 1 FROM courier_waiters w LEFT JOIN flows_runs r ON r.run_id = w.execution_id
            WHERE w.call_key = c.call_key AND r.status IN ('pending', 'running', 'suspended'))`
        if ((yield* sql`SELECT 1 FROM courier_calls c WHERE ${orphaned} LIMIT 1`).length === 0) return
        yield* writer.write(Effect.gen(function*() {
          yield* sql`UPDATE courier_calls SET exit_json = ${interrupted} WHERE call_key IN
            (SELECT c.call_key FROM courier_calls c WHERE c.attempted = 0 AND ${orphaned})`
          yield* sql`INSERT INTO courier_calls
              (call_key, seq, target, operation, execution_id, request_json, created_at_ms)
            SELECT 'cancel:' || c.target || ':' || c.execution_id, ${sequence}, c.target, c.cancel_operation,
              c.execution_id, c.cancel_json, c.created_at_ms
            FROM courier_calls c WHERE ${orphaned} ON CONFLICT (call_key) DO NOTHING`
        }))
      })

    /** One link: the only traffic between this caller and `target`, and none while nothing is owed. */
    const link = (target: string, direct: Connect) =>
      Effect.gen(function*() {
        yield* writer.write(sql`INSERT INTO courier_links (target, link, epoch, cursor_seq)
          VALUES (${target}, ${yield* random.uuidV4()}, '', 0) ON CONFLICT (target) DO NOTHING`)
        const at = Effect.map(
          sql<{ link: string; epoch: string; cursor_seq: number }>`SELECT link, epoch, cursor_seq
            FROM courier_links WHERE target = ${target}`,
          (rows) => rows[0]!
        )
        // A new epoch leaves every unanswered call unsent, because `sent_epoch` no longer matches.
        const adopt = (epoch: string) =>
          sql`UPDATE courier_links SET epoch = ${epoch}, cursor_seq = 0 WHERE target = ${target} AND epoch <> ${epoch}`

        const report = (change: Partial<LinkStatus>) =>
          Effect.sync(() => {
            const last = statuses.get(target)!
            statuses.set(target, { ...last, ...change })
          })
        statuses.set(target, { target, lastError: undefined, requests: 0 })
        /** Every failure to reach the holder is the link's own, never an answer to a parent. */
        const request = <A>(expectedMs: number, use: (client: Client) => Effect.Effect<A, unknown>) =>
          Effect.scoped(Effect.flatMap(direct(Rpcs as never), (client) => use(client as Client))).pipe(
            Effect.timeout(expectedMs + silenceMs),
            Effect.tap(() => report({ lastError: undefined })),
            Effect.asSome,
            Effect.catchCause((cause) => {
              const reason = cause.reasons[0]
              const first = String(reason !== undefined && "error" in reason ? reason.error : reason).slice(0, 200)
              const known = statuses.get(target)!.lastError !== undefined
              return Effect.andThen(
                report({ lastError: first }),
                Effect.as(
                  known ? Effect.void : Effect.logWarning("courier.link.unreachable", { target, error: first }),
                  Option.none<A>()
                )
              )
            }),
            Effect.ensuring(Effect.suspend(() => report({ requests: statuses.get(target)!.requests + 1 })))
          )
        const backoff = (failures: number) => Effect.sleep(Math.min(100 * 2 ** failures, maxBackoffMs))

        const send = Effect.gen(function*() {
          let failures = 0
          while (true) {
            const nudge = recorded.arm()
            yield* cancelOrphans(target)
            const { epoch, link } = yield* at
            const due = batch(
              yield* sql<Call>`SELECT call_key AS "key", operation, execution_id AS "executionId",
                request_json AS "request" FROM courier_calls WHERE target = ${target} AND exit_json IS NULL
                AND (sent_epoch IS NULL OR sent_epoch <> ${epoch})
                ORDER BY cancel_operation IS NOT NULL, seq LIMIT ${maxBatch}`,
              (call) => call.request.length
            )
            if (due.length === 0) {
              yield* Effect.raceFirst(nudge, Effect.sleep(sweepMs))
              continue
            }
            // Said before it is sent: from here on, only the holder can say this run never started.
            yield* writer.write(Effect.forEach(due, ({ key }) =>
              sql`UPDATE courier_calls SET attempted = 1 WHERE call_key = ${key}`, { discard: true }))
            const sent = yield* request(0, (client) => client["Courier/Send"]({ link, calls: due }))
            if (Option.isNone(sent)) {
              yield* backoff(failures++)
              continue
            }
            failures = 0
            const taken = sent.value.epoch
            yield* writer.write(Effect.andThen(
              adopt(taken),
              Effect.forEach(due, ({ key }) =>
                sql`UPDATE courier_calls SET sent_epoch = ${taken} WHERE call_key = ${key}`, { discard: true })
            ))
            yield* recorded.fire
          }
        })

        const receive = Effect.gen(function*() {
          let failures = 0
          let waitMs = holdMs
          while (true) {
            const nudge = recorded.arm()
            yield* notify(target)
            const { cursor_seq: after, epoch, link } = yield* at
            const owed = yield* sql`SELECT 1 FROM courier_calls
              WHERE target = ${target} AND exit_json IS NULL AND sent_epoch = ${epoch} LIMIT 1`
            if (owed.length === 0) {
              yield* Effect.raceFirst(nudge, Effect.sleep(sweepMs))
              continue
            }
            const from = Date.now()
            const got = yield* request(waitMs, (client) => client["Courier/Receive"]({ link, epoch, after, waitMs }))
            if (Option.isNone(got)) {
              // Cut off mid-hold: something on the path has a shorter patience than ours, so ask for less.
              const heldMs = Date.now() - from
              if (heldMs >= 1_000) waitMs = Math.max(1_000, Math.floor(heldMs * 0.8))
              yield* backoff(failures++)
              continue
            }
            failures = 0
            waitMs = Math.min(holdMs, Math.ceil(waitMs * 1.05))
            yield* writer.write(Effect.gen(function*() {
              yield* adopt(got.value.epoch)
              yield* Effect.forEach(got.value.settled, (done: Settlement) =>
                sql`UPDATE courier_calls SET exit_json = ${done.exit}
                  WHERE call_key = ${done.key} AND exit_json IS NULL`, { discard: true })
              const last = got.value.settled.at(-1)
              if (last !== undefined) {
                yield* sql`UPDATE courier_links SET cursor_seq = ${last.seq} WHERE target = ${target}`
              }
            }))
            if (got.value.epoch !== epoch) yield* recorded.fire
            // Nothing, and at once: whatever answered did not hold the request, so do not spin on it.
            if (got.value.settled.length === 0 && Date.now() - from < 50) yield* Effect.sleep(100)
            if (got.value.settled.length > 0) yield* settled.fire
          }
        })
        // A database fault restarts the loop from what is stored; nothing in memory matters.
        const forever = <E, R>(loop: Effect.Effect<never, E, R>) =>
          loop.pipe(
            Effect.catchCause((cause) =>
              Effect.andThen(Effect.logWarning("courier.link.restarted", cause), Effect.sleep(sweepMs))
            ),
            Effect.forever
          )
        yield* Effect.forkScoped(forever(send))
        yield* Effect.forkScoped(forever(receive))
      })

    yield* Effect.forEach(Object.entries(targets), ([target, direct]) => link(target, direct), { discard: true })

    const bindings = Object.fromEntries(
      Object.entries(targets).map(([target, direct]): [string, Hosts.Binding] => [
        target,
        { _tag: "Proxy", connect: connect(target, direct) }
      ])
    )
    const waits = sql<Wait>`SELECT c.target AS "target", c.operation AS "operation", c.execution_id AS "executionId",
        w.execution_id AS "parent", CASE WHEN c.sent_epoch IS NULL THEN 'unsent' ELSE 'sent' END AS "state",
        c.created_at_ms AS "sinceMs"
      FROM courier_calls c LEFT JOIN courier_waiters w ON w.call_key = c.call_key
      WHERE c.exit_json IS NULL ORDER BY c.seq`.pipe(Effect.orDie)
    return { bindings, service: { waits, links: Effect.sync(() => [...statuses.values()]) } }
  })

/**
 * The `Hosts` table for `targets`, and the links behind it. Provide it where
 * `Hosts.layer` goes: beneath the `Interpreter.layer` registrations and over
 * the durable engine.
 */
export const layer = (
  targets: Readonly<Record<string, Connect>>,
  options: CallerOptions = {}
): Layer.Layer<
  Courier,
  never,
  | FlowRuntime.FlowRuntime
  | SqlClient.SqlClient
  | DurableWriter.DurableWriter
  | Digest.Digest
  | SecureRandom.SecureRandom
> =>
  Layer.unwrap(Effect.map(
    make(targets, options),
    ({ bindings, service }) => Layer.merge(Layer.succeed(Courier)(service), Hosts.layer(bindings))
  ).pipe(Effect.orDie)) as Layer.Layer<Courier, never, any>
