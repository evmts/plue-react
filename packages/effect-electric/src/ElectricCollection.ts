/**
 * TanStack DB collections synced from an Electric shape, as Effect services.
 *
 * `make` builds on `@smthrs/effect-tanstack-db`: the collection is created in
 * a scope and cleaned up when the scope closes, every synced row is decoded by
 * the collection's `Schema`, and its mutation handlers are Effects run with
 * the services of the fiber that made the collection, so they share its
 * logger, tracer, metrics and `HttpClient`.
 *
 * On top of a plain collection it adds:
 * - `sync`, the shape's sync status as a `Stream` of each request's outcome
 *   and of the shape stopping;
 * - a retry policy, an Effect `Schedule` (`SyncPolicy`), in place of
 *   Electric's own backoff, and `reconnect`, which ends every wait and
 *   restarts a stopped shape;
 * - `awaitTxId` and `awaitMatch`, which wait for Electric to deliver a write;
 * - `evict`, which drops every row the collection holds, on the device too,
 *   and syncs the shape again from the start: for a reader who may no longer
 *   read it.
 *
 * With `persist`, the collection keeps its rows and Electric's resume state
 * (the shape's handle and offset) on the device through
 * `@smthrs/effect-tanstack-db`'s `Persistence`: a program restores them
 * before the network answers (`restored`), and its first shape request
 * resumes where the last program stopped.
 *
 * @since 0.1.0
 */

import { FetchError, isChangeMessage, type Row, type ShapeStreamOptions } from "@electric-sql/client"
import { Collection, Persistence } from "@smthrs/effect-tanstack-db"
import { whenSyncAccepted, withAcceptedReceipt } from "@tanstack/db"
import {
  electricCollectionOptions,
  type ElectricCollectionUtils,
  TimeoutWaitingForMatchError,
  TimeoutWaitingForTxIdError
} from "@tanstack/electric-db-collection"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Latch from "effect/Latch"
import * as Metric from "effect/Metric"
import * as Option from "effect/Option"
import * as PubSub from "effect/PubSub"
import type * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { eviction, resetToken } from "./internal/Eviction.ts"
import { fencedSession } from "./internal/fence.ts"
import { requests } from "./internal/Request.ts"
import { type RequestFailed, ShapeSource } from "./ShapeSource.ts"

/**
 * Electric's mapper between `snake_case` columns and `camelCase` fields,
 * re-exported as it is. It is pure configuration for `shape.columnMapper`.
 *
 * @category configuration
 * @since 0.1.0
 */
export { snakeCamelMapper } from "@electric-sql/client"

/**
 * A row's key: what `getKey` returns.
 *
 * @category models
 * @since 0.1.0
 */
export type Key = string | number

/**
 * Electric stopped the shape, or a wait ended because it did. `status` is the
 * HTTP status when Electric or a proxy answered: a 4xx, or a 5xx or 429 the
 * sync policy gave up on. Without one, the request failed on the network
 * after the policy gave up, or the response could not be read or decoded.
 *
 * @category errors
 * @since 0.1.0
 */
export class SyncFailed extends Data.TaggedError("SyncFailed")<{
  readonly cause: unknown
  readonly status?: number
}> {}

/**
 * Shapes Electric stopped (`SyncEvent` `Stopped`), by `collection`, the
 * collection's kind (its id up to the first `:`, so an id that names a
 * conversation or a repository after its kind is counted by the kind), and
 * `status`, the HTTP status Electric or a proxy answered, or `none`. Each is
 * also the log line `electric.shape.stopped` at Warn, with the same fields and
 * `error`, the failure's tag or name.
 *
 * @category metrics
 * @since 0.3.0
 */
export const stops = Metric.counter("electric_shape_stops", {
  description: "Shapes Electric stopped, by collection kind and HTTP status",
  incremental: true
})

/**
 * Electric didn't deliver what `awaitTxId` or `awaitMatch` waited for in time.
 *
 * @category errors
 * @since 0.1.0
 */
export class AwaitTimeout extends Data.TaggedError("AwaitTimeout") {}

/**
 * One step of the shape's sync, in order:
 * - `Sent`: a shape request went out;
 * - `Succeeded`: it was answered with a 2xx and a whole batch;
 * - `Failed`: it failed on the network (no `status`), its body breaking off
 *   included, or with a 5xx or 429, and waits for the sync policy before it
 *   is sent again;
 * - `Stopped`: Electric gave up on the shape, and it waits for `reconnect`.
 *
 * A request Electric aborts, and a 4xx or a batch that isn't whole before
 * `Stopped`, report neither `Succeeded` nor `Failed`.
 *
 * @category models
 * @since 0.1.0
 */
export type SyncEvent =
  | { readonly _tag: "Sent" }
  | { readonly _tag: "Succeeded" }
  | { readonly _tag: "Failed"; readonly status?: number }
  | { readonly _tag: "Stopped"; readonly error: SyncFailed }

/**
 * One change Electric delivered, as `awaitMatch` sees it. An update carries
 * only the columns that changed, so `value` is partial.
 *
 * @category models
 * @since 0.1.0
 */
export interface Delivered<A> {
  readonly operation: "insert" | "update" | "delete"
  readonly value: Partial<A>
}

/**
 * What a mutation handler receives: the rows of its transaction (the new rows
 * for an insert or update, the deleted rows for a delete) and the collection.
 *
 * @category models
 * @since 0.1.0
 */
export interface Persist<A extends object> {
  readonly rows: ReadonlyArray<A>
  readonly collection: ElectricCollection<A>
}

/**
 * A collection synced from an Electric shape.
 *
 * @category models
 * @since 0.1.0
 */
export interface ElectricCollection<A extends object>
  extends Collection.Collection<A, Key, ElectricCollectionUtils<Row<unknown>>>
{
  /**
   * The shape's sync status: each request's outcome, and the shape stopping. A stream started late begins with the
   * latest event, so a shape that stopped before anyone listened still says so.
   */
  readonly sync: Stream.Stream<SyncEvent>
  /** Successfully installed sync transactions, after decoding and any persistence receipt; no replay. */
  readonly applied: Stream.Stream<void>
  /** Waits until the latest accepted network batch has installed its rows and resume cursor, including an empty batch. */
  readonly currentApplied: Effect.Effect<void>
  /**
   * Sends every request waiting out the sync policy now, and restarts a stopped shape from the last batch the
   * collection committed, however many times in a row it stopped.
   */
  readonly reconnect: Effect.Effect<void>
  /**
   * For a reader who may no longer read the shape: drops every row the collection holds, in memory and, with
   * `persist`, on the device, in one sync transaction that also stores Electric's `reset` resume state. Every request
   * in flight is aborted, and nothing Electric was still applying lands. The shape then syncs again from the start,
   * when its `ShapeSource` next answers: keep a reader's requests waiting with `ShapeSource.gated` while they may not
   * read. The next collection made over the same id restores nothing. A persisted collection nobody read yet evicts
   * what the device stored too. A program that watches (`Persistence`'s `lock`) writes nothing, so it asks the program
   * that stores the rows to evict through the coordinator, and evicts itself if it comes to write first. The rows leave
   * it as that transaction arrives. Waits for the reset receipt. A restore or commit failure dies with SyncFailed.
   * Span `electric.shape.evict`.
   */
  readonly evict: Effect.Effect<void>
  /**
   * Waits until Electric delivers transaction `txid` and TanStack DB has applied it. It follows this program's own
   * stream: a persisted collection whose rows another program stores (`Persistence`'s `lock`) gets them from the
   * database, so wait for a row there with `awaitRow`.
   */
  readonly awaitTxId: (txid: number, timeout: Duration.Input) => Effect.Effect<void, AwaitTimeout | SyncFailed>
  /**
   * Waits until Electric delivers a change `match` accepts and TanStack DB has
   * applied it. A change already applied and still among the collection's
   * recent messages counts.
   */
  readonly awaitMatch: (
    match: (change: Delivered<A>) => boolean,
    timeout: Duration.Input
  ) => Effect.Effect<void, AwaitTimeout | SyncFailed>
}

/**
 * The schema of an Electric collection's rows: a `Schema.Struct` that checks
 * rows without transforming them. Electric's `parser` turns Postgres values
 * into JavaScript ones first.
 *
 * @category models
 * @since 0.1.0
 */
export type RowSchema<A> = Collection.RowSchema<A> & { readonly fields: Schema.Struct.Fields }

/**
 * Options for `make`.
 *
 * @category models
 * @since 0.1.0
 */
export interface Options<A extends object, E, R> {
  readonly id: string
  readonly schema: RowSchema<A>
  readonly getKey: (row: A) => Key
  /** Where the shape is and how its rows are read. Electric's own retry and error options are this module's. */
  readonly shape: Pick<ShapeStreamOptions, "url" | "params" | "headers" | "columnMapper" | "parser">
  /**
   * How rows load: `eager`, the whole shape before the collection is ready
   * (the default); `progressive`, what queries ask for first, then the whole
   * shape. Either way the collection holds every row of the shape, so a
   * device can read all of it without the network. Progressive sync sends
   * subset requests and needs a direct Electric URL; use eager sync with
   * `ShapeProxy`, which drops subset parameters.
   */
  readonly syncMode?: "eager" | "progressive"
  /**
   * Keeps the rows and Electric's resume state on the device through
   * `Persistence`, under `schemaVersion`: a new version syncs the shape again.
   */
  readonly persist?: Collection.Persist
  /** The sync policy. Defaults to `SyncPolicy.defaultPolicy`. */
  readonly retry?: Schedule.Schedule<unknown, RequestFailed>
  /** Receives the original response once the batch passes the wire checks. */
  readonly onValidatedResponse?: (response: Response) => Effect.Effect<void>
  /**
   * Persists optimistic inserts. It must not succeed until Electric has
   * delivered them (`awaitTxId` or `awaitMatch`); failing rolls them back.
   */
  readonly onInsert?: (params: Persist<A>) => Effect.Effect<void, E, R>
  /** Persists optimistic updates, as `onInsert` does inserts. */
  readonly onUpdate?: (params: Persist<A>) => Effect.Effect<void, E, R>
  /** Persists optimistic deletes, as `onInsert` does inserts. */
  readonly onDelete?: (params: Persist<A>) => Effect.Effect<void, E, R>
}

/**
 * A collection synced from an Electric shape, cleaned up when the scope
 * closes. Its shape requests go through `ShapeSource`. Mutation handlers and
 * the shape's requests run with the services of the fiber that runs `make`,
 * and stop when the scope closes.
 *
 * Electric sends only changed columns on updates. Each column present must
 * decode with `schema`. A refused row stops the shape after Electric has
 * taken its offset. `reconnect` resumes from the last committed batch so
 * Electric asks for the refused row again.
 *
 * The adapter validates whole log batches and progressive snapshots before
 * handing them to Electric. A broken connection invokes the retry policy.
 * Malformed log data or missing headers stop the shape before Electric
 * advances the cursor. A subset never replaces the accepted log cursor.
 *
 * Each request records one span, `electric.shape.request`, with no row
 * content: the collection's id, whether it is live, the offset it asked from,
 * the status, and for a 2xx the shape's handle and offset, the body's bytes,
 * whether the batch was whole and, if it was, how many rows it changes.
 *
 * @category constructors
 * @since 0.1.0
 */
export function make<A extends Row<unknown>, E = never, R = never>(
  options: Options<A, E, R> & { readonly persist: Collection.Persist }
): Effect.Effect<ElectricCollection<A>, never, Scope.Scope | R | Persistence.Persistence>
export function make<A extends Row<unknown>, E = never, R = never>(
  options: Options<A, E, R> & { readonly persist?: undefined }
): Effect.Effect<ElectricCollection<A>, never, Scope.Scope | R>
export function make<A extends Row<unknown>, E = never, R = never>(
  options: Options<A, E, R>
): Effect.Effect<ElectricCollection<A>, never, Scope.Scope | R | Persistence.Persistence> {
  return Effect.gen(function*() {
    const context = yield* Effect.context<R>()
    // Aborted when the scope closes, so no callback outlives the collection.
    const closing = new AbortController()
    const run = <X, Y>(effect: Effect.Effect<X, Y, R>, signal: AbortSignal) =>
      Effect.runPromiseWith(context)(effect, { signal })

    // The latest event is replayed to each new subscriber: a status read after the fact is still the status.
    const events = yield* PubSub.unbounded<SyncEvent>({ replay: 1 })
    const applied = yield* PubSub.unbounded<void>()
    const waitingForApplied = new Set<(result: Effect.Effect<void>) => void>()
    yield* Effect.addFinalizer(() =>
      Effect.gen(function*() {
        closing.abort()
        for (const resume of waitingForApplied) resume(Effect.interrupt)
        waitingForApplied.clear()
        yield* PubSub.shutdown(events)
        yield* PubSub.shutdown(applied)
      })
    )
    let accepted: { readonly handle: string | null; readonly offset: string | null } | undefined
    let decoded: typeof accepted
    let certified: typeof accepted
    let installed: { readonly kind?: string; readonly handle?: string; readonly offset?: string } | undefined
    const current = () =>
      accepted !== undefined && decoded === accepted && installed?.kind === "resume" &&
      installed.handle === accepted.handle && installed.offset === accepted.offset
    const certify = () => {
      if (!current()) return
      for (const resume of waitingForApplied) resume(Effect.void)
      waitingForApplied.clear()
      // Reinstalling a cursor satisfies new waits without repeating its stream event.
      if (certified !== accepted) {
        certified = accepted
        PubSub.publishUnsafe(applied, undefined)
      }
    }
    const publish = (event: SyncEvent) => Effect.sync(() => PubSub.publishUnsafe(events, event))
    const source = yield* ShapeSource
    const { request, woken } = yield* requests(options, source, publish, (batch) => {
      accepted = batch
    })

    // Electric already took the offset when a row fails to decode. Hold its error handler until the session
    // ends, so every replacement resumes from what the collection actually committed.
    const kind = options.id.split(":", 1)[0]!
    // Whether the current session stopped.
    let halted = false
    let retired = Latch.makeUnsafe(false)
    const stopped = (error: Error, ended: Latch.Latch) =>
      Effect.gen(function*() {
        const failure = syncFailed(error)
        const status = failure.status === undefined ? "none" : String(failure.status)
        halted = true
        accepted = undefined
        yield* Metric.update(Metric.withAttributes(stops, { collection: kind, status }), 1)
        yield* Effect.logWarning("electric.shape.stopped").pipe(
          Effect.annotateLogs({ collection: kind, status, error: nameOf(failure.cause as Error) })
        )
        yield* publish({ _tag: "Stopped", error: failure })
        yield* ended.await.pipe(Effect.withSpan("electric.shape.stopped.wait"))
      })

    const decode = Schema.decodeUnknownSync(columnwise(options.schema))
    const shapeOptions: ShapeStreamOptions = {
      ...options.shape,
      ...(source.cacheNamespace === undefined ? {} : {
        url: (() => {
          const url = new URL(options.shape.url)
          url.searchParams.set("smithers-cache-namespace", source.cacheNamespace)
          return url.href
        })()
      }),
      // Keep the host fetch's helpers (including Bun's preconnect) on the Effect-backed adapter.
      fetchClient: Object.assign(
        (input: RequestInfo | URL, init?: RequestInit) =>
          run(
            request(input, init),
            init?.signal ? AbortSignal.any([closing.signal, init.signal]) : closing.signal
          ),
        fetch
      ),
      // The sync policy retries; Electric's own backoff never waits, and gives a failure straight to `onError`.
      backoffOptions: { initialDelay: 0, maxDelay: 0, multiplier: 1, maxRetries: 0 },
      // The object would restart the shape where it stopped (ShapeStreamOptions.onError), but its session has ended.
      onError: (error) => run(stopped(error, retired), closing.signal).then(() => ({})),
      transformer: (row) => decode(row) as Row
    }

    // The collection a handler receives, set once it exists; TanStack DB calls a handler only after that.
    const self: { current?: ElectricCollection<A> } = {}
    const handler = (side: "modified" | "original", persist?: (params: Persist<A>) => Effect.Effect<void, E, R>) =>
      persist &&
      (({ transaction }: { readonly transaction: { readonly mutations: ReadonlyArray<Record<typeof side, A>> } }) =>
        run(
          persist({ rows: transaction.mutations.map((mutation) => mutation[side]), collection: self.current! }),
          closing.signal
        ))
    const handlers = {
      onInsert: handler("modified", options.onInsert),
      onUpdate: handler("modified", options.onUpdate),
      onDelete: handler("original", options.onDelete)
    }

    const electricOptions = electricCollectionOptions({
      id: options.id,
      getKey: options.getKey,
      shapeOptions,
      syncMode: options.syncMode ?? "eager",
      ...Object.fromEntries(Object.entries(handlers).filter(([, persist]) => persist !== undefined))
    } as never)
    // A watcher gets controls that drop writes. Its installed cursor arrives through coordinator hydration.
    let controls: Parameters<typeof electricOptions.sync.sync>[0] | undefined
    let session: Session | undefined
    let sessions = 0
    const stopSession = () => {
      // Close the fence before cleanup, including the whole time an asynchronous reset is outstanding.
      sessions++
      accepted = undefined
      halted = false
      const previous = session
      session = undefined
      try {
        previous?.cleanup()
      } finally {
        Latch.openUnsafe(retired)
      }
    }
    const service = yield* Effect.serviceOption(Persistence.Persistence)
    const coordinator = options.persist !== undefined && Option.isSome(service) && service.value.lock !== undefined &&
        Option.isSome(service.value.persistence)
      ? service.value.persistence.value.coordinator
      : undefined
    const startSession = (params: Parameters<typeof electricOptions.sync.sync>[0]) => {
      const current = ++sessions
      halted = false
      retired = Latch.makeUnsafe(false)
      session = electricOptions.sync.sync(fencedSession({
        ...params,
        markReady: () => {
          params.markReady()
          // A watcher has no resume metadata to write. For an empty up-to-date batch Electric therefore accepts
          // no transaction at all, then marks ready after processing its messages. This is its decoding receipt.
          if (params.metadata === undefined && decoded !== accepted) {
            decoded = accepted
            certify()
          }
        },
        commit: (signal) => {
          const batch = accepted
          const receipt = params.commit(signal)
          // Even a watcher's dropped source commit proves decoding finished, but it can certify recovery only
          // against metadata installed by the real collection. That installation may have arrived first.
          const delivered = () => {
            if (batch === accepted) decoded = batch
            certify()
          }
          if (receipt === true) {
            delivered()
            return true
          }
          return withAcceptedReceipt(receipt.then(delivered), whenSyncAccepted(receipt))
        }
      }, () => current === sessions)) as Session
    }
    const reset = eviction({
      id: options.id,
      coordinator,
      start: () => startSession(controls!),
      stop: stopSession,
      failure: (cause) => new SyncFailed({ cause })
    })
    yield* Effect.addFinalizer(() => Effect.sync(reset.close))
    const collectionOptions = {
      ...electricOptions,
      sync: {
        ...electricOptions.sync,
        sync: (params: Parameters<typeof electricOptions.sync.sync>[0]) => {
          controls = params
          reset.attach(params)
          return {
            ...session,
            ...(options.syncMode === "progressive"
              ? { loadSubset: (demand: never) => session?.loadSubset?.(demand) }
              : {}),
            cleanup: () => {
              controls = undefined
              reset.detach()
            }
          }
        }
      },
      onSyncCommit: ({ getMetadata }: Collection.SyncCommit) => {
        // Metadata also certifies empty shapes, which have no row change event.
        installed = getMetadata("electric:resume") as typeof installed
        reset.installed(getMetadata(resetToken))
        certify()
      }
    } as never
    const collection = yield* (options.persist === undefined
      ? Collection.make<A, Key, ElectricCollectionUtils<Row<unknown>>>(options.schema, collectionOptions)
      : Collection.make<A, Key, ElectricCollectionUtils<Row<unknown>>>(options.schema, collectionOptions, {
        persist: options.persist
      }))
    const utils = collection.tanstack.utils
    const evict = Effect.suspend(() => {
      if (controls === undefined && options.persist === undefined) return Effect.void
      return reset.evict((failed) => {
        const db = collection.tanstack
        if (db.status === "error") {
          failed()
          return () => undefined
        }
        const off = db.on("status:error", failed)
        try {
          db.startSyncImmediate()
          return off
        } catch (cause) {
          off()
          throw cause
        }
      })
    }).pipe(Effect.withSpan("electric.shape.evict", { attributes: { "electric.collection": options.id } }))
    self.current = {
      ...collection,
      sync: Stream.fromPubSub(events),
      applied: Stream.fromPubSub(applied),
      currentApplied: Effect.callback<void>((resume) => {
        if (closing.signal.aborted) return resume(Effect.interrupt)
        if (current()) return resume(Effect.void)
        waitingForApplied.add(resume)
        return Effect.sync(() => waitingForApplied.delete(resume))
      }),
      // The new session starts before `reconnect` returns, so a wait that follows it waits on that session.
      reconnect: Effect.gen(function*() {
        yield* woken.release
        if (halted && controls !== undefined && session !== undefined) {
          stopSession()
          startSession(controls)
        }
      }),
      evict,
      awaitTxId: (txid, timeout) => awaiting(() => utils.awaitTxId(txid, Duration.toMillis(timeout))),
      awaitMatch: (match, timeout) =>
        awaiting(() =>
          utils.awaitMatch(
            (message) =>
              isChangeMessage(message) &&
              match({ operation: message.headers.operation, value: message.value as Partial<A> }),
            Duration.toMillis(timeout)
          )
        )
    }
    return self.current
  })
}

/**
 * The HTTP status Electric or a proxy answered, if a failure carries one: an
 * Electric `FetchError`, or a `SyncFailed`, anywhere in its `cause` chain.
 * Use it on a `LoadFailed` from a collection or live query over the shape.
 *
 * @category utilities
 * @since 0.1.0
 */
export const statusOf = (failure: unknown): Option.Option<number> => {
  for (let at = failure, depth = 0; depth < 8 && typeof at === "object" && at !== null; depth++) {
    if (at instanceof FetchError) return Option.some(at.status)
    if (at instanceof SyncFailed && at.status !== undefined) return Option.some(at.status)
    at = (at as { readonly cause?: unknown }).cause
  }
  return Option.none()
}

/** A failure's name: a tagged error's tag, else its name, never its message. */
const nameOf = (cause: Error): string => "_tag" in cause ? String(cause._tag) : cause.name

const syncFailed = (cause: Error): SyncFailed =>
  new SyncFailed(cause instanceof FetchError ? { cause, status: cause.status } : { cause })

// What Electric's sync answers TanStack DB for one session: its cleanup, and in progressive mode its subset loads.
interface Session {
  readonly cleanup: () => void
  readonly loadSubset?: (demand: never) => unknown
}

// The schema with every field optional: an update carries only the columns that changed.
const columnwise = (schema: RowSchema<unknown>): Schema.Codec<unknown> =>
  // A row schema checks without transforming (`Collection.RowSchema`), so each field decodes with no services.
  Schema.Struct(
    Object.fromEntries(Object.entries(schema.fields).map(([name, field]) => [name, Schema.optionalKey(field)]))
  ) as unknown as Schema.Codec<unknown>

const awaiting = (wait: () => Promise<unknown>): Effect.Effect<void, AwaitTimeout | SyncFailed> =>
  Effect.tryPromise({
    try: wait,
    catch: (cause) =>
      cause instanceof TimeoutWaitingForTxIdError || cause instanceof TimeoutWaitingForMatchError
        ? new AwaitTimeout()
        : new SyncFailed({ cause })
  }).pipe(Effect.asVoid)
