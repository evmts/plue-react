/**
 * SharedCache: stale-while-revalidate across durable flow executions.
 *
 * Tests timing, concurrency coalescing, error preservation, fresh-mode
 * failures, scope isolation, persistence, invalidation, and cancellation.
 */
import { describe, expect, it } from "@effect/vitest"
import { Action, Flow, Interpreter, SharedCache } from "@smthrs/flow"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Scheduler from "effect/Scheduler"
import * as Schema from "effect/Schema"
import { effect } from "./Harness.ts"
import { layerWired, makeMemoryState } from "./MemoryFlowRuntime.ts"

class TestError extends Schema.TaggedError<TestError>()("TestError", {
  message: Schema.String
}) {}

const storeLayer = Layer.effect(SharedCache.SharedCacheStore)(
  Effect.map(SharedCache.makeStore, (store) =>
    SharedCache.SharedCacheStore.of({
      query: store.query,
      invalidate: store.invalidate,
      invalidateAll: store.invalidateAll
    }))
)

const run = <A, E>(effect: Effect.Effect<A, E, SharedCache.SharedCacheStore>) => Effect.provide(effect, storeLayer)

describe("SharedCache", () => {
  describe("cold miss", () => {
    it.effect("executes fn synchronously on first call", () =>
      run(Effect.gen(function*() {
        let called = 0
        const result = yield* SharedCache.query({
          key: "cold",
          fn: () =>
            Effect.sync(() => {
              called++
              return 42
            })
        })
        expect(result.data).toBe(42)
        expect(result.isStale).toBe(true)
        expect(result.isFetching).toBe(false)
        expect(result.fetchStatus).toBe("idle")
        expect(result.error).toBeUndefined()
        expect(called).toBe(1)
      })))

    it.effect("cold miss with staleTime>0 returns fresh", () =>
      run(Effect.gen(function*() {
        const result = yield* SharedCache.query({
          key: "cold-fresh",
          fn: () => Effect.succeed("hello"),
          staleTime: 60_000
        })
        expect(result.data).toBe("hello")
        expect(result.isStale).toBe(false)
      })))

    it.effect("a synchronous throw releases the cold slot", () =>
      run(Effect.gen(function*() {
        const key = "throw"
        const error = new Error("constructing fetch")
        const fail = (): Effect.Effect<string> => {
          throw error
        }
        const exit = yield* Effect.exit(SharedCache.query({ key, fn: fail }))
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(error)
        expect((yield* SharedCache.query({ key, fn: () => Effect.succeed("retry") })).data).toBe("retry")
      })))

    it.effect("a cold defect reaches every waiting reader before a replacement can fetch", () =>
      run(Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const error = new Error("fetch failed")
        const key = "defect"
        const first = yield* Effect.forkChild(
          SharedCache.query({
            key,
            fn: () => Effect.andThen(Deferred.await(gate), Effect.die(error))
          }),
          { startImmediately: true }
        )
        const second = yield* Effect.forkChild(
          SharedCache.query({
            key,
            fn: () => Effect.die("duplicate fetch")
          }),
          { startImmediately: true }
        )
        yield* Deferred.succeed(gate, undefined)
        for (const fiber of [first, second]) {
          const exit = yield* Fiber.await(fiber)
          expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(error)
        }
        expect((yield* SharedCache.query({ key, fn: () => Effect.succeed("retry") })).data).toBe("retry")
      })))

    it.effect("cold miss propagates fn error", () =>
      run(Effect.gen(function*() {
        const exit = yield* Effect.exit(SharedCache.query({
          key: "cold-err",
          fn: () => Effect.fail(new TestError({ message: "boom" }))
        }))
        expect(Exit.isFailure(exit)).toBe(true)
      })))

    it.effect("concurrent cold misses coalesce into one fetch", () =>
      run(Effect.gen(function*() {
        let calls = 0
        const gate = yield* Deferred.make<void>()
        const fn = () =>
          Effect.gen(function*() {
            calls++
            yield* Deferred.await(gate)
            return "result"
          })

        const fiber1 = yield* Effect.forkChild(SharedCache.query({ key: "coalesce", fn }))
        const fiber2 = yield* Effect.forkChild(SharedCache.query({ key: "coalesce", fn }))
        yield* Effect.yieldNow
        yield* Deferred.succeed(gate, undefined as void)

        const r1 = yield* Fiber.join(fiber1)
        const r2 = yield* Fiber.join(fiber2)
        expect(r1.data).toBe("result")
        expect(r2.data).toBe("result")
        expect(calls).toBe(1)
      })))
  })

  describe("stale-while-revalidate", () => {
    it.effect("staleTime=0 returns stale immediately on repeat, triggers background revalidation", () =>
      run(Effect.gen(function*() {
        let version = 1
        const fn = () => Effect.succeed(version++)

        const first = yield* SharedCache.query({ key: "swr", fn })
        expect(first.data).toBe(1)
        expect(first.isFetching).toBe(false)

        const second = yield* SharedCache.query({ key: "swr", fn })
        expect(second.data).toBe(1)
        expect(second.isStale).toBe(true)
        expect(second.isFetching).toBe(true)
        expect(second.fetchStatus).toBe("fetching")

        yield* Effect.yieldNow
        yield* Effect.yieldNow

        const third = yield* SharedCache.query({ key: "swr", fn })
        expect(third.data).toBe(2)
      })))

    it.effect("staleTime>0 returns fresh without revalidation while fresh", () =>
      run(Effect.gen(function*() {
        let calls = 0
        const fn = () => Effect.sync(() => ++calls)

        yield* SharedCache.query({ key: "fresh-window", fn, staleTime: 60_000 })
        expect(calls).toBe(1)

        const second = yield* SharedCache.query({ key: "fresh-window", fn, staleTime: 60_000 })
        expect(second.data).toBe(1)
        expect(second.isStale).toBe(false)
        expect(second.isFetching).toBe(false)
        expect(calls).toBe(1)
      })))
  })

  describe("error preservation", () => {
    it.effect("failed revalidation preserves last good data and records error", () =>
      run(Effect.gen(function*() {
        let shouldFail = false
        const fn = () =>
          shouldFail
            ? Effect.fail(new TestError({ message: "revalidation failed" }))
            : Effect.succeed("good-data")

        yield* SharedCache.query({ key: "err-preserve", fn })

        shouldFail = true
        const stale = yield* SharedCache.query({ key: "err-preserve", fn })
        expect(stale.data).toBe("good-data")
        expect(stale.isFetching).toBe(true)

        yield* Effect.yieldNow
        yield* Effect.yieldNow

        const after = yield* SharedCache.query({ key: "err-preserve", fn })
        expect(after.data).toBe("good-data")
        expect(after.error).toBeDefined()
        expect(after.errorUpdatedAt).toBeDefined()
      })))
  })

  describe("fresh mode", () => {
    it.effect("fresh: true blocks until revalidation completes", () =>
      run(Effect.gen(function*() {
        let version = 1
        const gate = yield* Deferred.make<void>()
        const fn = () =>
          Effect.gen(function*() {
            if (version > 1) yield* Deferred.await(gate)
            return version++
          })

        yield* SharedCache.query({ key: "blocking", fn })

        const freshFiber = yield* Effect.forkChild(
          SharedCache.query({ key: "blocking", fn, fresh: true })
        )
        yield* Effect.yieldNow
        yield* Deferred.succeed(gate, undefined as void)

        const result = yield* Fiber.join(freshFiber)
        expect(result.data).toBe(2)
        expect(result.isFetching).toBe(false)
      })))

    it.effect("fresh: true fails when revalidation fails", () =>
      run(Effect.gen(function*() {
        yield* SharedCache.query({
          key: "fresh-fail",
          fn: () => Effect.succeed("initial")
        })

        const exit = yield* Effect.exit(SharedCache.query({
          key: "fresh-fail",
          fn: () => Effect.fail(new TestError({ message: "fail" })),
          fresh: true
        }))
        expect(Exit.isFailure(exit)).toBe(true)
      })))
  })

  describe("scope isolation", () => {
    it.effect("different scopes do not collide on same key", () =>
      run(Effect.gen(function*() {
        const r1 = yield* SharedCache.query({
          key: "same-key",
          fn: () => Effect.succeed("shared-value"),
          scope: "shared"
        })
        const r2 = yield* SharedCache.query({
          key: "same-key",
          fn: () => Effect.succeed("flow-value"),
          scope: { flow: "my-flow" }
        })
        const r3 = yield* SharedCache.query({
          key: "same-key",
          fn: () => Effect.succeed("run-value"),
          scope: { run: "my-run" }
        })
        expect(r1.data).toBe("shared-value")
        expect(r2.data).toBe("flow-value")
        expect(r3.data).toBe("run-value")
      })))

    it.effect("different flow IDs on same key do not collide", () =>
      run(Effect.gen(function*() {
        const r1 = yield* SharedCache.query({
          key: "k",
          fn: () => Effect.succeed("a"),
          scope: { flow: "flow-a" }
        })
        const r2 = yield* SharedCache.query({
          key: "k",
          fn: () => Effect.succeed("b"),
          scope: { flow: "flow-b" }
        })
        expect(r1.data).toBe("a")
        expect(r2.data).toBe("b")
      })))
  })

  describe("invalidation", () => {
    it.effect("invalidate removes entry and next query is a cold miss", () =>
      run(Effect.gen(function*() {
        let calls = 0
        const fn = () => Effect.sync(() => ++calls)

        yield* SharedCache.query({ key: "inv", fn })
        expect(calls).toBe(1)

        yield* SharedCache.invalidate("inv")

        yield* SharedCache.query({ key: "inv", fn })
        expect(calls).toBe(2)
      })))

    it.effect("invalidateAll clears everything", () =>
      run(Effect.gen(function*() {
        let calls = 0
        const fn = () => Effect.sync(() => ++calls)

        yield* SharedCache.query({ key: "a", fn })
        yield* SharedCache.query({ key: "b", fn })
        expect(calls).toBe(2)

        yield* SharedCache.invalidateAll

        yield* SharedCache.query({ key: "a", fn })
        yield* SharedCache.query({ key: "b", fn })
        expect(calls).toBe(4)
      })))
  })

  describe("concurrency", () => {
    it.effect("keeps a completed cold fill when a competing reader yields before claiming the slot", () =>
      Effect.gen(function*() {
        const store = yield* SharedCache.makeStore
        // Sweep yields on either side of the lookup and claim. The second
        // reader can finish its entire fetch while the first is paused.
        for (let budget = 3; budget <= 8; budget++) {
          let calls = 0
          const query = store.query({
            key: `cold-${budget}`,
            staleTime: Infinity,
            fn: () => Effect.sync(() => ++calls)
          })
          const first = yield* Effect.forkChild(
            query.pipe(
              Effect.provideService(Scheduler.MaxOpsBeforeYield, budget)
            ),
            { startImmediately: true }
          )
          const second = yield* query
          const resumed = yield* Fiber.join(first)
          expect({ budget, calls, results: [resumed.data, second.data] }).toEqual({ budget, calls: 1, results: [1, 1] })
          expect(resumed.fetchStatus).toBe("idle")
        }
      }))

    it.effect("concurrent stale reads coalesce revalidation", () =>
      run(Effect.gen(function*() {
        let revalidations = 0
        let version = 1
        const fn = () =>
          Effect.sync(() => {
            revalidations++
            return version++
          })

        yield* SharedCache.query({ key: "coal", fn })
        expect(revalidations).toBe(1)

        const f1 = yield* Effect.forkChild(SharedCache.query({ key: "coal", fn }))
        const f2 = yield* Effect.forkChild(SharedCache.query({ key: "coal", fn }))
        yield* Effect.yieldNow

        const r1 = yield* Fiber.join(f1)
        const r2 = yield* Fiber.join(f2)
        expect(r1.data).toBe(1)
        expect(r2.data).toBe(1)
        expect(r1.isFetching).toBe(true)
        expect(r2.isFetching).toBe(true)

        yield* Effect.yieldNow

        expect(revalidations).toBe(2)
      })))
  })

  describe("invalidation during a fetch", () => {
    it.effect("skips a queued write invalidated while the previous write is still running", () =>
      Effect.gen(function*() {
        const memory = SharedCache.makeMemoryPersistence()
        const release = yield* Deferred.make<void>()
        const writes: Array<unknown> = []
        const store = yield* SharedCache.makeStore.pipe(Effect.provideService(SharedCache.SharedCachePersistence, {
          ...memory,
          write: (key, entry) =>
            Effect.gen(function*() {
              writes.push(entry.data)
              yield* Deferred.await(release)
              yield* memory.write(key, entry)
            })
        }))
        const key = "queued"
        const fetch = (value: string) => store.query({ key, gcTime: 0, fn: () => Effect.succeed(value) })
        const first = yield* Effect.forkChild(fetch("old"), { startImmediately: true })
        const second = yield* Effect.forkChild(fetch("replacement"), { startImmediately: true })
        const removal = yield* Effect.forkChild(store.invalidate(key), { startImmediately: true })
        yield* Deferred.succeed(release, undefined)
        expect((yield* Fiber.join(first)).data).toBe("old")
        expect((yield* Fiber.join(second)).data).toBe("replacement")
        yield* Fiber.join(removal)
        expect(writes).toEqual(["old"])
        const reopened = yield* SharedCache.makeStore.pipe(
          Effect.provideService(SharedCache.SharedCachePersistence, memory)
        )
        const result = yield* reopened.query({ key, staleTime: Infinity, fn: () => Effect.succeed("miss") })
        expect(result.data).toBe("miss")
      }))

    it.effect("keeps reads behind the last overlapping clear and skips an invalidated read", () =>
      Effect.gen(function*() {
        const memory = SharedCache.makeMemoryPersistence()
        const firstGate = yield* Deferred.make<void>()
        const secondGate = yield* Deferred.make<void>()
        const events: Array<string> = []
        let clears = 0
        const store = yield* SharedCache.makeStore.pipe(Effect.provideService(SharedCache.SharedCachePersistence, {
          read: (key) =>
            Effect.suspend(() => {
              events.push("read")
              return memory.read(key)
            }),
          write: (key, entry) =>
            Effect.suspend(() => {
              events.push("write")
              return memory.write(key, entry)
            }),
          remove: (key) =>
            Effect.suspend(() => {
              events.push("remove")
              return memory.remove(key)
            }),
          removeAll: () =>
            Effect.gen(function*() {
              const id = ++clears
              events.push(`begin ${id}`)
              yield* Deferred.await(id === 1 ? firstGate : secondGate)
              yield* memory.removeAll()
              events.push(`end ${id}`)
            })
        }))
        const first = yield* Effect.forkChild(store.invalidateAll, { startImmediately: true })
        const second = yield* Effect.forkChild(store.invalidateAll, { startImmediately: true })
        yield* Deferred.succeed(firstGate, undefined)
        yield* Fiber.join(first)
        const key = "between-clears"
        const reader = yield* Effect.forkChild(
          store.query({
            key,
            fn: () => Effect.succeed("new")
          }),
          { startImmediately: true }
        )
        const removal = yield* Effect.forkChild(store.invalidate(key), { startImmediately: true })
        yield* Deferred.succeed(secondGate, undefined)
        yield* Fiber.join(second)
        yield* Fiber.join(removal)
        expect((yield* Fiber.join(reader)).data).toBe("new")
        expect(events).toEqual(["begin 1", "end 1", "begin 2", "end 2", "remove", "write"])
      }))

    for (const outcome of ["success", "failure", "interrupt"] as const) {
      it.effect(`keeps the replacement after a late cold ${outcome}`, () =>
        Effect.gen(function*() {
          const store = yield* SharedCache.makeStore
          const gate = yield* Deferred.make<string, TestError>()
          const key = "replace"
          const first = yield* Effect.forkChild(store.query({ key, fn: () => Deferred.await(gate) }), {
            startImmediately: true
          })
          yield* store.invalidate(key)
          const replacement = { key, fn: () => Effect.succeed("new"), staleTime: Infinity }
          yield* store.query(replacement)
          if (outcome === "interrupt") yield* Fiber.interrupt(first)
          else if (outcome === "failure") yield* Deferred.fail(gate, new TestError({ message: "obsolete" }))
          else yield* Deferred.succeed(gate, "old")
          expect(Exit.isSuccess(yield* Fiber.await(first))).toBe(outcome === "success")

          const read = { ...replacement, fn: () => Effect.die("lost replacement") }
          expect((yield* store.query(read)).data).toBe("new")
          const reopened = yield* SharedCache.makeStore
          expect((yield* reopened.query(read)).data).toBe("new")
        }).pipe(Effect.provide(SharedCache.layerMemoryPersistence)))
    }

    for (const all of [false, true]) {
      for (const phase of ["read", "write"] as const) {
        it.effect(`orders a delayed cold ${phase} against ${all ? "invalidateAll" : "invalidate"}`, () =>
          Effect.gen(function*() {
            const memory = SharedCache.makeMemoryPersistence()
            const started = yield* Deferred.make<void>()
            const release = yield* Deferred.make<void>()
            const pause = Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(release))
            const key = "delayed"
            const open = SharedCache.makeStore.pipe(Effect.provideService(SharedCache.SharedCachePersistence, memory))
            const seed = { key, staleTime: Infinity, fn: () => Effect.succeed("old") }
            if (phase === "read") yield* (yield* open).query(seed)
            const store = yield* SharedCache.makeStore.pipe(Effect.provideService(SharedCache.SharedCachePersistence, {
              ...memory,
              read: (k) => memory.read(k).pipe(Effect.tap(() => phase === "read" ? pause : Effect.void)),
              write: (k, data) => Effect.andThen(data.data === "old" ? pause : Effect.void, memory.write(k, data))
            }))
            const first = yield* Effect.forkChild(store.query(
              phase === "read" ?
                {
                  ...seed,
                  fn: () => Effect.succeed("new")
                } :
                seed
            ))
            yield* Deferred.await(started)
            const clear = all ? store.invalidateAll : store.invalidate(key)
            const replace = Effect.andThen(clear, store.query({ ...seed, fn: () => Effect.succeed("new") }))
            if (phase === "read") {
              yield* clear
              yield* Deferred.succeed(release, undefined)
              expect((yield* Fiber.join(first)).data).toBe("new")
            } else {
              const replacement = yield* Effect.forkChild(replace, { startImmediately: true })
              yield* Deferred.succeed(release, undefined)
              yield* Fiber.join(first)
              yield* Fiber.join(replacement)
            }
            for (const reader of [store, yield* open]) {
              expect((yield* reader.query({ ...seed, fn: () => Effect.die("missing write") })).data).toBe("new")
            }
          }))
      }

      it.effect(`interrupts background work and clears ${all ? "all keys" : "one key"} in persistence`, () =>
        Effect.gen(function*() {
          const store = yield* SharedCache.makeStore
          const started = yield* Deferred.make<void>()
          const stopped = yield* Deferred.make<void>()
          const key = "refresh"
          const seed = { fn: () => Effect.succeed("seed") }
          yield* store.query({ key, ...seed })
          yield* store.query({ key: "other", ...seed })
          yield* store.query({
            key,
            fn: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() => Deferred.succeed(stopped, undefined))
              )
          })
          yield* Deferred.await(started)
          const waiter = yield* Effect.forkChild(store.query({ key, ...seed, fresh: true }), { startImmediately: true })
          yield* (all ? store.invalidateAll : store.invalidate(key))
          expect(yield* Deferred.isDone(stopped)).toBe(true)
          expect(Exit.isFailure(yield* Fiber.await(waiter))).toBe(true)
          const reopened = yield* SharedCache.makeStore
          const read = { fn: () => Effect.succeed("miss"), staleTime: Infinity }
          expect((yield* reopened.query({ key, ...read })).data).toBe("miss")
          expect((yield* reopened.query({ key: "other", ...read })).data).toBe(all ? "miss" : "seed")
        }).pipe(Effect.provide(SharedCache.layerMemoryPersistence)))
    }

    it.effect("settles a fresh reader even if invalidation wins before the refresh starts", () =>
      Effect.gen(function*() {
        const key = "scheduled"
        const store = yield* SharedCache.makeStore
        yield* store.query({ key, fn: () => Effect.succeed("seed") })
        const reader = yield* Effect.forkChild(store.query({ key, fresh: true, fn: () => Effect.never }), {
          startImmediately: true
        })
        yield* store.invalidate(key)
        expect(Exit.isFailure(yield* Fiber.await(reader))).toBe(true)
      }))

    it.effect("settles a fresh reader when invalidation interrupts the refresh write", () =>
      Effect.gen(function*() {
        const writing = yield* Deferred.make<void>()
        const memory = SharedCache.makeMemoryPersistence()
        const store = yield* SharedCache.makeStore.pipe(
          Effect.provideService(SharedCache.SharedCachePersistence, {
            ...memory,
            write: (key, entry) =>
              entry.data === "refresh"
                ? Deferred.succeed(writing, undefined).pipe(Effect.andThen(Effect.never))
                : memory.write(key, entry)
          })
        )
        const key = "persisting"
        yield* store.query({ key, fn: () => Effect.succeed("seed") })
        const reader = yield* Effect.forkChild(store.query({ key, fresh: true, fn: () => Effect.succeed("refresh") }))
        yield* Deferred.await(writing)
        yield* store.invalidate(key)
        expect(Exit.isFailure(yield* Fiber.await(reader))).toBe(true)
        const retry = yield* store.query({ key, staleTime: Infinity, fn: () => Effect.succeed("new") })
        expect(retry.data).toBe("new")
      }))

    it.effect("removes a persisted key before the new store has read it", () =>
      Effect.gen(function*() {
        const initial = yield* SharedCache.makeStore
        yield* initial.query({ key: "disk", fn: () => Effect.succeed("old") })
        const store = yield* SharedCache.makeStore
        yield* store.invalidate("disk")
        const result = yield* store.query({ key: "disk", fn: () => Effect.succeed("new"), staleTime: Infinity })
        expect(result.data).toBe("new")
      }).pipe(Effect.provide(SharedCache.layerMemoryPersistence)))

    it.effect("joins an active refresh even when the cached value has expired", () =>
      run(Effect.gen(function*() {
        const key = "expired"
        const gate = yield* Deferred.make<string>()
        yield* SharedCache.query({ key, fn: () => Effect.succeed("old") })
        yield* SharedCache.query({ key, fn: () => Deferred.await(gate) })
        const waiter = yield* Effect.forkChild(
          SharedCache.query({ key, gcTime: 0, fn: () => Effect.die("duplicate refresh") }),
          { startImmediately: true }
        )
        yield* Deferred.succeed(gate, "fresh")
        expect((yield* Fiber.join(waiter)).data).toBe("fresh")
      })))
  })

  describe("persistence", () => {
    it.effect("persists entries and loads them in a fresh store", () =>
      Effect.gen(function*() {
        const persistence = SharedCache.makeMemoryPersistence()

        const makeLayer = () =>
          Layer.effect(SharedCache.SharedCacheStore)(
            Effect.map(SharedCache.makeStore, (store) =>
              SharedCache.SharedCacheStore.of({
                query: store.query,
                invalidate: store.invalidate,
                invalidateAll: store.invalidateAll
              })).pipe(
                Effect.provideService(SharedCache.SharedCachePersistence, persistence)
              )
          )

        let calls = 0
        const fn = () => Effect.sync(() => ++calls)

        yield* Effect.provide(
          SharedCache.query({ key: "persist", fn, staleTime: 60_000 }),
          makeLayer()
        )
        expect(calls).toBe(1)

        const result = yield* Effect.provide(
          SharedCache.query({ key: "persist", fn, staleTime: 60_000 }),
          makeLayer()
        )
        expect(result.data).toBe(1)
        expect(calls).toBe(1)
      }))
  })

  describe("withStore helper", () => {
    it.effect("provides a scoped store automatically", () =>
      SharedCache.withStore(Effect.gen(function*() {
        const result = yield* SharedCache.query({
          key: "with-store",
          fn: () => Effect.succeed("auto")
        })
        expect(result.data).toBe("auto")
      })))
  })

  describe("gcTime", () => {
    it.effect("gcTime=0 treats every read as expired (cold miss)", () =>
      run(Effect.gen(function*() {
        let calls = 0
        const fn = () => Effect.sync(() => ++calls)

        yield* SharedCache.query({ key: "gc", fn, gcTime: 0 })
        expect(calls).toBe(1)

        const result = yield* SharedCache.query({ key: "gc", fn, gcTime: 0 })
        expect(result.data).toBe(2)
        expect(calls).toBe(2)
      })))
  })

  describe("cancellation", () => {
    it.effect("interrupting a cold fetch cleans up and settles waiters", () =>
      run(Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const fn = () =>
          Effect.gen(function*() {
            yield* Deferred.await(gate)
            return "never"
          })

        const fiber = yield* Effect.forkChild(SharedCache.query({ key: "cancel", fn }))
        yield* Effect.yieldNow
        yield* Fiber.interrupt(fiber)

        let called = 0
        const result = yield* SharedCache.query({
          key: "cancel",
          fn: () =>
            Effect.sync(() => {
              called++
              return "recovered"
            })
        })
        expect(result.data).toBe("recovered")
        expect(called).toBe(1)
      })))
  })

  describe("durable action integration", () => {
    const FetchDeps = Action.make("Cache/FetchDeps", {
      payload: { target: Schema.String },
      success: Schema.Array(Schema.String),
      tier: "sealed",
      idempotencyKey: "fetch-deps",
      implementationVersion: "1.0.0"
    })

    const DepLookup = Flow.make("Cache/DepLookup", {
      payload: { target: Schema.String },
      success: Schema.Array(Schema.String),
      body: ({ target }) => FetchDeps.call({ target })
    })

    effect(
      "SharedCache inside a durable action implementation, cached across executions",
      () =>
        Effect.gen(function*() {
          let fetchCount = 0
          const implement = FetchDeps.toLayer(({ target }) =>
            SharedCache.query({
              key: `deps/${target}`,
              fn: () =>
                Effect.sync(() => {
                  fetchCount++
                  return [`${target}-consumer-a`, `${target}-consumer-b`]
                }),
              staleTime: 60_000
            }).pipe(Effect.map((r) => r.data)), { implementationVersion: "1.0.0" })

          const durable = makeMemoryState()
          const wired = layerWired(
            Layer.mergeAll(implement, Interpreter.layer(DepLookup)).pipe(Layer.provide(SharedCache.layer)),
            durable
          )

          // Both executions share the same runtime layer so the SharedCache is shared
          yield* Effect.gen(function*() {
            const first = yield* DepLookup.execute({ target: "guillotine" }, { executionId: "e1" })
            expect(first).toEqual(["guillotine-consumer-a", "guillotine-consumer-b"])
            expect(fetchCount).toBe(1)

            const second = yield* DepLookup.execute({ target: "guillotine" }, { executionId: "e2" })
            expect(second).toEqual(["guillotine-consumer-a", "guillotine-consumer-b"])
            // e2 is a new execution but SharedCache is still warm (staleTime=60s)
            expect(fetchCount).toBe(1)
          }).pipe(Effect.provide(wired))
        })
    )

    effect("replay of completed action does not re-execute the cached fn", () =>
      Effect.gen(function*() {
        let fetchCount = 0
        const implement = FetchDeps.toLayer(({ target }) =>
          SharedCache.query({
            key: `deps/${target}`,
            fn: () =>
              Effect.sync(() => {
                fetchCount++
                return [`${target}-dep`]
              }),
            staleTime: 60_000
          }).pipe(Effect.map((r) => r.data)), { implementationVersion: "1.0.0" })

        const durable = makeMemoryState()

        // Run 1: execute the flow — the action runs, caches, and journals
        yield* DepLookup.execute({ target: "zevm" }, { executionId: "replay-e1" }).pipe(
          Effect.provide(
            layerWired(
              Layer.mergeAll(implement, Interpreter.layer(DepLookup)).pipe(Layer.provide(SharedCache.layer)),
              durable
            )
          )
        )
        expect(fetchCount).toBe(1)

        // Run 2: build a NEW runtime over the same durable state — this is a
        // process restart. The action outcome is replayed from journal.
        const result2 = yield* DepLookup.execute({ target: "zevm" }, { executionId: "replay-e1" }).pipe(
          Effect.provide(
            layerWired(
              Layer.mergeAll(implement, Interpreter.layer(DepLookup)).pipe(Layer.provide(SharedCache.layer)),
              durable
            )
          )
        )
        expect(result2).toEqual(["zevm-dep"])
        // On replay the runtime serves the journalled outcome, the action
        // body does NOT re-execute, so fetchCount stays at 1.
        expect(fetchCount).toBe(1)
      }))
  })
})
