import { FlowEngine } from "@smthrs/engine"
import { DurableDeferred, Flow, WaitFor, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Topic = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/))
const Request = Schema.Struct({
  text: Topic,
  delivery: Schema.optionalKey(Schema.Struct({
    executionId: Schema.String.check(Schema.isUUID()),
    digest: Schema.String,
    topic: Topic,
    message: Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(480))
  }))
})
export const WaitForSignal = Flow.make("wait-for-signal", {
  payload: { text: Topic }, success: Schema.Json, error: WaitFor.WaitForRequestInvalid,
  body: Node.capture({ version: "event/1" }, ({ text }) => WaitFor.action.call({ name: text }))
})
export const trigger = Trigger.bind({ flow: WaitForSignal, title: "Wait for signal", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(WaitForSignal, Layer.empty).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

// A wait can be reconstructed on a fresh host. The inbox owns durable delivery
// and deduplication. The engine always resolves its own named deferred.
export async function run(input: string, signal?: AbortSignal) {
  const { text, delivery } = Schema.decodeUnknownSync(Request)(JSON.parse(input))
  const executionId = delivery?.executionId ?? crypto.randomUUID()
  const gate = WaitFor.deferred(text)
  const token = DurableDeferred.tokenFromExecutionId(gate, { flow: WaitForSignal, executionId })
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  const digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("")
  if (delivery && (delivery.topic !== text || delivery.digest !== digest)) throw new Error("Unmatched signal.")
  const program = Effect.gen(function*() {
    yield* WaitForSignal.execute({ text }, { executionId, discard: true })
    const state = yield* WaitForSignal.poll(executionId).pipe(
      Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced(5) })
    )
    if (!Option.isSome(state) || state.value._tag !== "Suspended") return yield* Effect.die("No open wait.")
    if (!delivery) return { status: "pending", digest }
    yield* DurableDeferred.succeed(gate, { token, value: { topic: text, message: delivery.message } })
    return yield* WaitForSignal.execute({ text }, { executionId })
  })
  const output = await Effect.runPromise(program.pipe(Effect.provide(runtime), Effect.timeout(5000)), { signal })
  return { executionId, result: JSON.stringify(output, null, 2) }
}

export default WaitForSignal
