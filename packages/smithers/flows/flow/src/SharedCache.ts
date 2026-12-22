/**
 * Shared opt-in stale-while-revalidate cache across durable flow executions.
 *
 * Returns cached data immediately when it exists, revalidates asynchronously
 * in the background, coalesces concurrent fetches (cold and stale), survives
 * caller exit, and preserves the last good value when revalidation fails.
 *
 * Distinct from deterministic replay of a single execution: replay reads from
 * the journal and re-derives a completed step's outcome; this cache shares
 * results across independent executions by caller-declared string keys.
 *
 * Persistent across processes when backed by a {@link SharedCachePersistence}
 * implementation (file-based, SQLite). The in-memory store serves single-
 * process and test scenarios. Repeat CLI invocations share the persistent
 * cache by target/scope and return stale immediately.
 *
 * **Guarantees:**
 * - staleTime defaults to 0: cold waits; repeats return stale immediately
 *   and check freshness in background.
 * - Concurrent cold callers for the same resolved key coalesce into one fetch.
 * - Background revalidation fibers are forked into the store's scope, surviving
 *   individual caller exits.
 * - Failed revalidation preserves last good data and records the error.
 * - `fresh: true` blocks until revalidation completes and fails if it fails.
 * - Scope is length-prefixed into resolved key (collision-free).
 * - Cancellation of a cold fetch cleans up the placeholder and settles waiters.
 * - Persistence layer evicts entries on invalidation.
 * - No side effects on steps that do not use SharedCache.
 * - No re-execution of completed steps on journal replay.
 *
 * @since 1.0.0
 */

import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

/**
 * The result of a cached query, modeled after React Query's `QueryResult`.
 *
 * @category models
 * @since 1.0.0
 */
export interface CacheResult<A> {
  readonly data: A
  readonly dataUpdatedAt: number
  readonly isStale: boolean
  readonly isFetching: boolean
  readonly error: unknown | undefined
  readonly errorUpdatedAt: number | undefined
  readonly fetchStatus: "fetching" | "idle"
}

/**
 * Cache scope discriminant. `"shared"` is global across all executions.
 * `{ flow: id }` and `{ run: id }` scope entries to a specific flow or
 * execution, with the identity length-prefixed in the resolved key to
 * prevent collisions.
 *
 * @category models
 * @since 1.0.0
 */
export type ScopeOption = "shared" | { readonly flow: string } | { readonly run: string }

/**
 * Options for a cached query.
 *
 * `staleTime` defaults to 0: the first call (cold) always executes and waits;
 * subsequent calls immediately return the cached value and check freshness in
 * the background.
 *
 * @category models
 * @since 1.0.0
 */
export interface QueryOptions<A, E, R> {
  readonly key: string
  readonly fn: () => Effect.Effect<A, E, R>
  /** Milliseconds data is considered fresh. Default 0. */
  readonly staleTime?: number | undefined
  /** Milliseconds to keep stale data before eviction. Default Infinity. */
  readonly gcTime?: number | undefined
  /** Cache scope. Default `"shared"`. */
  readonly scope?: ScopeOption | undefined
  /** When true, blocks until revalidation completes. Fails if it fails. */
  readonly fresh?: boolean | undefined
}

/**
 * A serializable cache entry for persistent storage across processes.
 *
 * @category models
 * @since 1.0.0
 */
export interface PersistedEntry {
  readonly data: unknown
  readonly dataUpdatedAt: number
  readonly error: unknown | undefined
  readonly errorUpdatedAt: number | undefined
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

/**
 * Injectable persistence backend for cross-process cache sharing.
 *
 * Platform packages provide concrete implementations (file-based, SQLite).
 * When absent, the store operates in memory only.
 *
 * @category services
 * @since 1.0.0
 */
export class SharedCachePersistence extends Context.Service<SharedCachePersistence, {
  readonly read: (resolvedKey: string) => Effect.Effect<PersistedEntry | undefined>
  readonly write: (resolvedKey: string, entry: PersistedEntry) => Effect.Effect<void>
  readonly remove: (resolvedKey: string) => Effect.Effect<void>
  readonly removeAll: () => Effect.Effect<void>
}>()("@smthrs/flow/SharedCachePersistence") {}

/**
 * Service interface for the shared cache store.
 *
 * @category models
 * @since 1.0.0
 */
export interface SharedCacheStoreService {
  readonly query: <A, E, R>(options: QueryOptions<A, E, R>) => Effect.Effect<CacheResult<A>, E, R>
  readonly invalidate: (key: string, scope?: ScopeOption) => Effect.Effect<void>
  readonly invalidateAll: Effect.Effect<void>
}

/**
 * Service tag for the shared cache store.
 *
 * @category services
 * @since 1.0.0
 */
export class SharedCacheStore extends Context.Service<SharedCacheStore, SharedCacheStoreService>()(
  "@smthrs/flow/SharedCacheStore"
) {}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

const resolveKey = (scope: ScopeOption, key: string): string => {
  if (scope === "shared") return `shared:${key}`
  if ("flow" in scope) return `flow:${scope.flow.length}:${scope.flow}:${key}`
  return `run:${scope.run.length}:${scope.run}:${key}`
}

interface MemEntry {
  populated: boolean
  data: unknown
  dataUpdatedAt: number
  error: unknown | undefined
  errorUpdatedAt: number | undefined
  inflight: Deferred.Deferred<unknown, unknown> | undefined
  inflightFiber: Fiber.Fiber<void> | undefined
}

const toResult = <A>(entry: MemEntry, staleTime: number, fetching: boolean): CacheResult<A> => ({
  data: entry.data as A,
  dataUpdatedAt: entry.dataUpdatedAt,
  isStale: (Date.now() - entry.dataUpdatedAt) >= staleTime,
  isFetching: fetching,
  error: entry.error,
  errorUpdatedAt: entry.errorUpdatedAt,
  fetchStatus: fetching ? "fetching" : "idle"
})

// ---------------------------------------------------------------------------
// Store constructor
// ---------------------------------------------------------------------------

/**
 * Creates an in-memory shared cache store. Background revalidation fibers are
 * forked into the layer's scope so they survive individual caller exits.
 *
 * When an optional {@link SharedCachePersistence} is available, entries are
 * read from and written to persistent storage so they survive process exit.
 *
 * @category constructors
 * @since 1.0.0
 */
export const makeStore = Effect.gen(function*() {
  const storeScope = yield* Effect.scope
  const persistence = yield* Effect.serviceOption(SharedCachePersistence)
  const entries = new Map<string, MemEntry>()

  const persistEntry = (resolved: string, entry: MemEntry): Effect.Effect<void> => {
    if (Option.isNone(persistence)) return Effect.void
    if (!entries.has(resolved)) return Effect.void
    return persistence.value.write(resolved, {
      data: entry.data,
      dataUpdatedAt: entry.dataUpdatedAt,
      error: entry.error,
      errorUpdatedAt: entry.errorUpdatedAt
    })
  }

  const doRevalidate = <A, E, R>(
    resolved: string,
    entry: MemEntry,
    fn: () => Effect.Effect<A, E, R>,
    signal: Deferred.Deferred<unknown, unknown>
  ): Effect.Effect<void, never, R> =>
    Effect.onInterrupt(
      Effect.gen(function*() {
        const exit = yield* Effect.exit(fn())
        if (Exit.isSuccess(exit)) {
          entry.data = exit.value
          entry.dataUpdatedAt = Date.now()
          entry.error = undefined
          entry.errorUpdatedAt = undefined
          yield* persistEntry(resolved, entry)
          Deferred.doneUnsafe(signal, Exit.succeed(exit.value))
        } else {
          entry.error = exit.cause
          entry.errorUpdatedAt = Date.now()
          yield* persistEntry(resolved, entry)
          Deferred.doneUnsafe(signal, exit as Exit.Exit<unknown, unknown>)
        }
        if (entry.inflight === signal) {
          entry.inflight = undefined
          entry.inflightFiber = undefined
        }
      }),
      () =>
        Effect.sync(() => {
          if (entry.inflight === signal) {
            entry.inflight = undefined
            entry.inflightFiber = undefined
          }
          Deferred.doneUnsafe(signal, Exit.die("SharedCache: revalidation interrupted"))
        })
    )

  const ensureRevalidation = <A, E, R>(
    resolved: string,
    entry: MemEntry,
    fn: () => Effect.Effect<A, E, R>
  ): Effect.Effect<Deferred.Deferred<unknown, unknown>, never, R> =>
    Effect.suspend(() => {
      if (entry.inflight !== undefined) return Effect.succeed(entry.inflight)
      const signal = Deferred.makeUnsafe<unknown, unknown>()
      entry.inflight = signal
      return Effect.map(
        Effect.forkIn(doRevalidate(resolved, entry, fn, signal), storeScope),
        (fiber) => {
          entry.inflightFiber = fiber
          return signal
        }
      )
    })

  const queryImpl = <A, E, R>(options: QueryOptions<A, E, R>): Effect.Effect<CacheResult<A>, E, R> => {
    const staleTime = options.staleTime ?? 0
    const gcTime = options.gcTime ?? Number.POSITIVE_INFINITY
    const resolved = resolveKey(options.scope ?? "shared", options.key)

    return Effect.gen(function*() {
      // Phase 1: synchronous in-memory lookup
      let entry = entries.get(resolved)

      // Phase 2: check persistence if not in memory
      if (entry === undefined && Option.isSome(persistence)) {
        const persisted = yield* persistence.value.read(resolved)
        // Re-check memory after async read — a concurrent caller may have
        // populated the slot while we were reading persistence.
        entry = entries.get(resolved)
        if (entry === undefined && persisted !== undefined) {
          entry = {
            populated: true,
            data: persisted.data,
            dataUpdatedAt: persisted.dataUpdatedAt,
            error: persisted.error,
            errorUpdatedAt: persisted.errorUpdatedAt,
            inflight: undefined,
            inflightFiber: undefined
          }
          entries.set(resolved, entry)
        }
      }

      // Phase 3: if another concurrent caller created a cold placeholder,
      // join their inflight rather than starting a second fetch.
      if (entry !== undefined && !entry.populated && entry.inflight !== undefined) {
        yield* (Deferred.await(entry.inflight) as Effect.Effect<unknown, E>)
        return toResult<A>(entry, staleTime, false)
      }

      // Phase 4: populated entry — check freshness
      if (entry !== undefined && entry.populated) {
        const age = Date.now() - entry.dataUpdatedAt
        if (age < gcTime) {
          if (age < staleTime && !options.fresh) {
            return toResult<A>(entry, staleTime, entry.inflight !== undefined)
          }
          if (age >= staleTime && !options.fresh) {
            yield* ensureRevalidation(resolved, entry, options.fn)
            return toResult<A>(entry, staleTime, true)
          }
          if (options.fresh) {
            const signal = yield* ensureRevalidation(resolved, entry, options.fn)
            yield* (Deferred.await(signal) as Effect.Effect<unknown, E>)
            return toResult<A>(entry, staleTime, false)
          }
        }
        // Expired (past gcTime) — fall through to cold miss
      }

      // Phase 5: cold miss — re-check for concurrent placeholder
      entry = entries.get(resolved)
      if (entry !== undefined && entry.inflight !== undefined) {
        yield* (Deferred.await(entry.inflight) as Effect.Effect<unknown, E>)
        return toResult<A>(entry, staleTime, false)
      }

      // Phase 6: true cold miss — claim slot synchronously, then fetch
      const signal = Deferred.makeUnsafe<unknown, unknown>()
      const placeholder: MemEntry = {
        populated: false,
        data: undefined,
        dataUpdatedAt: 0,
        error: undefined,
        errorUpdatedAt: undefined,
        inflight: signal,
        inflightFiber: undefined
      }
      entries.set(resolved, placeholder)

      return yield* Effect.onInterrupt(
        Effect.gen(function*() {
          const exit = yield* Effect.exit(options.fn())
          if (Exit.isFailure(exit)) {
            if (entries.get(resolved) === placeholder) entries.delete(resolved)
            Deferred.doneUnsafe(signal, exit as Exit.Exit<unknown, unknown>)
            return yield* Effect.failCause(exit.cause)
          }
          placeholder.populated = true
          placeholder.data = exit.value
          placeholder.dataUpdatedAt = Date.now()
          placeholder.inflight = undefined
          placeholder.inflightFiber = undefined
          Deferred.doneUnsafe(signal, Exit.succeed(exit.value))
          yield* persistEntry(resolved, placeholder)
          return toResult<A>(placeholder, staleTime, false)
        }),
        () =>
          Effect.sync(() => {
            if (entries.get(resolved) === placeholder) entries.delete(resolved)
            Deferred.doneUnsafe(signal, Exit.die("SharedCache: cold fetch interrupted"))
          })
      )
    })
  }

  const invalidateImpl = (key: string, scope?: ScopeOption): Effect.Effect<void> =>
    Effect.gen(function*() {
      const resolved = resolveKey(scope ?? "shared", key)
      const entry = entries.get(resolved)
      if (entry !== undefined) {
        entries.delete(resolved)
        if (entry.inflightFiber !== undefined) {
          yield* Fiber.interrupt(entry.inflightFiber)
        }
      }
      if (Option.isSome(persistence)) {
        yield* persistence.value.remove(resolved)
      }
    })

  const invalidateAllImpl: Effect.Effect<void> = Effect.gen(function*() {
    const fibers: Array<Fiber.Fiber<void>> = []
    for (const [, entry] of entries) {
      if (entry.inflightFiber !== undefined) fibers.push(entry.inflightFiber)
    }
    entries.clear()
    for (const fiber of fibers) yield* Fiber.interrupt(fiber)
    if (Option.isSome(persistence)) {
      yield* persistence.value.removeAll()
    }
  })

  return SharedCacheStore.of({
    query: queryImpl,
    invalidate: invalidateImpl,
    invalidateAll: invalidateAllImpl
  })
})

// ---------------------------------------------------------------------------
// Layers
// ---------------------------------------------------------------------------

/**
 * Layer providing an in-memory shared cache store. For cross-process
 * persistence, provide {@link SharedCachePersistence} to the layer's context.
 *
 * @category layers
 * @since 1.0.0
 */
export const layer: Layer.Layer<SharedCacheStore> = Layer.effect(SharedCacheStore)(makeStore)

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Queries the shared cache with stale-while-revalidate semantics.
 *
 * @category queries
 * @since 1.0.0
 */
export const query = <A, E, R>(
  options: QueryOptions<A, E, R>
): Effect.Effect<CacheResult<A>, E, R | SharedCacheStore> =>
  Effect.flatMap(SharedCacheStore, (store) => store.query(options))

/**
 * Invalidates a single cache entry by key.
 *
 * @category mutations
 * @since 1.0.0
 */
export const invalidate = (key: string, scope?: ScopeOption): Effect.Effect<void, never, SharedCacheStore> =>
  Effect.flatMap(SharedCacheStore, (store) => store.invalidate(key, scope))

/**
 * Invalidates all cache entries.
 *
 * @category mutations
 * @since 1.0.0
 */
export const invalidateAll: Effect.Effect<void, never, SharedCacheStore> = Effect.flatMap(
  SharedCacheStore,
  (store) => store.invalidateAll
)

/**
 * Provides an in-memory shared cache store for the duration of an effect.
 *
 * @category combinators
 * @since 1.0.0
 */
export const withStore = <A, E, R>(
  effect: Effect.Effect<A, E, R | SharedCacheStore>
): Effect.Effect<A, E, Exclude<R, SharedCacheStore>> =>
  Effect.provide(effect, layer) as Effect.Effect<A, E, Exclude<R, SharedCacheStore>>

// ---------------------------------------------------------------------------
// Test utilities
// ---------------------------------------------------------------------------

/**
 * Creates an in-memory {@link SharedCachePersistence} for testing.
 *
 * The backing map survives across store instances within one process, so
 * tests can demonstrate cross-"process" persistence by creating multiple
 * stores against the same persistence.
 *
 * @category test
 * @since 1.0.0
 */
export const makeMemoryPersistence = (): SharedCachePersistence["Service"] => {
  const store = new Map<string, PersistedEntry>()
  return SharedCachePersistence.of({
    read: (key) => Effect.sync(() => store.get(key)),
    write: (key, entry) =>
      Effect.sync(() => {
        store.set(key, entry)
      }),
    remove: (key) =>
      Effect.sync(() => {
        store.delete(key)
      }),
    removeAll: () =>
      Effect.sync(() => {
        store.clear()
      })
  })
}

/**
 * Layer providing a test-only in-memory persistence backend.
 *
 * @category test
 * @since 1.0.0
 */
export const layerMemoryPersistence: Layer.Layer<SharedCachePersistence> = Layer.sync(SharedCachePersistence)(() =>
  makeMemoryPersistence()
)
