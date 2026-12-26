import { expect } from "@effect/vitest"
import { Action, Flow, FlowRuntime, RetryPolicy } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Clock, Deferred, Effect, Exit, Fiber, Option, Schema } from "effect"
import { TestClock } from "effect/testing"
import { FlowEngine } from "../src/index.ts"
import { effect, pollUntil } from "./Harness.ts"

const makeFlow = (tag: string) =>
  Flow.make(`memory-history/${tag}`, { payload: {}, success: Schema.Number, body: () => Node.succeed(0) })
const first = makeFlow("first")
const second = makeFlow("second")
const environment = { layers: ["test"], capabilities: {} }

const wait = (id: string, tag: "Suspended" | "Complete") =>
  Effect.gen(function*() {
    const result = yield* pollUntil(first.poll(id), (result) => result._tag === tag, { turns: 200 })
    expect(Option.isSome(result) && result.value._tag).toBe(tag)
    return Option.isSome(result) && result.value._tag === "Complete" ? result.value.exit : undefined
  })

for (const scope of ["run", "flow", "shared"] as const) {
  effect(
    `sealed cache admission honors ${scope} scope across runs and flows`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const engine = yield* FlowRuntime.FlowRuntime
        let calls = 0
        const action = Action.withCache(
          Action.make({
            name: "memory-history/cache",
            success: Schema.Number,
            idempotencyKey: "input",
            execute: Effect.sync(() => ++calls)
          }),
          { scope }
        )
        for (const flow of [first, second]) yield* engine.register(flow, () => Effect.andThen(action, action))
        expect(yield* first.execute({}, { executionId: "one" })).toBe(1)
        expect(yield* first.execute({}, { executionId: "two" })).toBe(scope === "run" ? 2 : 1)
        expect(yield* second.execute({}, { executionId: "three" })).toBe(
          scope === "run" ? 3 : scope === "flow" ? 2 : 1
        )
      })).pipe(
        Effect.provide(FlowEngine.layerMemory),
        Effect.provideService(Action.CurrentCacheEnvironment, environment)
      )
  )
}

for (const failure of [false, true]) {
  effect(
    `a waiting run shares only a successful cache entry (first attempt fails: ${failure})`,
    () =>
      Effect.scoped(Effect.gen(function*() {
        const engine = yield* FlowRuntime.FlowRuntime
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let calls = 0
        const action = Action.make({
          name: "memory-history/pending",
          idempotencyKey: "input",
          success: Schema.Number,
          error: Schema.String,
          execute: Effect.gen(function*() {
            const value = ++calls
            if (value === 1) {
              yield* Deferred.succeed(entered, undefined)
              yield* Deferred.await(release)
              if (failure) return yield* Effect.fail("declined")
            }
            return value
          })
        })
        const read = action.pipe(Effect.catch((error) => Effect.succeed(error === "declined" ? -1 : 0)))
        for (const flow of [first, second]) yield* engine.register(flow, () => Effect.andThen(read, read))
        const owner = yield* first.execute({}, { executionId: "owner" }).pipe(Effect.forkChild)
        yield* Deferred.await(entered)
        const waiter = yield* second.execute({}, { executionId: "waiter" }).pipe(Effect.forkChild)
        yield* TestClock.adjust(0)
        expect(waiter.pollUnsafe()).toBeUndefined()
        expect(calls).toBe(1)
        yield* Deferred.succeed(release, undefined)
        expect(yield* Fiber.join(owner)).toBe(failure ? -1 : 1)
        expect(yield* Fiber.join(waiter)).toBe(failure ? 2 : 1)
        expect(yield* first.execute({}, { executionId: "later" })).toBe(failure ? 2 : 1)
        expect(calls).toBe(failure ? 2 : 1)
      })).pipe(
        Effect.provide(FlowEngine.layerMemory),
        Effect.provideService(Action.CurrentCacheEnvironment, environment)
      )
  )
}

effect(
  "TTL includes the boundary and cannot replace a parked consumer's replay record",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const engine = yield* FlowRuntime.FlowRuntime
      let calls = 0
      let ready = false
      const action = Action.withCache(
        Action.make({
          name: "memory-history/ttl",
          idempotencyKey: "input",
          success: Schema.Number,
          execute: Effect.sync(() => ++calls)
        }),
        { ttlMs: 10 }
      )
      yield* engine.register(first, (_, id) =>
        Effect.gen(function*() {
          const value = yield* action
          if (id === "consumer" && !ready) return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
          return value
        }))
      expect(yield* first.execute({}, { executionId: "owner" })).toBe(1)
      yield* TestClock.adjust(10)
      yield* first.execute({}, { executionId: "consumer", discard: true })
      yield* wait("consumer", "Suspended")
      expect(calls).toBe(1)
      yield* TestClock.adjust(1)
      expect(yield* first.execute({}, { executionId: "expired" })).toBe(2)
      ready = true
      yield* first.resume("consumer")
      expect(yield* wait("consumer", "Complete")).toEqual(Exit.succeed(1))
      expect(calls).toBe(2)
    })).pipe(Effect.provide(FlowEngine.layerMemory), Effect.provideService(Action.CurrentCacheEnvironment, environment))
)

effect(
  "a compensable retry restores the original state across a suspended first attempt",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const engine = yield* FlowRuntime.FlowRuntime
      let state = 10
      const starts: Array<number> = []
      const restored: Array<unknown> = []
      const boundary = FlowEngine.SnapshotBoundary.of({
        snapshot: () => Effect.sync(() => state),
        restore: (handle) =>
          Effect.sync(() => {
            restored.push(handle)
            state = Number(handle)
          }),
        diff: () => Effect.succeedNone
      })
      const action = Action.make({
        name: "memory-history/compensable",
        tier: "compensable",
        success: Schema.Number,
        error: Schema.String,
        retryPolicy: RetryPolicy.make({ initialMs: 1, factor: 1, maxMs: 1, maxAttempts: 2 }),
        execute: Effect.gen(function*() {
          starts.push(state)
          state++
          if (starts.length === 1) return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
          if (starts.length === 2) return yield* Effect.fail("retry")
          return state
        })
      })
      yield* engine.register(first, () => Effect.orDie(action)).pipe(
        Effect.provideService(FlowEngine.SnapshotBoundary, boundary)
      )
      yield* first.execute({}, { executionId: "mutation", discard: true })
      yield* wait("mutation", "Suspended")
      expect(state).toBe(11)
      yield* first.resume("mutation")
      yield* TestClock.adjust(1)
      expect(yield* wait("mutation", "Complete")).toEqual(Exit.succeed(11))
      expect(starts).toEqual([10, 10, 10])
      expect(restored).toEqual([10, 10])
    })).pipe(Effect.provide(FlowEngine.layerMemory))
)

const bounded = RetryPolicy.make({ initialMs: 5, factor: 1, maxMs: 5, expirationMs: 5, maxAttempts: 4 })

effect(
  "replaying a recovered failure after a park cannot reopen the elapsed retry budget",
  () =>
    Effect.scoped(Effect.gen(function*() {
      const engine = yield* FlowRuntime.FlowRuntime
      let calls = 0
      const attempts: Array<number> = []
      const action = Action.make({
        name: "memory-history/elapsed",
        success: Schema.Number,
        error: Schema.String,
        retryPolicy: bounded,
        execute: Effect.suspend(() => ++calls > 2 ? Effect.succeed(calls) : Effect.fail(String(calls)))
      })
      yield* engine.register(first, () =>
        Effect.gen(function*() {
          const result = yield* action.pipe(Effect.catch((error) => Effect.succeed(-Number(error))))
          attempts.push(result)
          if (attempts.length === 1) return yield* Flow.suspend(yield* FlowRuntime.FlowInstance)
          return result
        }))
      yield* first.execute({}, { executionId: "elapsed", discard: true })
      yield* TestClock.adjust(5)
      yield* wait("elapsed", "Suspended")
      yield* first.resume("elapsed")
      yield* TestClock.adjust(5)
      expect(yield* wait("elapsed", "Complete")).toEqual(Exit.succeed(-2))
      expect(attempts).toEqual([-2, -2])
      expect(calls).toBe(2)
    })).pipe(Effect.provide(FlowEngine.layerMemory))
)

for (const late of [0, 1]) {
  effect(`backoff wakes ${late} ms past the retry deadline`, () =>
    Effect.scoped(Effect.gen(function*() {
      const engine = yield* FlowRuntime.FlowRuntime
      const real = yield* Clock.Clock
      let offset = 0
      const now = () => real.currentTimeMillisUnsafe() + offset
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: now,
        currentTimeMillis: Effect.sync(now),
        currentTimeNanosUnsafe: () => BigInt(now()) * 1_000_000n,
        currentTimeNanos: Effect.sync(() => BigInt(now()) * 1_000_000n),
        monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
        monotonicTimeNanos: real.monotonicTimeNanos,
        sleep: (duration) => real.sleep(duration).pipe(Effect.tap(() => Effect.sync(() => void (offset += late))))
      }
      let calls = 0
      const action = Action.make({
        name: "memory-history/backoff",
        success: Schema.Number,
        error: Schema.String,
        retryPolicy: bounded,
        execute: Effect.suspend(() => ++calls === 1 ? Effect.fail("original") : Effect.succeed(2))
      })
      yield* engine.register(first, () =>
        action.pipe(Effect.catch((error) => Effect.succeed(error === "original" ? -1 : 0))))
      const fiber = yield* first.execute({}, { executionId: "backoff" }).pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.forkChild
      )
      yield* TestClock.adjust(5)
      expect(yield* Fiber.join(fiber)).toBe(late ? -1 : 2)
      expect(calls).toBe(late ? 1 : 2)
    })).pipe(Effect.provide(FlowEngine.layerMemory)))
}
