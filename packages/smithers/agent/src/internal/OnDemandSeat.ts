/**
 * Fallback seats a host resolves only when a run reaches them.
 *
 * `AgentAction`, `AgentSession` and a markdown child each declare an ordered
 * seat list. Resolving the whole list up front made one fallback with no
 * credential fail a run whose primary works, so each of them resolves its
 * primary and builds the rest here.
 *
 * @since 1.0.0
 */

import { Action, FlowRuntime } from "@smthrs/flow"
import type * as AgentEvent from "@smthrs/harness/AgentEvent"
import { HarnessError } from "@smthrs/harness/HarnessError"
import * as Model from "@smthrs/model/Model"
import { ModelError } from "@smthrs/model/ModelError"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as EffectDigest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import { constant } from "effect/Function"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as Stream from "effect/Stream"
import type * as FlowEngineLike from "../FlowEngineLike.ts"
import * as QuotaPolicy from "../QuotaPolicy.ts"
import * as Seat from "../Seat.ts"
import { contextWindowTokensFor, type Service as SeatResolverService } from "../SeatResolver.ts"
import { agentOutcome } from "./AgentOutcome.ts"

/**
 * The run services a fallback seat records its availability with.
 *
 * @category models
 * @since 1.0.0
 */
export type Services =
  | FlowRuntime.FlowRuntime
  | FlowRuntime.FlowInstance
  | EffectDigest.Digest
  | SecureRandom.SecureRandom

/** The recorded step that says whether a fallback seat could serve one model call; suffixed by the declared id. */
const fallbackSeatActivityName = "agent/fallback-seat"

/**
 * The route of a fallback seat nothing has resolved yet. The agent refreshes a
 * seat before it prepares a request on it, so no call reaches this; one that
 * did would fail here, typed, before it reached the seat's model.
 */
const unresolvedRoute: FlowEngineLike.RouteResolver = {
  prepare: constant(Effect.fail(new ModelError({ code: "no_route", message: "The fallback seat is not resolved" })))
}

/**
 * A fallback seat the host resolves only when the run reaches it.
 *
 * `Seat.refresh` is the hook the agent calls before a seat's model call and
 * never for a seat it does not use. The first refresh resolves `id` and turns
 * this record into the resolved seat, so later frames and asks reuse it and
 * can name its route. A seat the host refreshes itself keeps its own refresh.
 * Until then `modelId` and the window are only what the id suggests, and the
 * agent decides nothing on them: it reads cooldowns, spent credit and the
 * request's model off the seat a refresh returned. `id` stays the declared
 * one, because it is material of the key each refresh is given.
 *
 * Whether the seat could serve a call is recorded under that key, because the
 * host's answer can change between a run and its resume. A resumed run skips a
 * seat it recorded as unavailable, even one that resolves now, and so finds
 * the later seat's recorded answer. A seat it recorded as available may hold
 * the recorded answer, and only its route can derive that answer's key. When
 * it no longer resolves, the refresh dies with the `SeatUnresolved`: a typed
 * failure would send the agent's seat loop to the next seat, which would buy a
 * second answer and run its cell over the first one's effects. {@link failingLost}
 * turns that defect back into the run's typed failure.
 *
 * The attempt is in the key so a call re-issued after a quota park asks the
 * host again. It is the calling step's, so only {@link Services} is taken from
 * `services`, whatever attempt the capture holds. `unavailable` holds why each
 * seat could not serve its last call.
 *
 * @category constructors
 * @since 1.0.0
 */
export const make = (
  seats: SeatResolverService,
  id: string,
  declaredRole: string | undefined,
  unavailable: Map<string, string>,
  services: Context.Context<Services>
): Seat.Seat => {
  type Refresh = NonNullable<Seat.Seat["refresh"]>
  const recording = Context.pick(
    FlowRuntime.FlowRuntime,
    FlowRuntime.FlowInstance,
    EffectDigest.Digest,
    SecureRandom.SecureRandom
  )(services)
  const recorded = (live: Refresh): Refresh => (callKey) =>
    Effect.gen(function*() {
      let selected: Seat.Seat | undefined
      const refusal = yield* Action.make({
        name: `${fallbackSeatActivityName}/${id}`,
        success: Schema.NullOr(Schema.String),
        tier: "sealed",
        // The agent always names the call it refreshes a seat for.
        idempotencyKey: `${callKey!}/${yield* Action.CurrentAttempt}`,
        execute: Effect.match(live(callKey), {
          onFailure: (failure) => failure.message,
          onSuccess: (seat) => {
            selected = seat
            return null
          }
        })
      })
      if (refusal !== null) {
        unavailable.set(id, refusal)
        return yield* new Seat.SeatUnresolved({ seat: id, message: refusal })
      }
      unavailable.delete(id)
      return selected ?? (yield* Effect.orDie(live(callKey)))
    }).pipe(Effect.provideContext(recording))
  const resolve: Refresh = (callKey) =>
    Effect.flatMap(seats.resolve(id, declaredRole), (resolved) => {
      const refresh = resolved.refresh
      Object.assign(seat, resolved, { id, refresh: refresh === undefined ? undefined : recorded(refresh) })
      return refresh === undefined ? Effect.succeed(resolved) : refresh(callKey)
    })
  const modelId = Seat.modelIdOf(id)
  const seat: Seat.Seat = {
    id,
    modelId,
    model: Model.makeNoop(),
    route: unresolvedRoute,
    contextWindowTokens: contextWindowTokensFor(modelId),
    refresh: recorded(resolve)
  }
  return seat
}

/**
 * Fails a run typed when it lost a fallback it had recorded: see {@link make}.
 *
 * @category combinators
 * @since 1.0.0
 */
export const failingLost = <A, E, R>(run: Effect.Effect<A, E, R>): Effect.Effect<A, E | Seat.SeatUnresolved, R> =>
  Effect.catchCauseIf(
    run,
    (cause) => Cause.hasDies(cause) && Cause.squash(cause) instanceof Seat.SeatUnresolved,
    (cause) => Effect.fail(Cause.squash(cause) as Seat.SeatUnresolved)
  )

/**
 * Adds the fallbacks that could not be resolved to the provider failure that
 * needed them. The provider's error stays the cause, so quota and fault
 * classification read the same refusal they would with no fallback declared.
 * `code`, `message` and `cause` are every field a `HarnessError` declares.
 *
 * @category conversions
 * @since 1.0.0
 */
export const naming = <E>(failure: E, unavailable: ReadonlyMap<string, string>): E | HarnessError => {
  if (
    unavailable.size === 0 || !(failure instanceof HarnessError) || Option.isNone(QuotaPolicy.modelErrorOf(failure))
  ) return failure
  const seats = [...unavailable].map(([id, message]) => `${id}: ${message}`).join("; ")
  return new HarnessError({
    code: failure.code,
    message: `${failure.message} (unavailable fallback seats: ${seats})`,
    cause: failure.cause
  })
}

/**
 * Drains one agent run whose fallbacks {@link make} built over `unavailable`.
 *
 * Only the call that failed the run is reported with the fallbacks it could
 * not use: a call that was answered forgets the ones it skipped on the way.
 *
 * @category destructors
 * @since 1.0.0
 */
export const outcome = <E, R, E2, R2>(
  stream: Stream.Stream<AgentEvent.AgentEvent, E, R>,
  record: (event: AgentEvent.AgentEvent) => Effect.Effect<void, E2, R2>,
  unavailable: Map<string, string>
) =>
  agentOutcome(stream, (event) => {
    if (event._tag === "model-settled") unavailable.clear()
    return record(event)
  }).pipe(
    failingLost,
    Effect.mapError((failure) => naming(failure, unavailable))
  )
