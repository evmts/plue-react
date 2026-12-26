// Deep reviewed and polished by a human on 2026-08-10.

/**
 * Races actions through durable deferred execution.
 *
 * @since 0.1.0
 */

import type { NonEmptyReadonlyArray } from "effect/Array"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as DurableDeferred from "../DurableDeferred.ts"
import { wrapActionResult } from "../Flow/Runtime.ts"
import { FlowInstance } from "../FlowRuntime/FlowInstance.ts"
import { FlowRuntime } from "../FlowRuntime/FlowRuntime.ts"
import { replayExit } from "../internal/DeferredReplay.ts"
import type { Action, Any, AnyWithProps } from "./Action.ts"

type RaceResult<Actions extends NonEmptyReadonlyArray<Any>> = Effect.Effect<
  Actions[number] extends Action<infer _A, infer _E, infer _R> ? _A["Type"] : never,
  Actions[number] extends Action<infer _A, infer _E, infer _R> ? _E["Type"] : never,
  | Effect.Services<Actions[number]>
  | (Actions[number] extends Action<infer Success, infer Error, infer _R>
    ? Success["DecodingServices"] | Success["EncodingServices"] | Error["DecodingServices"] | Error["EncodingServices"]
    : never)
  | FlowRuntime
  | FlowInstance
>

interface Winner {
  readonly branch: number
  readonly value: unknown
}

type Contender = AnyWithProps & Effect.Effect<unknown, unknown, unknown>

const race = (name: string, actions: ReadonlyArray<Contender>) =>
  Effect.gen(function*() {
    // Old journals have no discriminator. Read them with the original
    // codec, without ever letting a permissive legacy branch swallow v2.
    const legacy = DurableDeferred.make(`raceAll/Action/${name}`, {
      success: Schema.Union(actions.map((action) => action.successSchema)),
      error: Schema.Union(actions.map((action) => action.errorSchema))
    })
    const engine = yield* FlowRuntime
    const previous = yield* wrapActionResult(engine.deferredResult(legacy), () => false)
    if (Option.isSome(previous)) return yield* replayExit(yield* FlowInstance, previous.value)

    const variants = (field: "successSchema" | "errorSchema") =>
      Schema.Union(actions.map((action, branch) => Schema.Struct({
        branch: Schema.Literal(branch),
        value: action[field] as Schema.Codec<unknown, unknown, unknown, unknown>
      })))
    const contenders = actions.map((action, branch) => {
      const tag = (value: unknown): Winner => ({ branch, value })
      return action.pipe(Effect.map(tag), Effect.mapError(tag))
    })
    return yield* DurableDeferred.raceAll({
      name: `v2/Action/${name}`,
      success: variants("successSchema"),
      error: variants("errorSchema"),
      effects: contenders as unknown as NonEmptyReadonlyArray<Effect.Effect<Winner, Winner, unknown>>
    }).pipe(Effect.map((winner) => winner.value), Effect.mapError((failure) => failure.value))
  })

/**
 * Runs a non-empty collection of actions as a durable race and returns the
 * first success. Each recorded value identifies its branch and codec.
 * A failure is ignored while another action is still running. The race fails only when
 * every action fails. To settle on whichever action exits first, success or
 * failure, race `Effect.exit` of each action and unwrap the winning exit.
 *
 * @category racing
 * @since 0.1.0
 */
export const raceAll = <const Actions extends NonEmptyReadonlyArray<Any>>(
  name: string,
  actions: Actions
): RaceResult<Actions> =>
  race(name, actions as unknown as ReadonlyArray<Contender>) as RaceResult<Actions>
