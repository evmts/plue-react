/**
 * The worker process `43-refund-after-crash.ts` kills.
 *
 * A scripted agent names the reason for a refund, then `IssueRefund` asks a
 * payment provider over HTTP to make it. The amount comes from the ticket, never
 * from the model.
 *
 * Usage: `node 43-refund-worker.ts <sqlite file> <provider url> <ticket id>`. It
 * prints `agent-called` for each model call and `refunded <json>` when the run
 * settles. A failed run prints its cause to stderr and exits with status 1.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as Agent from "@smthrs/agent/Agent"
import * as AgentAction from "@smthrs/agent/AgentAction"
import * as Budget from "@smthrs/agent/Budget"
import * as QuotaPolicy from "@smthrs/agent/QuotaPolicy"
import * as ScriptedJudge from "@smthrs/agent/ScriptedJudge"
import * as Seat from "@smthrs/agent/Seat"
import * as SeatResolver from "@smthrs/agent/SeatResolver"
import { Action, Flow, Interpreter, RetryPolicy } from "@smthrs/flow"
import * as Model from "@smthrs/model/Model"
import * as ModelEvent from "@smthrs/model/ModelEvent"
import { Node } from "@smthrs/plan"
import { TestNodeRuntime } from "@smthrs/platform-node"
import * as Registry from "@smthrs/registry/Registry"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"

const [filename, providerUrl, ticketId] = process.argv.slice(2)
if (filename === undefined || providerUrl === undefined || ticketId === undefined) {
  throw new Error("usage: 43-refund-worker.ts <sqlite file> <provider url> <ticket id>")
}

const Reason = Schema.Struct({ reason: Schema.Literals(["damaged", "late", "other"]) })

const Refund = Schema.Struct({
  id: Schema.String,
  orderId: Schema.String,
  amountCents: Schema.Number,
  reason: Schema.String
})

/** The provider could not be reached, or answered with something other than a refund. */
class ProviderUnavailable extends Schema.TaggedError<ProviderUnavailable>()("examples/ProviderUnavailable", {
  detail: Schema.String
}) {}

/** The agent step. Its answer is recorded, so a restarted worker does not ask again. */
const Classify = AgentAction.make("examples/ClassifyRefund", {
  payload: { message: Schema.String },
  output: Reason,
  seat: "anthropic:claude-sonnet-4-5",
  system: ["You label refund requests with one reason."],
  prompt: ({ message }) => `Label this refund request:\n${message}`
})

/**
 * The write that must happen once.
 *
 * `irreversible` says there is no undo. `idempotencyKey` says a repeat is safe,
 * which lets a new worker re-run an attempt whose worker died. `Action.once`
 * below is what makes that true.
 */
const IssueRefund = Action.make("examples/IssueRefund", {
  payload: { orderId: Schema.String, amountCents: Schema.Number, reason: Schema.String },
  success: Refund,
  error: ProviderUnavailable,
  tier: "irreversible",
  idempotencyKey: ({ orderId }) => `examples/refund/${orderId}`,
  retryPolicy: RetryPolicy.make({ initialMs: 50, factor: 2, maxMs: 1_000, maxAttempts: 5 })
})

const RefundTicket = Flow.make("examples/RefundTicket", {
  payload: { orderId: Schema.String, amountCents: Schema.Number, message: Schema.String },
  success: Refund,
  error: Schema.Union([AgentAction.AgentFailure, ProviderUnavailable]),
  body: ({ amountCents, message, orderId }) =>
    Classify.call({ message }).pipe(
      Node.bindPlanned(Node.capture(
        { amountCents, orderId },
        function({ reason }) {
          return IssueRefund.call({ orderId: this.orderId, amountCents: this.amountCents, reason })
        }
      ))
    )
})

const unavailable = (cause: unknown) => new ProviderUnavailable({ detail: String(cause) })

/**
 * `perform` stores a key on the refund and `find` looks it up. `Action.once`
 * derives that key from the execution and the dispatch. Only a 404 means "not made": any other answer
 * fails the lookup, so an outage is retried instead of paid for twice.
 */
const issueRefund = IssueRefund.toLayer((refund) =>
  Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    const decode = Schema.decodeUnknownEffect(Refund)
    return yield* Action.once(
      "refund",
      Action.keyed({
        find: (key) =>
          Effect.gen(function*() {
            const response = yield* client.get(`${providerUrl}/refunds/${key}`)
            if (response.status === 404) return Option.none()
            if (response.status !== 200) return yield* Effect.fail(`lookup answered ${response.status}`)
            return Option.some(yield* decode(yield* response.json))
          }).pipe(Effect.mapError(unavailable)),
        perform: (key) =>
          Effect.gen(function*() {
            const response = yield* client.execute(
              HttpClientRequest.post(`${providerUrl}/refunds`).pipe(
                HttpClientRequest.bodyJsonUnsafe({ ...refund, reference: key })
              )
            )
            if (response.status !== 201) return yield* Effect.fail(`refund answered ${response.status}`)
            return yield* decode(yield* response.json)
          }).pipe(Effect.mapError(unavailable))
      })
    )
  })
).pipe(Layer.provide(FetchHttpClient.layer))

/** A local stand-in for a model: it labels by keyword and reports every call. */
const scripted = Model.make({
  stream: (request) =>
    Stream.suspend(() => {
      process.stdout.write("agent-called\n")
      const asked = [
        ...request.system.map((part) => part.text),
        ...request.messages.flatMap((message) =>
          message.content.flatMap((part) => part.type === "text" ? [part.text] : [])
        )
      ].join("\n")
      const reason = asked.includes("cracked") ? "damaged" : asked.includes("two weeks") ? "late" : "other"
      return Stream.fromIterable([
        ModelEvent.ModelEvent.TextStart({ type: "text-start", id: "cell" }),
        ModelEvent.ModelEvent.TextDelta({
          type: "text-delta",
          id: "cell",
          text: `\`\`\`cell\nctx.done(${JSON.stringify({ reason })})\n\`\`\``
        }),
        ModelEvent.ModelEvent.TextEnd({ type: "text-end", id: "cell" }),
        ModelEvent.ModelEvent.Settle({ type: "settle", stopReason: "stop" })
      ])
    })
})

/** Swap this resolver for a provider-backed one to run the step on a real model. */
const seats = SeatResolver.layer({
  resolve: (id) =>
    Effect.succeed(Seat.make({
      id,
      modelId: Seat.modelIdOf(id),
      model: scripted,
      route: {
        prepare: () =>
          Effect.succeed({
            routeId: "examples",
            protocolId: "examples",
            method: "POST",
            url: "https://example.invalid/v1/messages",
            publicHeaders: {},
            body: new TextEncoder().encode("{}"),
            bodyText: "{}"
          })
      },
      contextWindowTokens: 200_000
    }))
})

const host = AgentAction.layerHost({
  registry: Registry.makeNoop({
    list: () => Effect.succeed([]),
    visible: () => Effect.succeed([]),
    getOption: () => Effect.succeed(Option.none())
  }),
  limits: { calls: 8 },
  capabilityEnvelope: [],
  maxFrames: 4
})

const worker = Layer.mergeAll(Classify.layer, issueRefund, Interpreter.layer(RefundTicket)).pipe(
  Layer.provideMerge(Layer.mergeAll(host, seats, Agent.layer)),
  Layer.provideMerge(Layer.mergeAll(QuotaPolicy.layerDefault(), Budget.layer({ tokens: { max: 10_000 } }))),
  Layer.provideMerge(Agent.layerDefaults),
  Layer.provideMerge(ScriptedJudge.layer),
  Layer.provideMerge(Action.layerImplementations),
  Layer.provideMerge(TestNodeRuntime.durableEngine(filename, "refund-worker")),
  Layer.provideMerge(NodeCrypto.layer)
)

/** Two real requests for the same amount: only the ticket tells them apart. */
const tickets: Record<string, { readonly orderId: string; readonly amountCents: number; readonly message: string }> = {
  "ticket-1": { orderId: "order-1001", amountCents: 4_200, message: "The mug arrived cracked." },
  "ticket-2": { orderId: "order-1002", amountCents: 4_200, message: "My parcel took two weeks." }
}

const ticket = tickets[ticketId]
if (ticket === undefined) throw new Error(`unknown ticket: ${ticketId}`)

const exit = await Effect.runPromiseExit(
  // The ticket id is the execution id, so running the same command again resumes the run.
  RefundTicket.execute(ticket, { executionId: ticketId }).pipe(
    Effect.provide(worker),
    // stdout is the protocol the parent reads.
    Effect.provideService(References.MinimumLogLevel, "Warning"),
    Effect.scoped
  )
)

if (Exit.isSuccess(exit)) {
  process.stdout.write(`refunded ${JSON.stringify(exit.value)}\n`)
} else {
  process.stderr.write(`${Cause.pretty(exit.cause)}\n`)
  process.exitCode = 1
}
