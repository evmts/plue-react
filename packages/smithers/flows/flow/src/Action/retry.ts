// Deep reviewed and polished by a human on 2026-08-10.

/**
 * Retries effects while preserving durable action identity.
 *
 * @since 0.1.0
 */

import * as Effect from "effect/Effect"
import { dual } from "effect/Function"
import type * as Types from "effect/Types"
import { CurrentAttempt, CurrentOrdinal, type OrdinalSlot } from "./Context.ts"

// The first dispatch of a scope reserves the nested block's position in
// that scope. Siblings using unrelated actions may arrive in any order.
interface RetryBlock {
  readonly ordinals: Array<number>
  readonly children: Array<RetryBlock>
}

const reserveChild = Symbol.for("@smthrs/flow/Action/retry/reserveChild")
interface RetrySlot extends OrdinalSlot {
  readonly [reserveChild]: (scope: string) => RetryBlock
}

const makeBlock = (): RetryBlock => ({ ordinals: [], children: [] })

// Both engines read the pinned sequence before allocating an ordinal.
// Reserve it synchronously at that read, under the dispatch overlap guard.
class Pins extends Map<string, Array<number>> {
  private readonly reserve: (scope: string) => RetryBlock
  constructor(reserve: (scope: string) => RetryBlock) {
    super()
    this.reserve = reserve
  }

  override get(scope: string): Array<number> {
    const existing = super.get(scope)
    if (existing !== undefined) return existing
    const values = this.reserve(scope).ordinals
    this.set(scope, values)
    return values
  }
}

/**
 * Retries an effect with `Effect.retry` while updating `CurrentAttempt` for
 * each attempt.
 *
 * @category error handling
 * @since 0.1.0
 */
export const retry: {
  <E, O extends Types.NoExcessProperties<Omit<Effect.Retry.Options<E>, "schedule">, O>>(
    options: O
  ): <A, R>(self: Effect.Effect<A, E, R>) => Effect.Retry.Return<R, E, A, O>
  <A, E, R, O extends Types.NoExcessProperties<Omit<Effect.Retry.Options<E>, "schedule">, O>>(
    self: Effect.Effect<A, E, R>,
    options: O
  ): Effect.Retry.Return<R, E, A, O>
} = dual(
  2,
  (effect: Effect.Effect<any, any, any>, options: object) =>
    Effect.gen(function*() {
      const enclosing = (yield* CurrentOrdinal) as Partial<RetrySlot> | undefined
      const blocks = new Map<string, RetryBlock>()
      const current = (scope: string) => {
        const block = blocks.get(scope)
        if (block !== undefined) return block
        const next = enclosing?.[reserveChild]?.(scope) ?? makeBlock()
        blocks.set(scope, next)
        return next
      }
      const values = new Pins(current)
      let attempt = 1
      return yield* Effect.suspend(() => {
        const children = new Map<string, number>()
        const slot: RetrySlot = {
          values,
          cursors: new Map(),
          [reserveChild]: (scope) => {
            const index = children.get(scope) ?? 0
            children.set(scope, index + 1)
            return current(scope).children[index] ??= makeBlock()
          }
        }
        return effect.pipe(
          Effect.provideService(CurrentAttempt, attempt++),
          Effect.provideService(CurrentOrdinal, slot)
        )
      }).pipe(Effect.retry(options))
    })
)
