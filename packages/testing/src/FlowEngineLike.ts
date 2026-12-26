/**
 * `EngineSubject` adapter over the real `/engine`.
 *
 * This is the authoritative subject for the core conformance operations:
 * identity, replay, race, and interruption run against the production engine,
 * not a test-only model. Governing design:
 * `packages/testing/docs/concepts/engine-subject.md`. Smithers capabilities absent from the production
 * contract are recorded as parity gaps rather than simulated. The adapter
 * registers each `FlowSpec` as a real `Flow` whose execute function
 * runs every step as an `Action`:
 *
 * - Sealed steps declare their spec key as the activity idempotency key, so
 *   the engine derives content identity from it and aliased sealed steps
 *   replay one recorded result.
 * - Unsealed steps declare no idempotency key, so the engine derives
 *   occurrence (ordinal) identity and duplicate declared keys run separately.
 * - Race steps run through `Action.raceAll`, the engine's durable race.
 *
 * Step outcomes are journaled by the adapter as they settle; replayed steps
 * never invoke their closures, so the journal is written exactly once per
 * behavior-bearing outcome.
 *
 * @since 0.0.0
 */

import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, FlowRuntime } from "@smthrs/flow"
import * as Node from "@smthrs/plan/Node"
import * as Cause from "effect/Cause"
import * as EffectDigest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { constant } from "effect/Function"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import {
  type EngineSubject as EngineSubjectService,
  EngineSubject as EngineSubjectTag,
  type ExecutionResult,
  type FlowSpec,
  type JournalEntryLike,
  type StepSpec
} from "./EngineSubject.ts"
import { conflict, type ExecutionIdentity, executionIdentity } from "./internal/Execution.ts"
import type { EngineSubjectError } from "./TestingError.ts"
import { EngineUnavailableError } from "./TestingError.ts"

/**
 * The payload wrapper the adapter registers for every `FlowSpec`.
 *
 * `value` is an optional key rather than a required one because the engine
 * stores a payload through the flow's own JSON codec, and `undefined` is not a
 * JSON value. A caller that runs a flow with no payload therefore encodes as
 * `{}`, which round-trips, instead of as `{ value: undefined }`, which the
 * codec rejects. Absence is already how {@link ExecutionResult} spells "no
 * value", so both directions of the subject agree.
 */
const payloadSchema = Schema.Struct({ value: Schema.optionalKey(Schema.Unknown) })

type Subject = Flow.Flow<
  string,
  typeof payloadSchema,
  typeof Schema.Unknown,
  typeof Schema.Unknown
>

interface ExecutionMeta {
  /** The registered body captures this latch once for each attempt. */
  settlement: Deferred.Deferred<ExecutionResult, EngineSubjectError>
  readonly flow: Subject
  /** What the execution was started with, so a re-submission can be checked. */
  readonly submitted: ExecutionIdentity
}

const unavailable = (message: string): EngineUnavailableError => new EngineUnavailableError({ message })

/**
 * How many scheduler passes `awaitResult` gives a runtime to publish a result
 * whose body has already exited. Publication takes a handful of passes, so the
 * budget is generous; its purpose is to convert a runtime that never publishes
 * from a hang into a typed failure naming the execution.
 */
const publicationPasses = 1000

const makeResult = (
  executionId: string,
  status: ExecutionResult["status"],
  value: unknown
): ExecutionResult => value === undefined ? { executionId, status } : { executionId, status, value }

const toExecutionResult = (
  executionId: string,
  result: Flow.Result<unknown, unknown>
): ExecutionResult => {
  if (result._tag === "Suspended") {
    return { executionId, status: "suspended" }
  }
  // A `Handoff` ends a round by naming the next round of a trampoline
  // lineage. The adapter's flows never plan a handoff, so observing one here
  // is outside the subject contract and settles as a typed failure rather
  // than a misread completion.
  if (result._tag === "Handoff") {
    return makeResult(
      executionId,
      "failed",
      unavailable(`Execution ${executionId} handed off to flow ${result.flow}, which the engine subject does not model`)
    )
  }
  const exit = result.exit
  if (Exit.isSuccess(exit)) {
    return makeResult(executionId, "completed", exit.value)
  }
  return Cause.hasInterruptsOnly(exit.cause)
    ? { executionId, status: "aborted" }
    : makeResult(executionId, "failed", Cause.squash(exit.cause))
}

/**
 * Classifies the exit of one execution *attempt* of a registered flow body.
 *
 * This is the completion signal the adapter settles `awaitResult` with, so it
 * must distinguish the two interrupt-shaped outcomes the engine collapses into
 * a single interrupted exit: a body that asked for suspension via
 * `Flow.suspend` (which sets `instance.suspended` before interrupting) and
 * a body torn down by `interruptUnsafe`.
 */
const attemptToExecutionResult = (
  executionId: string,
  instance: FlowRuntime.FlowInstance["Service"],
  exit: Exit.Exit<unknown, unknown>
): ExecutionResult => {
  if (Exit.isSuccess(exit)) {
    return makeResult(executionId, "completed", exit.value)
  }
  if (Cause.hasInterruptsOnly(exit.cause)) {
    return { executionId, status: instance.suspended ? "suspended" : "aborted" }
  }
  return makeResult(executionId, "failed", Cause.squash(exit.cause))
}

const append = (
  journal: Array<JournalEntryLike>,
  stepKey: string,
  kind: string,
  outcome: JournalEntryLike["outcome"],
  value: unknown
): Effect.Effect<void> =>
  Effect.sync(() => {
    journal.push(
      value === undefined
        ? { index: journal.length, stepKey, kind, outcome }
        : { index: journal.length, stepKey, kind, outcome, value }
    )
  })

/**
 * Runs a step closure in a child fiber so its own outcome stays observable:
 *
 * - success is journaled as `completed`,
 * - a self-interrupting closure is journaled as `suspended` and converted to
 *   an engine suspension via `Flow.suspend`,
 * - external interruption (engine abort or a lost race) is journaled as
 *   `aborted` and re-propagated,
 * - failure is journaled as `failed`.
 */
const instrument = <R>(
  journal: Array<JournalEntryLike>,
  step: { readonly key: string; readonly kind: string },
  effect: Effect.Effect<unknown, unknown, R>
): Effect.Effect<unknown, unknown, R | FlowRuntime.FlowInstance> =>
  Effect.gen(function*() {
    const instance = yield* FlowRuntime.FlowInstance
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const fiber = yield* Effect.interruptible(effect).pipe(
          Effect.forkChild({ startImmediately: true })
        )
        const exit = yield* restore(Fiber.await(fiber)).pipe(
          Effect.onInterrupt(() =>
            Fiber.interrupt(fiber).pipe(
              Effect.andThen(append(journal, step.key, step.kind, "aborted", undefined))
            )
          )
        )
        if (Exit.isSuccess(exit)) {
          yield* append(journal, step.key, step.kind, "completed", exit.value)
          return exit.value
        }
        if (Cause.hasInterruptsOnly(exit.cause)) {
          yield* append(journal, step.key, step.kind, "suspended", undefined)
          return yield* Flow.suspend(instance)
        }
        yield* append(journal, step.key, step.kind, "failed", Cause.squash(exit.cause))
        return yield* Effect.failCause(exit.cause)
      })
    )
  })

const stepActivity = (
  journal: Array<JournalEntryLike>,
  step: Extract<StepSpec, { readonly kind: "step" }>,
  input: unknown
) =>
  Action.make({
    name: step.key,
    success: Schema.Unknown,
    error: Schema.Unknown,
    ...(step.sealed ? { idempotencyKey: step.key } : {}),
    execute: instrument(journal, step, Effect.suspend(() => step.run(input)))
  })

const branchActivity = (
  journal: Array<JournalEntryLike>,
  branch: StepSpec,
  input: unknown
): Action.Action<typeof Schema.Unknown, typeof Schema.Unknown> =>
  branch.kind === "step"
    ? stepActivity(journal, branch, input)
    : Action.make({
      name: branch.key,
      success: Schema.Unknown,
      error: Schema.Unknown,
      ...(branch.sealed ? { idempotencyKey: branch.key } : {}),
      execute: instrument(journal, branch, raceStep(journal, branch, input))
    })

const raceStep = (
  journal: Array<JournalEntryLike>,
  race: Extract<StepSpec, { readonly kind: "race" }>,
  input: unknown
): Effect.Effect<
  unknown,
  unknown,
  FlowRuntime.FlowRuntime | FlowRuntime.FlowInstance | (EffectDigest.Digest | SecureRandom.SecureRandom)
> =>
  race.branches.length === 0
    ? Effect.fail(unavailable(`Race ${race.key} has no branches`))
    : Action.raceAll(
      race.key,
      race.branches.map((branch) => branchActivity(journal, branch, input)) as [
        Action.Action<typeof Schema.Unknown, typeof Schema.Unknown>
      ]
    )

/**
 * Constructs an `EngineSubject` over the real flow engine in the ambient
 * `FlowEngine` service.
 *
 * Each `run` registers the spec's flow (scoped to the construction
 * scope), starts the execution with `discard`, and then polls the engine
 * until the execution settles as completed, aborted, failed, or suspended.
 * A refused submission is forgotten, so its execution id or idempotency key
 * can be submitted again.
 *
 * `interrupt` uses the engine's cooperative `FlowRuntime.interrupt`, which
 * delivers the interruption to the live body fiber. It is the durable engine's
 * only cancellation path: the release policy requires
 * `interruptUnsafe` to fail there with `unsafe_interrupt_unsupported`, so an
 * adapter built on it could not run a single interrupt pin against the engine
 * that ships.
 *
 * @category constructors
 * @since 0.0.0
 */
export const make = (): Effect.Effect<
  EngineSubjectService,
  never,
  Scope.Scope | FlowRuntime.FlowRuntime | (EffectDigest.Digest | SecureRandom.SecureRandom)
> =>
  Effect.gen(function*() {
    const engine = yield* FlowRuntime.FlowRuntime
    const scope = yield* Effect.scope
    // Captured once so the service methods stay `R = never`: a Context.Service
    // record cannot carry requirements, and the step-key derivation inside
    // `engine.register` needs a Crypto in strict type environments.
    const crypto = yield* EffectDigest.Digest
    const random = yield* SecureRandom.SecureRandom
    const journals = new Map<string, Array<JournalEntryLike>>()
    const executions = new Map<string, ExecutionMeta>()
    const idempotencyIndex = new Map<string, string>()
    const interrupted = new Set<string>()
    // A runtime may outlive an adapter or host several at once. Namespace
    // anonymous ids once so allocation stays synchronous with claiming the id.
    const prefix = `engine-${yield* random.uuidV4()}-`
    let nextExecutionId = 0
    const freshExecutionId = (): string => {
      let id: string
      do {
        id = prefix + nextExecutionId++
      } while (executions.has(id))
      return id
    }

    const journalFor = (executionId: string): Array<JournalEntryLike> => {
      let journal = journals.get(executionId)
      if (journal === undefined) {
        journal = []
        journals.set(executionId, journal)
      }
      return journal
    }

    const register = (flow: Subject, spec: FlowSpec): Effect.Effect<void> =>
      engine.register(flow, (payload, executionId) =>
        Effect.gen(function*() {
          const journal = journalFor(executionId)
          const pending = executions.get(executionId)!.settlement
          const instance = yield* FlowRuntime.FlowInstance
          return yield* Effect.onExit(
            Effect.gen(function*() {
              let input: unknown = payload.value
              for (const step of spec.steps) {
                if (step.kind === "step") {
                  input = yield* stepActivity(journal, step, input)
                } else {
                  const effect = raceStep(journal, step, input)
                  input = yield* (step.branches.length === 0 ? instrument(journal, step, effect) : effect)
                }
              }
              return input
            }),
            (exit) => Deferred.succeed(pending, attemptToExecutionResult(executionId, instance, exit))
          )
        })).pipe(
          Scope.provide(scope),
          Effect.provideService(EffectDigest.Digest, crypto),
          Effect.provideService(SecureRandom.SecureRandom, random)
        )

    const requireMeta = (executionId: string): Effect.Effect<ExecutionMeta, EngineUnavailableError> =>
      Effect.suspend(() => {
        const meta = executions.get(executionId)
        return meta === undefined
          ? Effect.fail(unavailable(`Execution ${executionId} is unavailable`))
          : Effect.succeed(meta)
      })

    const awaitResult = (
      executionId: string,
      meta: ExecutionMeta,
      deferred = meta.settlement
    ): Effect.Effect<ExecutionResult, EngineSubjectError> =>
      Effect.gen(function*() {
        // Only poll during teardown. Waiting on the body itself must let
        // timers and external signals run without a busy loop.
        const settled = yield* Deferred.await(deferred)
        // The engine publishes a few scheduler passes after the body exits.
        // It refuses to re-enter the attempt until that publication.
        const confirm = (attempt: number): Effect.Effect<ExecutionResult, EngineUnavailableError> =>
          Effect.gen(function*() {
            const polled = yield* Effect.exit(engine.poll(meta.flow, executionId))
            if (Exit.isFailure(polled)) {
              // A torn-down execution may leave no result to decode. A successful
              // body alone cannot establish that the engine published its exit.
              if (settled.status === "aborted") return settled
              return yield* Effect.fail(
                unavailable(`Execution ${executionId} failed while polling: ${String(polled.cause)}`)
              )
            }
            if (meta.settlement !== deferred || Option.isSome(polled.value)) return settled
            if (attempt >= publicationPasses) {
              return yield* Effect.fail(unavailable(
                `Execution ${executionId} settled but the flow engine did not publish its result within ${publicationPasses} scheduler passes`
              ))
            }
            yield* Effect.yieldNow
            return yield* confirm(attempt + 1)
          })
        return yield* confirm(0)
      })

    const run = (
      options: Parameters<EngineSubjectService["run"]>[0]
    ): Effect.Effect<ExecutionResult, EngineSubjectError> =>
      Effect.gen(function*() {
        const joinedId = options.idempotencyKey === undefined
          ? undefined
          : idempotencyIndex.get(options.idempotencyKey)
        const executionId = joinedId ?? options.executionId ?? freshExecutionId()
        let known = executions.get(executionId)
        const submitted = executionIdentity(options.flow.name, options.payload)
        if (known !== undefined) {
          // A re-submission that matches joins the existing execution; one
          // that disagrees about the flow or the payload is refused rather
          // than silently running the original.
          const difference = conflict(executionId, known.submitted, submitted)
          if (Option.isSome(difference)) return yield* Effect.fail(difference.value)
        }
        if (options.idempotencyKey !== undefined) {
          idempotencyIndex.set(options.idempotencyKey, executionId)
        }
        if (known === undefined) {
          // Claim the id and its latch together, before registration can yield
          // to another submission of the same execution.
          const flow: Subject = Flow.make(options.flow.name, {
            payload: payloadSchema.fields,
            success: Schema.Unknown,
            error: Schema.Unknown,
            // The registered execute supplies the behavior for this declaration.
            body: constant(Node.succeed(undefined))
          })
          const pending = Deferred.makeUnsafe<ExecutionResult, EngineSubjectError>()
          known = {
            settlement: pending,
            flow,
            submitted
          }
          executions.set(executionId, known)
          journalFor(executionId)
          yield* Effect.gen(function*() {
            yield* register(flow, options.flow)
            yield* engine.execute(flow, {
              executionId,
              // Omitted rather than set to `undefined`: see `payloadSchema`.
              payload: options.payload === undefined ? {} : { value: options.payload },
              discard: true
            })
          }).pipe(
            // Retain the engine's typed cycle error for callers matching on it.
            Effect.mapError((cause) =>
              cause instanceof FlowRuntime.FlowCycleDetected
                ? cause
                : unavailable(`Execution ${executionId} could not be submitted to the flow engine: ${String(cause)}`)
            ),
            // Wake callers already joining this attempt before releasing its
            // identity, so both existing joiners and later retries can finish.
            Effect.onError((cause) =>
              Effect.andThen(
                Deferred.failCause(pending, cause),
                Effect.sync(() => {
                  executions.delete(executionId)
                  journals.delete(executionId)
                  for (const [key, claimedId] of idempotencyIndex) {
                    if (claimedId === executionId) idempotencyIndex.delete(key)
                  }
                })
              )
            )
          )
        }
        return yield* awaitResult(executionId, known)
      })

    const result = (executionId: string): Effect.Effect<ExecutionResult, EngineSubjectError> =>
      Effect.gen(function*() {
        const meta = yield* requireMeta(executionId)
        // Cancellation can re-drive a suspended round without entering the
        // registered body. In that case only the runtime has its latest exit.
        const deferred = meta.settlement
        if (!interrupted.has(executionId) && Deferred.isDoneUnsafe(deferred)) {
          return yield* awaitResult(executionId, meta, deferred)
        }
        const polled = yield* Effect.exit(engine.poll(meta.flow, executionId))
        if (Exit.isFailure(polled)) {
          return interrupted.has(executionId)
            ? { executionId, status: "aborted" as const }
            : yield* Effect.fail(
              unavailable(`Execution ${executionId} failed while polling: ${String(polled.cause)}`)
            )
        }
        return Option.isSome(polled.value)
          ? toExecutionResult(executionId, polled.value.value)
          : { executionId, status: "suspended" as const }
      })

    const awaitCancellation = (executionId: string) =>
      Effect.gen(function*() {
        for (let attempt = 0;; attempt++) {
          const current = yield* result(executionId)
          if (current.status !== "suspended") return current
          if (attempt >= publicationPasses) {
            return yield* Effect.fail(unavailable(
              `Execution ${executionId} did not publish its cancellation result within ${publicationPasses} scheduler passes`
            ))
          }
          yield* Effect.yieldNow
        }
      })

    const interrupt = (executionId: string): Effect.Effect<void, EngineSubjectError> =>
      Effect.gen(function*() {
        const meta = executions.get(executionId)
        if (meta === undefined) return
        // A refused cancellation leaves the original attempt ready to join or retry.
        yield* engine.interrupt(meta.flow, executionId)
        interrupted.add(executionId)
        if (!Deferred.isDoneUnsafe(meta.settlement)) return
        // A cancelled parked round may never enter the registered body.
        // Publish the runtime's exit, including a publication failure, to joiners.
        const pending = Deferred.makeUnsafe<ExecutionResult, EngineSubjectError>()
        meta.settlement = pending
        yield* awaitCancellation(executionId).pipe(Effect.onExit((exit) => Deferred.done(pending, exit)))
      })

    const resume = (executionId: string): Effect.Effect<ExecutionResult, EngineSubjectError> =>
      Effect.gen(function*() {
        const meta = yield* requireMeta(executionId)
        // A live body also reads as "suspended" through result(). Join the
        // latch it owns. Only a published suspension can start another round.
        const previous = meta.settlement
        if (!Deferred.isDoneUnsafe(previous)) return yield* awaitResult(executionId, meta, previous)
        const current = yield* awaitResult(executionId, meta, previous)
        if (current.status !== "suspended") return current
        const pending = Deferred.makeUnsafe<ExecutionResult, EngineSubjectError>()
        yield* Effect.suspend(() => {
          if (meta.settlement !== previous) return Effect.void
          meta.settlement = pending
          return engine.resume(meta.flow, executionId)
        }).pipe(Effect.onError(() =>
          Effect.gen(function*() {
            // A failed request may already have started the next body. A live
            // body owns the latch. Otherwise release joiners to retry the park.
            const polled = yield* Effect.exit(engine.poll(meta.flow, executionId))
            if (Exit.isFailure(polled)) return yield* Deferred.succeed(pending, current)
            if (Option.isSome(polled.value)) {
              yield* Deferred.succeed(pending, toExecutionResult(executionId, polled.value.value))
            }
          })
        ))
        return yield* awaitResult(executionId, meta)
      })

    const journal = (executionId: string): Effect.Effect<ReadonlyArray<JournalEntryLike>, EngineSubjectError> =>
      Effect.suspend(() => {
        const stored = journals.get(executionId)
        return stored === undefined
          ? Effect.fail(unavailable(`Execution ${executionId} is unavailable`))
          : Effect.succeed(stored.slice())
      })

    return EngineSubjectTag.of({
      name: "FlowEngineLike",
      run,
      result,
      interrupt,
      resume,
      journal
    })
  })

/**
 * Provides an `EngineSubject` over the ambient `FlowEngine` service.
 *
 * @category layers
 * @since 0.0.0
 */
export const layer = (): Layer.Layer<
  EngineSubjectService,
  never,
  FlowRuntime.FlowRuntime | (EffectDigest.Digest | SecureRandom.SecureRandom)
> => Layer.effect(EngineSubjectTag)(make())

/**
 * Web Crypto as the engine's `Crypto`, so `layerMemory` stays a
 * zero-configuration bundle. The engine digests step identities through the
 * service, and `globalThis.crypto` is the one implementation both Node and the
 * browser ship — pulling in a platform package here would cost this package
 * its browser safety.
 */
const layerWebCrypto = Layer.mergeAll(EffectDigest.layerWebCrypto, SecureRandom.layerWebCrypto)

/**
 * Provides an `EngineSubject` over any `FlowRuntime` implementation.
 *
 * This is the seam the conformance suite binds to. `make` reads the runtime
 * out of the ambient service and never names an implementation, so the same
 * case list runs against whichever runtime is provided here: the volatile
 * `FlowEngine.layerMemory` below, or the durable engine, whose runtime layer
 * is `EngineStore.layer({ owner, journalSource })` in `@smthrs/engine-store`.
 * That package is not a dependency of this one, so the durable binding belongs
 * to a suite that already has it; supplying its layer is the whole connection.
 *
 * @category layers
 * @since 0.0.0
 */
export const layerOver = <E, R>(
  runtime: Layer.Layer<FlowRuntime.FlowRuntime, E, R>
): Layer.Layer<EngineSubjectService | (EffectDigest.Digest | SecureRandom.SecureRandom), E, R> =>
  layer().pipe(
    Layer.provide(runtime),
    Layer.provideMerge(layerWebCrypto)
  )

/**
 * Provides an `EngineSubject` over the engine's in-memory implementation.
 *
 * @category layers
 * @since 0.0.0
 */
export const layerMemory: Layer.Layer<EngineSubjectService | (EffectDigest.Digest | SecureRandom.SecureRandom)> =
  layerOver(FlowEngine.layerMemory)
