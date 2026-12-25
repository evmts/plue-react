/**
 * One external write that is safe to recover after a crash, built on the
 * primitives `@smthrs/flow` already has: `effectKey` for the write's identity
 * and `CurrentRedispatch` for the engine's durable evidence that an earlier
 * process started this attempt and never settled it. It keeps no ledger,
 * lease or retry loop of its own.
 *
 * What it adds to `Action.once`:
 *
 * - An absent object is proof only after `settlesWithinMs`, the provider's
 *   bound on how long an accepted request may take to land. The engine re-runs
 *   the attempt only after the first process is dead, so every request that
 *   process sent predates the wait.
 * - A write with no usable evidence is never repeated. It fails with
 *   `OutcomeUnknown`, which the engine records once for every client.
 */
import { Action } from "@smthrs/flow"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

/** What a provider can say about a write whose answer was lost. */
export type Evidence<A, E, R> =
  /** The provider makes one object per key, atomically, so a repeat is safe. */
  | { readonly _tag: "EnforcesKey" }
  /**
   * The object can be found by its key. `find` answers none only after a
   * complete, current search, and fails when it cannot tell. Without
   * `settlesWithinMs` a missing object never proves that none will appear.
   */
  | {
    readonly _tag: "Lookup"
    readonly find: (key: string) => Effect.Effect<Option.Option<A>, E, R>
    readonly settlesWithinMs?: number | undefined
  }
  /** The provider neither enforces keys nor answers lookups. */
  | { readonly _tag: "None" }

/** The write may or may not have taken effect. A person has to decide. */
export class OutcomeUnknown extends Schema.TaggedError<OutcomeUnknown>()("pilot/OutcomeUnknown", {
  name: Schema.String,
  key: Schema.String,
  reason: Schema.Literals(["no-evidence", "no-settle-bound"])
}) {}

export interface Write<A, E, R> {
  readonly perform: (key: string) => Effect.Effect<A, E, R>
  readonly evidence: Evidence<A, E, R>
}

export const settledOnce = <A, E, R>(
  name: string,
  write: Write<A, E, R>
): Effect.Effect<A, E | OutcomeUnknown, R> =>
  Effect.gen(function*() {
    const key = yield* Action.effectKey(name)
    // A retry under a new attempt number does not read as a redispatch, but the
    // attempt before it may have written too.
    const interrupted = (yield* Action.CurrentRedispatch) || (yield* Action.CurrentAttempt) > 1
    const { evidence } = write
    const unknown = (reason: OutcomeUnknown["reason"]) => Effect.fail(new OutcomeUnknown({ name, key, reason }))

    if (evidence._tag === "EnforcesKey") return yield* write.perform(key)

    if (evidence._tag === "None") {
      if (interrupted) return yield* unknown("no-evidence")
      const made = yield* Effect.result(write.perform(key))
      return Result.isSuccess(made) ? made.success : yield* unknown("no-evidence")
    }

    /** Finds the object, or proves that no request already sent can still make it. */
    const settle = Effect.gen(function*() {
      const now = yield* evidence.find(key)
      if (Option.isSome(now)) return now
      if (evidence.settlesWithinMs === undefined) return yield* unknown("no-settle-bound")
      yield* Effect.sleep(evidence.settlesWithinMs)
      return yield* evidence.find(key)
    })

    const earlier = yield* interrupted ? settle : evidence.find(key)
    if (Option.isSome(earlier)) return earlier.value
    const made = yield* Effect.result(write.perform(key))
    if (Result.isSuccess(made)) return made.success
    const landed = yield* settle
    return Option.isSome(landed) ? landed.value : yield* Effect.fail(made.failure)
  })
