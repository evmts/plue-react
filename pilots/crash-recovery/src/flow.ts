/** The approved-action flow under test: Prepare, then Send, then Finish, each its own durable step. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { NodeRuntime } from "@smthrs/platform-node"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import { type Evidence, OutcomeUnknown, settledOnce } from "./settledOnce.ts"
import type { Arm, Boundary, Provider } from "./plan.ts"

export interface ClientOptions {
  readonly arm: Arm
  readonly provider: Provider
  readonly url: string
  readonly client: string
  /** Set only for the process that will be killed. */
  readonly crashAt: Boundary | undefined
  readonly directory: string
  readonly settlesWithinMs: number
}

export class ProviderError extends Schema.TaggedError<ProviderError>()("pilot/ProviderError", {
  message: Schema.String
}) {}

const Prepare = Action.make("pilot/prepare", { payload: {}, success: Schema.String })
const Finish = Action.make("pilot/finish", { payload: { receipt: Schema.String }, success: Schema.String })

/**
 * With a key the engine re-runs a send whose process died; without one it refuses to.
 * Smithers' guidance today is no key for a write that has neither a key nor a lookup.
 */
const makeSend = ({ arm, provider }: ClientOptions) =>
  Action.make("pilot/send", {
    payload: {},
    success: Schema.String,
    error: Schema.Union([ProviderError, OutcomeUnknown]),
    tier: "irreversible",
    idempotencyKey: arm === "current" && provider === "opaque" ? undefined : "pilot/send/v1"
  })

export const makeFlow = (options: ClientOptions) =>
  Flow.make("pilot/approved-action", {
    payload: {},
    success: Schema.String,
    error: Schema.Union([ProviderError, OutcomeUnknown]),
    body: () =>
      Prepare.call({}).pipe(
        Node.andThen(makeSend(options).call({})),
        Node.bindPlanned((receipt) => Finish.call({ receipt }))
      )
  })

const makeImplementations = (options: ClientOptions) => {
  const request = (path: string, key?: string) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await fetch(`${options.url}/${path}`, {
          method: "POST",
          signal,
          headers: { "x-client": options.client, ...(key === undefined ? {} : { "idempotency-key": key }) }
        })
        if (!response.ok) throw new Error(`${path}: ${response.status}`)
        return await response.json() as { receipt: string | null }
      },
      catch: (cause) => new ProviderError({ message: String(cause) })
    })

  /** Tells the harness this process reached its crash point, then waits to be killed. */
  const crash = (boundary: Boundary) =>
    options.crashAt === boundary
      ? Effect.andThen(Effect.orDie(request(`crash/${boundary}`)), Effect.never)
      : Effect.void

  const perform = (key: string) =>
    Effect.gen(function*() {
      yield* crash("before-send")
      const { receipt } = yield* request("effect", key)
      yield* crash("reply-before-record")
      return receipt!
    })
  const find = (key: string) =>
    Effect.map(request("find", key), ({ receipt }) => Option.fromNullishOr(receipt))

  const evidence: Evidence<string, ProviderError, never> = options.provider === "enforces-key"
    ? { _tag: "EnforcesKey" }
    : options.provider === "lookup"
    ? { _tag: "Lookup", find, settlesWithinMs: options.settlesWithinMs }
    : { _tag: "None" }

  const send = (): Effect.Effect<string, ProviderError | OutcomeUnknown> => {
    if (options.arm === "candidate") return settledOnce("send", { perform, evidence })
    if (options.arm === "current" && options.provider !== "opaque") {
      return Action.once("send", Action.keyed({ find, perform }))
    }
    // The baseline: its own step, repeated with the same idempotency key.
    return Effect.flatMap(Action.effectKey("send"), perform)
  }

  return Layer.mergeAll(
    Prepare.toLayer(() => Effect.as(crash("before-dispatch"), "approved")),
    makeSend(options).toLayer(send),
    Finish.toLayer(({ receipt }) => Effect.as(crash("after-record"), receipt))
  )
}

export const makeHost = (options: ClientOptions, flow: ReturnType<typeof makeFlow>) =>
  NodeRuntime.layerHost(
    {
      filename: `${options.directory}/engine.sqlite`,
      workspaceRoot: options.directory,
      owner: { hostId: "pilot-host" },
      signals: []
    },
    Interpreter.layer(flow).pipe(
      Layer.provideMerge(makeImplementations(options)),
      Layer.provideMerge(Action.layerImplementations)
    )
  ).pipe(Layer.provideMerge(NodeCrypto.layer))
