/**
 * Runs an `@smthrs/flow` action's body only when something it read before
 * reads differently now.
 *
 * It works on the released engine. The engine still looks the step up under its
 * own key first and records under it afterwards; this sits where the body
 * would run, and answers from an earlier result when the reads agree.
 */

import type { Json } from "@smthrs/canonical/BoundedJson"
import * as CapabilitySet from "@smthrs/capability/CapabilitySet"
import { Action, Flow, FlowRuntime } from "@smthrs/flow"
import * as Node from "@smthrs/plan/Node"
import type * as CacheStore from "@smthrs/step-cache/CacheStore"
import * as Context from "effect/Context"
import type * as EffectDigest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as ObservedCache from "./ObservedCache.ts"
import { type Family, familyKey, type Input, inputOf } from "./ObservedKey.ts"
import { observe } from "./Observer.ts"

/** What happened to one step the engine did not already have under its own key. */
export interface Receipt {
  readonly site: string
  /** `untraced` ran the body and recorded nothing here; `reason` says why. */
  readonly outcome: "reused" | "ran" | "untraced"
  readonly reason?: string
  readonly key?: string
  /** Against the {@link Base} run: JSON Pointers of the reads that came out differently. */
  readonly changed?: ReadonlyArray<string>
}

/** Where receipts go. */
export const Report = Context.Reference<(receipt: Receipt) => void>("PORT-4408/Observed/Report", {
  defaultValue: () => () => {}
})

/** An earlier run's `site` to `key`, to explain this run against. */
export const Base = Context.Reference<ReadonlyMap<string, string>>("PORT-4408/Observed/Base", {
  defaultValue: () => new Map()
})

export interface Options<Payload> {
  /**
   * Top-level scalar members that count only when the body reads them. Leave
   * out any whose job is to make the step run again.
   */
  readonly traced?: ReadonlyArray<string>
  /** Names one call among several of the same action, for receipts. */
  readonly site?: (payload: Payload) => string
}

type AnyDeclared = Action.Declared<any, any, any, any, any>

const declaredKeyOf = (action: AnyDeclared, payload: unknown): unknown =>
  typeof action.idempotencyKey === "function" ? action.idempotencyKey(payload) : action.idempotencyKey

const boundaryOf = (action: AnyDeclared, payload: unknown): Action.FileBoundary | undefined =>
  typeof action.fileBoundary === "function" ? action.fileBoundary(payload) : action.fileBoundary

/** `action.toLayer(body)`, with the body answered from earlier results where its reads allow. */
export const toLayer = <
  Tag extends string,
  Payload extends Flow.AnyStructSchema,
  Success extends Schema.Codec<any, any>,
  Failure extends Schema.Top,
  Requires,
  R
>(
  action: Action.Declared<Tag, Payload, Success, Failure, Requires>,
  body: (payload: Payload["Type"]) => Effect.Effect<Success["Type"], Failure["Type"], R>,
  options: Options<Payload["Type"]> = {}
) => action.toLayer(reuse(action, body, options), { implementationVersion: action.implementationVersion })

/** Why a declaration cannot be answered from another run, by the engine's own admission rules. */
const refusal = (
  action: AnyDeclared,
  boundary: Action.FileBoundary | undefined,
  environment: Action.CacheEnvironment | undefined
): string | undefined => {
  if (action.tier !== "sealed") return "the step is not sealed"
  if (action.idempotencyKey === undefined) return "the step declares no idempotencyKey"
  if (action.implementationVersion === undefined) return "the step declares no implementationVersion"
  if (environment === undefined) return "the program declares no cache environment"
  if (boundary === undefined || boundary.boundaryMode !== "hard") return "the step declares no hard file boundary"
  if (boundary.readSet.some((entry) => !("digest" in entry))) return "a read glob is not measured yet"
  if (boundary.writeSet.length > 0 || (boundary.removes ?? []).length > 0) return "the step changes files"
  // An observed result is recorded again under the engine's key with a new
  // timestamp, which would let it outlive a declared age bound.
  if (Action.cachePolicyOf(action.annotations)?.ttlMs !== undefined) return "the step declares ttlMs"
  if ((Action.cachePolicyOf(action.annotations)?.scope ?? "shared") !== "shared") return "the step narrows its scope"
  return undefined
}

/**
 * The implementation {@link toLayer} registers. It uses the `CacheStore` the
 * engine dispatches it with, so entries land beside the engine's own.
 */
export const reuse = <Success extends Schema.Codec<any, any>, Failure, R>(
  action: Action.Declared<any, any, Success, any, any>,
  body: (payload: any) => Effect.Effect<Success["Type"], Failure, R>,
  options: Options<any> = {}
) => {
  const codec = Schema.toCodecJson(action.successSchema) as unknown as Schema.Codec<Success["Type"], Schema.Json>
  const decode = Schema.decodeUnknownEffect(codec)
  const encode = Schema.encodeUnknownEffect(codec)

  const familyOf = Effect.fnUntraced(function*(boundary: Action.FileBoundary, environment: Action.CacheEnvironment) {
    const authority = yield* Flow.attenuateCapabilities(Flow.capabilityCeilings(action.annotations))(
      CapabilitySet.current
    )
    const family = {
      action: action.name,
      implementationVersion: action.implementationVersion,
      success: Node.representationIdentity(action.successSchema),
      nondeterministic: action.nondeterministic === true,
      environment,
      boundary,
      authority: authority.groups.map((group) => group.map(({ action, resource }) => ({ action, resource })))
    }
    return yield* familyKey(family as unknown as Family)
  })

  const traced = Effect.fnUntraced(function*(family: string, input: Input, site: string) {
    const report = yield* Report
    // A cache that cannot answer is a miss, and one that cannot record is a
    // later miss. Neither fails a step whose body can run.
    const found = yield* ObservedCache.find(family, input).pipe(
      Effect.catch(() => Effect.succeed<ObservedCache.Found>({ hit: Option.none(), shapes: [] }))
    )
    if (Option.isSome(found.hit)) {
      const { key, result } = found.hit.value
      const value = yield* Effect.option(decode(result))
      if (Option.isSome(value)) {
        report({ site, outcome: "reused", key })
        return value.value
      }
    }
    const base = (yield* Base).get(site)
    const changed = base === undefined
      ? Option.none<ReadonlyArray<string>>()
      : yield* ObservedCache.changedSince(base, input).pipe(
        Effect.catch(() => Effect.succeed(Option.none<ReadonlyArray<string>>()))
      )
    const observation = observe(input.document)
    const document = yield* body(observation.view).pipe(
      // Serializing the result reads whatever part of the payload it returns,
      // so that part is recorded, and no view leaves the step.
      Effect.flatMap((value) => Effect.orDie(encode(value))),
      Effect.map((encoded) => JSON.parse(JSON.stringify(encoded)) as Json)
    )
    const instance = yield* Effect.serviceOption(FlowRuntime.FlowInstance)
    const key = yield* ObservedCache.record({
      family,
      input,
      shape: observation.finish(),
      known: found.shapes,
      result: document,
      runId: Option.match(instance, { onNone: () => "observed", onSome: ({ executionId }) => executionId })
    }).pipe(Effect.catch(() => Effect.succeed(Option.none<string>())))
    report({
      site,
      outcome: "ran",
      ...(Option.isSome(key) ? { key: key.value } : { reason: "the result could not be recorded" }),
      ...(Option.isSome(changed) ? { changed: changed.value } : {})
    })
    return yield* Effect.orDie(decode(document))
  })

  return (payload: any): Effect.Effect<Success["Type"], Failure, R | CacheStore.CacheStore | EffectDigest.Digest> =>
    Effect.gen(function*() {
      const site = options.site?.(payload) ?? action.name
      const boundary = boundaryOf(action, payload)
      const environment = yield* Action.CurrentCacheEnvironment
      const input = inputOf(payload, { declared: declaredKeyOf(action, payload), traced: options.traced })
      const reason = refusal(action, boundary, environment) ??
        (input === undefined ? "the payload is not plain JSON" : undefined)
      if (reason !== undefined || input === undefined) {
        const report = yield* Report
        const value = yield* body(payload)
        report({ site, outcome: "untraced", reason: reason! })
        return value
      }
      return yield* traced(yield* familyOf(boundary!, environment!), input, site)
    }) as Effect.Effect<Success["Type"], Failure, R | CacheStore.CacheStore | EffectDigest.Digest>
}
