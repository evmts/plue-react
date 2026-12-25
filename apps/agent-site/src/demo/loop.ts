import { Agent, AgentAction, Budget, EventSink, QuotaPolicy } from "@smthrs/agent"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Evaluator } from "@smthrs/model"
import { Registry } from "@smthrs/registry"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import type { FailureCode, RunEvent } from "../contract.ts"
import { DEMO_CELL_LIMITS } from "../limits.ts"
import { type ExampleId, requested } from "./examples.ts"
import { tools } from "./files.ts"
import type { Start } from "./protocol.ts"
import { layerSeats, seat } from "./script.ts"

const payload = { prompt: Schema.String }

const Order = Schema.Struct({
  customer: Schema.String,
  items: Schema.Array(Schema.Struct({ name: Schema.String, quantity: Schema.Int }))
})

const Found = Schema.Struct({ answer: Schema.String, file: Schema.String })

const TakeOrder = AgentAction.make("demo/TakeOrder", { payload, output: Order, seat, prompt: ({ prompt }) => prompt })
const LookUp = AgentAction.make("demo/LookUp", { payload, output: Found, seat, prompt: ({ prompt }) => prompt })

const OrderFlow = Flow.make("demo/Order", {
  payload,
  success: Order,
  error: AgentAction.AgentFailure,
  body: ({ prompt }) => TakeOrder.call({ prompt })
})
const LookUpFlow = Flow.make("demo/LookUpFlow", {
  payload,
  success: Found,
  error: AgentAction.AgentFailure,
  body: ({ prompt }) => LookUp.call({ prompt })
})

/** Runs `prompt` and answers with the typed result as JSON. The engine lives for one run, so one name will do. */
const execute = (example: ExampleId, prompt: string) =>
  Effect.gen(function*() {
    const execution = { executionId: "demo" }
    return JSON.stringify(
      example === "typed-answer"
        ? yield* OrderFlow.execute({ prompt }, execution)
        : yield* LookUpFlow.execute({ prompt }, execution)
    )
  })

/** The production loop on the memory engine. Only the seat is scripted; what it runs in comes from the caller. */
const layer = (example: ExampleId, steps: number, emit: EventSink.Service["emit"]) =>
  Layer.mergeAll(TakeOrder.layer, LookUp.layer, Interpreter.layer(OrderFlow), Interpreter.layer(LookUpFlow)).pipe(
    Layer.provideMerge(Layer.mergeAll(
      AgentAction.layerHost({
        registry: Registry.makeNoop(),
        flows: [tools],
        capabilityEnvelope: [],
        limits: DEMO_CELL_LIMITS,
        // One more than a run may take: opening it is what ends the run with `limit_steps`.
        maxFrames: steps + 1
      }),
      layerSeats(example),
      EventSink.layer({ emit }),
      Agent.layer
    )),
    Layer.provideMerge(Layer.mergeAll(
      // The script never refuses for quota, so there is no refusal to wait out.
      QuotaPolicy.layerUnclassified(),
      // The script spends nothing. A seat that did would be stopped after its first call.
      Budget.layer({ tokens: { max: 1, onExceeded: "fail" } }),
      // No example arms a check that asks a judge.
      Evaluator.layerUnavailable()
    )),
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
  )

/**
 * Runs one example through the agent loop, and says what the loop reports:
 * the model's text, each tool call and its result, then one ending.
 */
export const run = (
  { request, steps }: Start
): Stream.Stream<RunEvent, never, Layer.Success<typeof Agent.layerDefaults>> =>
  Stream.callback((queue) =>
    Effect.gen(function*() {
      const { id } = request
      const end = (event: RunEvent) => {
        Queue.offerUnsafe(queue, event)
        Queue.endUnsafe(queue)
      }
      const fail = (code: FailureCode) => end({ type: "failed", id, code, retryable: false })

      const example = requested(request)
      if (example === undefined) return fail("unavailable")

      let turns = 0
      const calls = new Map<string, string>()
      const emit: EventSink.Service["emit"] = (event) =>
        Effect.sync(() => {
          switch (event._tag) {
            case "turn-opened":
              if (++turns > steps) fail("limit_steps")
              return
            case "model-delta":
              if (event.delta.type === "text-delta") {
                Queue.offerUnsafe(queue, { type: "text", id, text: event.delta.text })
              }
              return
            case "cell-call-started": {
              const { flowName: name, identity, input } = event.call
              const call = `call-${calls.size + 1}`
              calls.set(JSON.stringify(identity), call)
              Queue.offerUnsafe(queue, { type: "call", id, call, name, input: JSON.stringify(input) })
              return
            }
            case "cell-call-settled": {
              const { message, outcome, value } = event.result
              const ok = outcome === "success"
              Queue.offerUnsafe(queue, {
                type: "result",
                id,
                call: calls.get(JSON.stringify(event.identity))!,
                ok,
                output: ok ? JSON.stringify(value) : message ?? ""
              })
            }
          }
        })

      const sandbox = yield* Effect.context<Layer.Success<typeof Agent.layerDefaults>>()
      yield* execute(example.id, example.prompt).pipe(
        Effect.provide(Layer.provide(layer(example.id, steps, emit), Layer.succeedContext(sandbox))),
        Effect.matchCause({
          onSuccess: (output) => end({ type: "done", id, output }),
          onFailure: () => fail("agent_failed")
        })
      )
    })
  )
