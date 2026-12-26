/**
 * Run-local attempt history and reusable sealed results for layerMemory.
 * @since 1.0.0
 */

import { Action, Flow, FlowRuntime } from "@smthrs/flow"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import type * as RpcSerialization from "effect/rpc/RpcSerialization"
import * as Scope from "effect/Scope"
import type { ActionExecuteOptions, Encoded } from "./Encoded.ts"
import { makeInstance } from "./FlowInstance.ts"

type Instance = FlowRuntime.FlowInstance["Service"]
type Result = Flow.Result<unknown, unknown>

interface Attempt {
  readonly settlement: Deferred.Deferred<Exit.Exit<Result>>
  result?: Result
  createdAtMs?: number
}

interface History {
  readonly attempts: Map<string, Attempt>
  readonly latest: Map<string, number>
  readonly origins: Map<string, number>
  readonly snapshots: Map<string, unknown>
  readonly published: Map<string, Attempt>
}

const history = (): History => ({
  attempts: new Map(),
  latest: new Map(),
  origins: new Map(),
  snapshots: new Map(),
  published: new Map()
})

const rememberAttempt = (run: History, input: ActionExecuteOptions) => {
  run.latest.set(input.key, Math.max(run.latest.get(input.key) ?? 0, input.attempt))
}

/** A narrower policy changes the cache address only. Replay always wins over TTL. */
const address = (instance: Instance, input: ActionExecuteOptions, policy: Action.CachePolicy | undefined) => {
  if (input.tier !== "sealed" || input.action.idempotencyKey === undefined) return undefined
  switch (policy?.scope) {
    case "flow":
      return JSON.stringify([input.key, input.attempt, instance.flow._tag])
    case "shared":
    case undefined:
      return JSON.stringify([input.key, input.attempt])
    default:
      return undefined
  }
}

const runBody = (
  instance: Instance,
  input: ActionExecuteOptions,
  serialization: RpcSerialization.RpcSerialization["Service"]
) => {
  const child = makeInstance(instance.flow, instance.executionId)
  child.interrupted = instance.interrupted
  // An action may annotate a wait or consume the previous annotation.
  // A concurrent sibling that already updated it wins.
  const before = instance.waiting
  child.waiting = before
  return input.action.executeEncoded.pipe(
    Flow.intoResult,
    Effect.provideService(FlowRuntime.FlowInstance, child),
    Effect.provideService(Action.StoredSerialization, serialization),
    Effect.onExit((exit) => {
      if (instance.waiting === before) instance.waiting = child.waiting
      // An action that parks leaves its own scope open too. Let the
      // enclosing round deliver its eventual replay or cancellation exit.
      return Exit.isSuccess(exit) && exit.value._tag === "Suspended"
        ? Scope.addFinalizerExit(instance.scope, (outcome) => Scope.close(child.scope, outcome))
        : Effect.void
    })
  )
}

/**
 * Track reusable action results and their owners for one memory engine.
 * @since 1.0.0
 * @category constructors
 */
export const makeMemoryActions = (serialization: RpcSerialization.RpcSerialization["Service"]) => {
  const runs = new Map<string, History>()
  const cache = new Map<string, Attempt>()
  const forget = (executionId: string) => {
    const run = runs.get(executionId)
    if (!run) return
    runs.delete(executionId)
    for (const [key, attempt] of run.published) {
      // Another generation may already be running at this address.
      if (cache.get(key) === attempt) cache.delete(key)
    }
  }

  const actionExecute: Encoded["actionExecute"] = (input) =>
    Effect.gen(function*() {
      const instance = yield* FlowRuntime.FlowInstance
      const clock = yield* Clock.Clock
      const environment = yield* Action.CurrentCacheEnvironment
      const policy = Action.cachePolicyOf(input.action.annotations)
      const cacheId = environment === undefined ? undefined : address(instance, input, policy)
      const id = JSON.stringify([input.key, input.attempt])
      // Claim and install the finalizer without an interruptible gap, including
      // when the scheduler yields between allocation and running the body.
      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          const run = runs.get(instance.executionId) ?? history()
          runs.set(instance.executionId, run)
          if (!run.origins.has(input.key)) run.origins.set(input.key, clock.currentTimeMillisUnsafe())
          const local = run.attempts.get(id)
          if (local?.result !== undefined) return Effect.succeed(local.result)
          const prior = local ?? (cacheId === undefined ? undefined : cache.get(cacheId))
          if (prior && prior.result === undefined) {
            // Cancellation belongs to the owner. Cross-run waiters must
            // recheck cache admission even when the owner's body completed.
            return restore(Deferred.await(prior.settlement)).pipe(
              Effect.flatMap((exit) => local && Exit.isSuccess(exit) ? exit : restore(actionExecute(input)))
            )
          }
          if (
            prior?.result && prior.createdAtMs !== undefined &&
            (policy?.ttlMs === undefined || clock.currentTimeMillisUnsafe() - prior.createdAtMs <= policy.ttlMs)
          ) {
            rememberAttempt(run, input)
            run.attempts.set(id, prior)
            return Effect.succeed(prior.result)
          }

          const owner: Attempt = { settlement: Deferred.makeUnsafe<Exit.Exit<Result>>() }
          run.attempts.set(id, owner)
          if (cacheId !== undefined) {
            cache.set(cacheId, owner)
            run.published.set(cacheId, owner)
          }
          const prepare = input.snapshot === undefined ?
            Effect.void :
            Effect.tap(input.snapshot, (handle) =>
              Effect.sync(() => {
                if (!run.snapshots.has(input.key)) run.snapshots.set(input.key, handle)
              }))
          const execute = Effect.andThen(prepare, () => runBody(instance, input, serialization))
          return restore(execute).pipe(
            Effect.onExit((exit) => {
              if (Exit.isSuccess(exit)) {
                // A parked retry has already paid its backoff. Resume that
                // attempt, but never replay a suspension as a cached result.
                rememberAttempt(run, input)
                if (exit.value._tag !== "Suspended") owner.result = exit.value
                if (exit.value._tag === "Complete" && Exit.isSuccess(exit.value.exit)) {
                  owner.createdAtMs = clock.currentTimeMillisUnsafe()
                }
              }
              if (owner.result === undefined) run.attempts.delete(id)
              if (cacheId !== undefined && owner.createdAtMs === undefined && cache.get(cacheId) === owner) {
                cache.delete(cacheId)
                run.published.delete(cacheId)
              }
              return Deferred.succeed(owner.settlement, exit)
            })
          )
        })
      )
    })

  const current = Effect.map(FlowRuntime.FlowInstance, (instance) => runs.get(instance.executionId))
  const hooks = {
    actionExecute,
    actionLatestAttempt: ({ key }) => Effect.map(current, (run) => Option.fromNullishOr(run?.latest.get(key))),
    actionRetryOrigin: ({ key }) => Effect.map(current, (run) => Option.fromNullishOr(run?.origins.get(key))),
    actionSnapshot: ({ key }) =>
      Effect.map(current, (run) => run?.snapshots.has(key) ? Option.some(run.snapshots.get(key)) : Option.none())
  } satisfies Pick<Encoded, "actionExecute" | "actionLatestAttempt" | "actionRetryOrigin" | "actionSnapshot">
  return { hooks, forget }
}
