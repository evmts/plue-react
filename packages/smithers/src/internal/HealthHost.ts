/** Scoped, bounded health observation beside the native control host.
 * @since 1.0.0
 */

import { Control, Health, Monitor } from "@smthrs/control"
import { Retention } from "@smthrs/engine-store"
import { Action, type FlowRuntime, Interpreter, Poll, Sleep } from "@smthrs/flow"
import type { Journal } from "@smthrs/journal"
import * as Evaluator from "@smthrs/model/Evaluator"
import { Node } from "@smthrs/plan"
import { Cause, Effect, Fiber, FiberMap, Layer, Metric, Option, Schema, Scope, Semaphore } from "effect"
import type * as EffectDigest from "effect/crypto/Digest"
import type * as SecureRandom from "effect/crypto/SecureRandom"
import { randomUUID } from "node:crypto"

const activeSubjects = Metric.gauge("smithers.health.monitored_subjects")
const refusedSubjects = Metric.counter("smithers.health.capacity_refusals")

const Discover = Action.make("smithers/health/Discover", {
  payload: { attempt: Schema.Number },
  success: Poll.CheckResult(Schema.Number)
})
const makeDiscovery = (name: string) =>
  Poll.make(name, {
    input: {},
    result: Schema.Number,
    intervalMs: 5_000,
    maxAttempts: Number.MAX_SAFE_INTEGER,
    check: Node.capture(
      { action: Discover.name, implementationVersion: "health-discovery/v1" },
      ({ attempt }) => Discover.call({ attempt })
    )
  })

/**
 * A plan-specific registration keeps an older build's due timers from running
 * another build's callbacks, so a rollback can resume its original lineage.
 * Hash a fixed-tag declaration first: the actual poll captures its own tag.
 * @since 1.0.0
 * @private
 */
export const flowName = `smithers/health/Discovery/${
  Node.functionIdentity(makeDiscovery("smithers/health/Discovery").body).digest
}`
const Discovery = makeDiscovery(flowName)

/**
 * One discovery lineage per build of the poll's plan. The same build resumes
 * after a host restart; changed callbacks start a new lineage because the
 * engine cannot resume the recorded plan under another callback identity.
 * @since 1.0.0
 * @private
 */
export const executionId = `smithers-health-discovery-${Node.functionIdentity(Discovery.body).digest}`

/** Run observations only on the host that owns the local journal; no control mutations.
 * Discovery attempts and waits belong to the durable poll flow, including
 * cross-process discovery and recovery after a failed read.
 * @since 1.0.0
 * @private
 */
const prepare = (
  registry: Health.Registry,
  registrations?: Scope.Scope
): Effect.Effect<
  Effect.Effect<never>,
  never,
  | Control.Control
  | Journal.Journal
  | Scope.Scope
  | FlowRuntime.FlowRuntime
  | (EffectDigest.Digest | SecureRandom.SecureRandom)
> =>
  Effect.gen(function*() {
    const control = yield* Control.Control
    const retention = yield* Effect.serviceOption(Retention.Retention)
    const gate = yield* Semaphore.make(registry.limits.maxConcurrentProbes)
    const probes = yield* Effect.acquireRelease(Scope.make(), (scope, exit) => Scope.close(scope, exit))
    const active = yield* FiberMap.make<string, Monitor.Report, never>().pipe(Scope.provide(probes))
    const monitorId = `host-${randomUUID()}`
    const scan = Effect.gen(function*() {
      let admitted = 0
      for (const status of ["running", "accepted", "waiting-approval", "parked"] as const) {
        let cursor: string | undefined
        do {
          const listed = yield* control.list({ _tag: "runs", filters: { status }, limit: 500, cursor })
          if (listed._tag !== "runs") break
          for (const run of listed.items) {
            if (yield* FiberMap.has(active, run.runId)) continue
            if ((yield* FiberMap.size(active)) >= registry.limits.maxSubjects) {
              yield* Metric.update(refusedSubjects, 1)
              continue
            }
            const healthCheck = registry.resolve(run.flowId)
            yield* Monitor.run({
              runId: run.runId,
              monitorId,
              healthCheck,
              stallBeats: Math.ceil(healthCheck.policy.stallAfterMs / healthCheck.policy.intervalMs),
              withProbePermit: gate.withPermits(1),
              maxChecks: Number.MAX_SAFE_INTEGER,
              retainBeats: 1,
              recordBeats: false,
              // A health check never authorizes lifecycle changes.
              autoHeal: []
            }).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause) ?
                  Effect.interrupt :
                  Effect.logWarning("Health observation stopped; its last reading will expire", {
                    operation: "health-monitor",
                    runId: run.runId
                  })
                    .pipe(Effect.as({ runId: run.runId, beats: [], health: "unknown" as const }))
              ),
              FiberMap.run(active, run.runId, { onlyIfMissing: true })
            )
            admitted += 1
          }
          cursor = listed.nextCursor
        } while (cursor !== undefined)
      }
      yield* Metric.update(activeSubjects, yield* FiberMap.size(active))
      return admitted
    })
    // The native engine can drain another durable timer after observation
    // stops. Keep its handler registered but tie every scan to the probes'
    // lifetime, so it cannot read control or prune after they close.
    const observe = <A, E, R>(check: Effect.Effect<A, E, R>) =>
      registrations === undefined ? check : Effect.acquireUseRelease(
        Effect.forkIn(check, probes),
        Fiber.join,
        Fiber.interrupt
      )
    const layer = Interpreter.layerWithImplementations(
      Discovery,
      Layer.mergeAll(
        Discover.toLayer(() =>
          scan.pipe(
            Effect.map((admitted) => ({ satisfied: false, output: admitted })),
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : Effect.logWarning("Health subject discovery failed; its durable poll will retry", {
                  operation: "health-discovery"
                }).pipe(Effect.as({ satisfied: false, output: -1 }))
            ),
            Effect.tap(() =>
              Option.isNone(retention)
                ? Effect.void
                : retention.value.pruneSupersededRounds(executionId).pipe(
                  Effect.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Effect.interrupt
                      : Effect.logWarning("Health discovery retention failed; will retry on next scan", {
                        operation: "health-discovery-retention"
                      })
                  )
                )
            ),
            observe
          )
        ),
        Poll.layer,
        Sleep.layer
      )
    )
    // A stable identity per plan resumes the poll after a host crash. A UUID here
    // would leave another perpetual lineage for every interrupted host.
    const services =
      yield* (registrations === undefined ? Layer.build(layer) : Layer.buildWithScope(layer, registrations))
    const context = yield* Effect.context<FlowRuntime.FlowRuntime | (EffectDigest.Digest | SecureRandom.SecureRandom)>()
    // Probe teardown can await external resources. Keep the discovery handler
    // registered until those probes stop, so a due timer cannot become an
    // unregistered wake during an otherwise ordinary host shutdown.
    yield* Effect.addFinalizer((exit) => Scope.close(probes, exit))
    return Discovery.execute({}, { executionId }).pipe(
      Effect.provide(services),
      Effect.provide(context),
      Effect.andThen(Effect.never),
      Effect.onError((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logWarning(
          "Health subject discovery stopped",
          { operation: "health-discovery", terminal: true },
          cause
        )
      ),
      Effect.orDie
    )
  })

/**
 * Observe with registrations and probes owned by the same host scope.
 * @since 1.0.0
 * @private
 */
export const watch = (registry: Health.Registry) => prepare(registry).pipe(Effect.flatten, Effect.scoped, Effect.orDie)

/** Validate trusted configuration before forking the lifetime-bound observer.
 * @since 1.0.0
 * @private
 */
export const start = (config?: Health.HealthConfig, registrations?: Scope.Scope) =>
  Effect.gen(function*() {
    const evaluator = yield* Evaluator.Evaluator
    const registry = yield* Effect.sync(() => Health.makeRegistry(config, "run", evaluator))
    const observe = yield* prepare(registry, registrations)
    yield* Effect.forkScoped(observe)
  })
