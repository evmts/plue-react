import { Action, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CloudflareRuntime, ObjectDatabase } from "@smthrs/platform-cloudflare"
import * as Channels from "@smthrs/notifications/Channels"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"

export interface Mail {
  ALERT_EMAIL_API_KEY?: string
  ALERT_EMAIL_FROM?: string
  ALERT_EMAIL_TO?: string
}

export function deliver(env: Mail, message: Channels.Message) {
  const to = env.ALERT_EMAIL_TO
  const from = env.ALERT_EMAIL_FROM
  const key = env.ALERT_EMAIL_API_KEY
  if (!to || !from || !key) return Promise.resolve("unconfigured")
  return Effect.runPromise(
    Effect.gen(function* () {
      const channel = yield* Channels.Channels
      return yield* channel
        .send({ _tag: "email", to: [to] }, message)
        .pipe(
          Effect.match({
            onFailure: (error) => {
              // Never log the destination, provider response or message.
              const code = error.reason === "invalid_message" ? "invalid_message" : error.code
              console.warn("ci.observe.refusal", { code, httpStatus: error.status ?? null })
              return code
            },
            onSuccess: (receipt) => (receipt.providerId ? { providerId: receipt.providerId } : "unknown")
          })
        )
    }).pipe(Effect.provide(Channels.layer({ email: { from, apiKey: Redacted.make(key) } })))
  )
}

const phase = Schema.Literals(["intake", "releases", "health", "digest", "delivery"])
const Run = Action.make("ci-observe/Measure", {
  implementationVersion: "v1",
  payload: { phase, at: Schema.Number },
  success: Schema.String
})
const Observe = Flow.make("ci-observe/Observe", {
  modelInvocable: false,
  payload: { at: Schema.Number },
  success: Schema.String,
  body: Node.capture({ version: "v1", action: Run.name }, ({ at }) =>
    Run.call({ phase: "intake", at }).pipe(
      Node.andThen(Run.call({ phase: "releases", at })),
      Node.andThen(Run.call({ phase: "health", at })),
      Node.andThen(Run.call({ phase: "digest", at })),
      Node.andThen(Run.call({ phase: "delivery", at }))
    )
  )
})

// Only time and closed phase/status codes reach the durable flow journal.
// Provider credentials, inbox messages and user reports never enter the plan.
export function observe(
  storage: ObjectDatabase.Storage,
  hostId: string,
  at: number,
  run: (step: typeof phase.Type, at: number) => Promise<string>
) {
  const executionId = "ci-observe-" + at
  const registration = Interpreter.layerWithImplementations(
    Observe,
    Run.toLayer(({ phase, at }) => Effect.promise(() => run(phase, at)), { implementationVersion: "v1" })
  ).pipe(Layer.provideMerge(Action.layerImplementations))
  const runtime = CloudflareRuntime.layer(
    {
      hostId,
      executionId,
      flow: "ci-observe/Observe",
      retention: { olderThanMs: 7 * 86400000, limit: 4 }
    },
    registration
  ).pipe(Layer.provide(ObjectDatabase.layer(storage)), Layer.orDie)
  return Effect.runPromise(
    Effect.flatMap(FlowRuntime.FlowRuntime, (engine) => engine.execute(Observe, { executionId, payload: { at } })).pipe(
      Effect.provide(runtime),
      Effect.scoped,
      Effect.orDie
    )
  )
}
