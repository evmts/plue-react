/** Synthetic programs with known answers. Each broken program has a repaired twin. */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Ref from "effect/Ref"
import * as Semaphore from "effect/Semaphore"
import { note, step } from "./World.ts"

/** Sequential operations around the interesting ones, as in a real handler. Each is a point of its own. */
const work = (steps: number): Effect.Effect<void> =>
  Effect.gen(function*() {
    for (let step = 0; step < steps; step++) yield* Effect.sync(() => {})
  })

/** Two buyers and one seat: the check and the booking are separate operations. One preemption oversells it. */
export const seat = (atomic: boolean, padding: number) => (seats: number) =>
  Effect.gen(function*() {
    const free = yield* Ref.make(seats)
    const sold = yield* Ref.make(0)
    const buy = Effect.gen(function*() {
      yield* work(padding)
      if (atomic) {
        const got = yield* Ref.modify(free, (n) => n > 0 ? [true, n - 1] : [false, n])
        if (got) yield* Ref.update(sold, (n) => n + 1)
      } else {
        const n = yield* Ref.get(free)
        yield* note(`sees ${n} free`)
        if (n > 0) {
          yield* Ref.set(free, n - 1)
          yield* Ref.update(sold, (count) => count + 1)
          yield* note("books")
        }
      }
      yield* work(padding)
    })
    yield* Effect.all([buy, buy], { concurrency: "unbounded" })
    return (yield* Ref.get(sold)) + (yield* Ref.get(free)) === seats
  })

/**
 * A versioned record. The writer changes two fields and only then moves the version, so a reader that starts and ends
 * between the two writes sees a torn record under an unchanged version. One preemption is enough.
 */
export const snapshot = (repaired: boolean, padding: number) => (value: number) =>
  Effect.gen(function*() {
    let version = 0
    let left = 0
    let right = 0
    let torn = false
    const writer = Effect.gen(function*() {
      yield* work(padding)
      // An odd version marks a write in progress.
      if (repaired) yield* step(() => ++version, (now) => `marks version ${now}`)
      yield* step(() => left = value, (now) => `writes left ${now}`)
      yield* step(() => right = value, (now) => `writes right ${now}`)
      yield* step(() => ++version, (now) => `publishes version ${now}`)
      yield* work(padding)
    })
    const reader = Effect.gen(function*() {
      yield* work(padding)
      const before = yield* step(() => version, (now) => `reads version ${now}`)
      const a = yield* step(() => left, (now) => `reads left ${now}`)
      const b = yield* step(() => right, (now) => `reads right ${now}`)
      const after = yield* step(() => version, (now) => `reads version ${now}`)
      if (before === after && (!repaired || before % 2 === 0) && a !== b) torn = true
      yield* work(padding)
    })
    yield* Effect.all([writer, reader], { concurrency: "unbounded" })
    return !torn
  })

/**
 * Two workers that signal each other through one flag. The invariant breaks only when the first stops after raising the
 * flag, the second stops after answering it, and the first stops again before clearing it: three exact preemptions.
 */
export const handover = (repaired: boolean, padding: number) => (_: number) =>
  Effect.gen(function*() {
    const gate = yield* Semaphore.make(1)
    let stage = 0
    let broken = false
    const first = Effect.gen(function*() {
      yield* work(padding)
      yield* step(() => stage = 1, () => "sets stage 1")
      yield* step(() => stage = stage === 2 ? 3 : stage, (now) => `leaves stage ${now}`)
      yield* step(() => stage = 0, () => "clears the stage")
      yield* work(padding)
    })
    const second = Effect.gen(function*() {
      yield* work(padding)
      yield* step(() => stage = stage === 1 ? 2 : stage, (now) => `leaves stage ${now}`)
      const seen = yield* step(() => stage, (now) => `sees stage ${now}`)
      if (seen === 3) broken = true
      yield* work(padding)
    })
    const guard = <A>(self: Effect.Effect<A>) => repaired ? gate.withPermits(1)(self) : self
    yield* Effect.all([guard(first), guard(second)], { concurrency: "unbounded" })
    return !broken
  })

/**
 * One worker checks a connection early in its job and then uses it. The other replaces it late in a long job, and there
 * is one operation in between with no connection. Both must stop inside a one-operation window, at very different
 * depths of their jobs.
 */
export const swap = (repaired: boolean, padding: number) => (_: number) =>
  Effect.gen(function*() {
    let connection: string | undefined = "old"
    let missing = false
    const user = Effect.gen(function*() {
      const open = yield* step(() => connection !== undefined, (yes) => yes ? "is connected" : "is not connected")
      if (!open) return
      const used = yield* step(() => connection, (now) => `uses ${now}`)
      if (used === undefined) missing = true
    })
    const replacer = Effect.gen(function*() {
      yield* work(padding)
      if (!repaired) yield* step(() => connection = undefined, () => "closes old")
      yield* step(() => connection = "new", () => "opens new")
    })
    yield* Effect.all([user, replacer], { concurrency: "unbounded" })
    return !missing
  })

/** A permit taken outside the region that gives it back. An interruption in between loses it for good. */
export const permit = (repaired: boolean, padding: number) => (_: number) =>
  Effect.gen(function*() {
    const gate = yield* Semaphore.make(1)
    const entered = yield* Deferred.make<void>()
    const job = Effect.gen(function*() {
      yield* Deferred.succeed(entered, undefined)
      yield* work(padding)
    })
    const held = repaired
      ? gate.withPermits(1)(job)
      : Effect.gen(function*() {
        yield* gate.take(1)
        yield* note("takes the permit")
        yield* Effect.ensuring(job, Effect.andThen(gate.release(1), note("returns the permit")))
      })
    const fiber = yield* Effect.forkChild(held)
    yield* Effect.yieldNow
    yield* note("interrupts the job")
    yield* Fiber.interrupt(fiber)
    // Deadlocks when the permit was lost.
    yield* gate.withPermits(1)(note("gets the permit"))
    return true
  })

/** Two locks taken in opposite orders. */
export const locks = (repaired: boolean, padding: number) => (_: number) =>
  Effect.gen(function*() {
    const a = yield* Semaphore.make(1)
    const b = yield* Semaphore.make(1)
    const both = (outer: Semaphore.Semaphore, inner: Semaphore.Semaphore) =>
      outer.withPermits(1)(Effect.andThen(work(padding), inner.withPermits(1)(work(padding))))
    yield* Effect.all([both(a, b), repaired ? both(a, b) : both(b, a)], { concurrency: "unbounded" })
    return true
  })
