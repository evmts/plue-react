// Deep reviewed and polished by a human on 2026-08-10.

/**
 * Runtime helpers for flow completion, suspension, scopes, and rollback.
 *
 * @since 0.1.0
 */

import * as Arr from "effect/Array"
import * as Cause from "effect/Cause"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Filter from "effect/Filter"
import { dual, identity } from "effect/Function"
import * as Predicate from "effect/Predicate"
import * as Scope from "effect/Scope"
import { FlowInstance } from "../FlowRuntime/FlowInstance.ts"
import { ExecutionOwner } from "../internal/ExecutionMiddleware.ts"
import { CaptureDefects, SuspendOnFailure } from "./Annotations.ts"
import { Complete, isResult, type Result, Suspended } from "./Result.ts"

/**
 * Runs an effect as a flow execution and converts its outcome into a
 * `Result`, handling suspension, defect capture, interruption, and flow
 * scope finalization.
 *
 * @category results
 * @since 0.1.0
 */
export const intoResult = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<
  Result<A, E>,
  never,
  Exclude<R, Scope.Scope> | FlowInstance
> =>
  Effect.contextWith((context: Context.Context<FlowInstance>) => {
    const instance = Context.get(context, FlowInstance)
    const captureDefects = Context.get(instance.flow.annotations, CaptureDefects)
    const suspendOnFailure = Context.get(instance.flow.annotations, SuspendOnFailure)
    const owner = Context.getUnsafe(context, ExecutionOwner)
    return effect.pipe(
      Effect.provideService(ExecutionOwner, owner?.executionId === instance.executionId ? owner : instance),
      // Acquire the child and install cleanup atomically. A body can signal
      // readiness before forkChild returns; interruption there must still
      // collect its cleanup failure instead of leaving it to supervision.
      (body) =>
        Effect.acquireUseRelease(
          Effect.forkChild(Effect.interruptible(body), { startImmediately: true }),
          (fiber) => Effect.interruptible(Fiber.join(fiber)),
          (fiber, joined) => {
            if (Exit.isSuccess(joined) || !Cause.hasInterruptsOnly(joined.cause)) return Effect.void
            return Effect.gen(function*() {
              yield* Fiber.interrupt(fiber)
              const exit = yield* Fiber.await(fiber)
              if (Exit.isFailure(exit)) {
                const cleanup = exit.cause.reasons.filter((reason) => !Cause.isInterruptReason(reason))
                if (cleanup.length > 0) {
                  return yield* Effect.failCause(
                    Cause.fromReasons<never>(
                      cleanup.map((reason) => Cause.isFailReason(reason) ? Cause.makeDieReason(reason.error) : reason)
                    )
                  )
                }
              }
            })
          }
        ),
      Effect.interruptible,
      suspendOnFailure
        ? Effect.catchCause((cause: Cause.Cause<E>) => {
          // Expired deadlines are terminal even on a resumed, annotated run.
          if (
            cause.reasons.some((reason) =>
              Cause.isDieReason(reason) && Predicate.isTagged("@smthrs/flow/DeadlineExceeded")(reason.defect)
            )
          ) return Effect.failCause(cause)
          instance.suspended = true
          if (!Cause.hasInterruptsOnly(cause)) {
            instance.cause = Cause.die(Cause.squash(cause))
          }
          return Effect.interrupt
        })
        : identity,
      Effect.scoped,
      Effect.matchCauseEffect({
        // A body that handed off produced no answer of its own, so the slot
        // the handoff was recorded in wins over the value the handler returned
        // (`docs/concepts/trampoline-rounds.md`).
        onSuccess: (value) =>
          Effect.succeed(
            instance.handoff ?? new Complete({ exit: Exit.succeed(value) })
          ),
        onFailure: (cause): Effect.Effect<Result<A, E>> => {
          const [interrupts, reasons] = Arr.partition(
            cause.reasons,
            Filter.fromPredicate(Cause.isInterruptReason)
          )
          const hasInterruptsOnly = interrupts.length === cause.reasons.length
          // A captured failure is a successful Result. Returning it while the
          // caller is stopping discards that value at interrupt restoration.
          // Keep failed cleanup on the cause channel until it reaches the caller.
          if (interrupts.length > 0 && !hasInterruptsOnly) {
            return Effect.failCause(Cause.fromReasons<never>(cause.reasons.map((reason) =>
              Cause.isFailReason(reason) ? Cause.makeDieReason(reason.error) : reason
            )))
          }
          const filtered = reasons.length === 0 ? cause : Cause.fromReasons(reasons)
          return instance.suspended && hasInterruptsOnly
            ? Effect.succeed(new Suspended({ cause: instance.cause }))
            : (!instance.interrupted && hasInterruptsOnly) ||
                (!captureDefects && Cause.hasDies(cause))
            ? Effect.failCause(filtered as Cause.Cause<never>)
            : Effect.succeed(new Complete({ exit: Exit.failCause(filtered) }))
        }
      }),
      (eff) =>
        Effect.onExitPrimitive(eff, (exit) => {
          if (Exit.isFailure(exit)) {
            return Scope.close(instance.scope, exit)
          } else if (exit.value._tag === "Complete") {
            return Scope.close(instance.scope, exit.value.exit)
          } else if (exit.value._tag === "Handoff") {
            // A handoff ends this round for good — the next round is a separate
            // execution with its own instance and its own scope — so the round's
            // scope closes here exactly as a completion closes it. A suspension
            // is the only settlement that keeps the scope open.
            return Scope.close(instance.scope, Exit.void)
          }
          return Effect.void
        }, true),
      Effect.uninterruptible
    )
  })

/**
 * The action regions open on the current fiber's dynamic call stack.
 *
 * `actionState.count` says how many regions are open on an instance; it does
 * not say which of them the current region is nested inside. That difference is
 * the whole of {@link wrapActionResult}'s liveness: a region that suspends
 * waits for the *other* open regions to settle, and an enclosing region can
 * never settle before the region inside it returns. Carrying the enclosing
 * regions in the context lets a suspension identify its ancestors. Tracking
 * which ancestors have suspending children also lets sibling waiters exclude
 * those blocked regions, avoiding cycles between concurrent nested branches.
 *
 * It is a context reference rather than a fiber-local counter because the chain
 * crosses fibers: {@link intoResult} forks the body, and an engine gives every
 * action dispatch a fiber of its own. Context propagates to forked children;
 * a per-fiber counter would restart at each fork and read every ancestor as a
 * sibling again.
 */
interface ActionRegion {
  readonly instance: FlowInstance["Service"]
  suspendingChildren: number
}

// All copies sharing the counter and latch must see the same regions.
const openActions = Symbol.for("@smthrs/flow/Flow/OpenActions")
type ActionState = FlowInstance["Service"]["actionState"] & { [openActions]?: Set<ActionRegion> }

const EnclosingActions = Context.Reference<ReadonlyArray<ActionRegion>>(
  "@smthrs/flow/Flow/EnclosingActions",
  { defaultValue: () => [] }
)

/**
 * Wraps an action-like effect so flow suspension waits for currently
 * running actions to finish or suspend.
 *
 * The wait is for *siblings*. An action that suspends holds work its siblings
 * have not journaled yet, so the flow must not park out from under them; an
 * enclosing region holds no such work, because everything it is doing is this
 * region. Waiting for one is a deadlock, and it was a real one: a harness cell
 * call is an action, the `wait` flow it dispatches awaits a `DurableClock`
 * under the run's own instance, and the round that should have parked instead
 * blocked forever inside an uninterruptible finalizer — not cancellable, not
 * resumable, and invisible in the journal past the `clock-scheduled` record.
 *
 * @category results
 * @since 0.1.0
 */
export const wrapActionResult = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  isSuspend: (value: A) => boolean
): Effect.Effect<A, E, R | FlowInstance> =>
  Effect.contextWith((context: Context.Context<FlowInstance>) => {
    const instance = Context.get(context, FlowInstance)
    const enclosing = Context.getUnsafe(context, EnclosingActions)
    const region: ActionRegion = { instance, suspendingChildren: 0 }
    const state: ActionState = instance.actionState
    const regions = state[openActions] ??= new Set<ActionRegion>()
    regions.add(region)
    if (state.count === 0) state.latch.closeUnsafe()
    state.count++
    return Effect.onExit(
      Effect.provideService(effect, EnclosingActions, [...enclosing, region]),
      (exit) => {
        state.count--
        regions.delete(region)
        const isSuspended = Exit.isSuccess(exit) && isSuspend(exit.value)
        if (
          Exit.isSuccess(exit) &&
          isResult(exit.value) &&
          exit.value._tag === "Suspended" &&
          exit.value.cause
        ) {
          instance.cause = instance.cause
            ? Cause.combine(instance.cause, exit.value.cause)
            : exit.value.cause
        }
        if (state.count === 0) return state.latch.open
        if (!isSuspended) return Effect.asVoid(state.latch.release)
        // These ancestors cannot return until this suspended child returns.
        // Every waiter must exclude them, including waiters in sibling trees.
        const ancestors = enclosing.filter((parent) => parent.instance.actionState === state)
        for (const parent of ancestors) parent.suspendingChildren++
        return Effect.andThen(
          state.latch.release,
          waitForSiblings(instance, regions, ancestors)
        ).pipe(Effect.ensuring(Effect.suspend(() => {
          for (const parent of ancestors) parent.suspendingChildren--
          return state.latch.release
        })))
      }
    )
  })

// Untraced because this latch loop is a flow scheduler hot path.
const waitForSiblings = Effect.fnUntraced(function*(
  instance: FlowInstance["Service"],
  regions: Set<ActionRegion>,
  ancestors: ReadonlyArray<ActionRegion>
) {
  const state = instance.actionState
  const hasRunningSibling = () =>
    [...regions].some((region) => region.suspendingChildren === 0 && !ancestors.includes(region))
  while (true) {
    if (hasRunningSibling()) {
      yield* state.latch.await
      yield* Effect.yieldNow
      continue
    }
    yield* Effect.yieldNow
    if (!hasRunningSibling()) return
  }
})

/**
 * Accesses the current round's flow scope. Suspension keeps it open;
 * completion or handoff closes it.
 *
 * @category resource management
 * @since 0.1.0
 */
export const scope: Effect.Effect<
  Scope.Scope,
  never,
  FlowInstance
> = Effect.map(
  FlowInstance,
  (instance) => instance.scope as Scope.Scope
)

/**
 * Provides the current round's flow scope to the given effect. Suspension keeps
 * the scope open; completion or handoff closes it.
 *
 * @category resource management
 * @since 0.1.0
 */
export const provideScope = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E, Exclude<R, Scope.Scope> | FlowInstance> =>
  Effect.flatMap(scope, (scope) => Scope.provide(effect, scope))

/**
 * Adds an exit finalizer to the current flow scope, preserving the
 * services available when the finalizer is registered.
 *
 * @category resource management
 * @since 0.1.0
 */
export const addFinalizer: <R>(
  f: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void, never, R>
) => Effect.Effect<
  void,
  never,
  FlowInstance | R
> =
  // Untraced because suspension recursively re-enters flow execution.
  Effect.fnUntraced(function*<R>(
    f: (exit: Exit.Exit<unknown, unknown>) => Effect.Effect<void, never, R>
  ) {
    const instance = yield* FlowInstance
    const services = yield* Effect.context<R>()
    yield* Scope.addFinalizerExit(instance.scope, (exit) => Effect.provideContext(f(exit), services))
  })

/**
 * Runs an effect and registers how to undo its successful result if the
 * current round later exits unsuccessfully.
 *
 * **When to use**
 *
 * Use when a top-level flow operation changes something that must be undone if
 * a later operation causes the same round to fail or be interrupted.
 *
 * **Details**
 *
 * The effect runs first. If it fails, no rollback is registered. If it
 * succeeds, its value is captured in a round-scope finalizer. The finalizer does
 * nothing when the round succeeds; when the round exits unsuccessfully
 * it calls `rollback(value, cause)`. Suspension keeps that scope open.
 *
 * A handoff completes the round successfully and discards its `withRollback` registrations.
 * A later round's failure cannot invoke those rollbacks. The engine does not
 * provide lineage-scoped compensation.
 *
 * **Gotchas**
 *
 * This applies only to effects run directly inside the flow execution. It does
 * not attach rollback behavior to nested actions. The rollback's typed error
 * channel is `never`; handle expected rollback failures inside the callback.
 *
 * @category resource management
 * @since 0.1.0
 */
export const withRollback: {
  <A, R2>(
    rollback: (value: A, cause: Cause.Cause<unknown>) => Effect.Effect<void, never, R2>
  ): <E, R>(
    effect: Effect.Effect<A, E, R>
  ) => Effect.Effect<A, E, R | R2 | FlowInstance | Scope.Scope>
  <A, E, R, R2>(
    effect: Effect.Effect<A, E, R>,
    rollback: (value: A, cause: Cause.Cause<unknown>) => Effect.Effect<void, never, R2>
  ): Effect.Effect<A, E, R | R2 | FlowInstance | Scope.Scope>
} = dual(2, <A, E, R, R2>(
  effect: Effect.Effect<A, E, R>,
  rollback: (value: A, cause: Cause.Cause<unknown>) => Effect.Effect<void, never, R2>
): Effect.Effect<A, E, R | R2 | FlowInstance | Scope.Scope> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.tap(
      restore(effect),
      (value) => addFinalizer((exit) => Exit.isSuccess(exit) ? Effect.void : rollback(value, exit.cause))
    )
  ))

/**
 * Marks a flow instance as suspended and interrupts the current fiber to
 * stop execution until it is resumed.
 *
 * @category results
 * @since 0.1.0
 */
export const suspend = (instance: FlowInstance["Service"]): Effect.Effect<never> =>
  Effect.interruptible(Effect.callback<never>(() => {
    instance.suspended = true
    const fiber = Fiber.getCurrent()!
    fiber.interruptUnsafe(fiber.id)
  }))
