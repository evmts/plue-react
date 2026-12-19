import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Input = Schema.Struct({ input: Schema.String.check(Schema.isMaxLength(2048)) })
export const Measure = Action.make("examples/Measure", { payload: Input, success: Schema.Int })
export const Inspect = Action.make("examples/InspectJson", { payload: Input, success: Schema.String, error: Schema.String })
export const OptionalStep = Flow.make("optional-step", {
  payload: Input, success: Schema.Struct({ bytes: Schema.Int, note: Schema.String }),
  body: Node.capture({ version: "inspect/1" }, payload => Node.all({
    bytes: Measure.call(payload),
    note: Node.catch(Inspect.call(payload), { onFailure: error => Node.succeed(error) })
  }))
})
const layer = Layer.merge(
  Measure.toLayer(({ input }) => Effect.succeed(new TextEncoder().encode(input).length)),
  Inspect.toLayer(({ input }) => Effect.try({
    try: () => {
      const value: unknown = JSON.parse(input)
      if (value === null) return "JSON null"
      if (Array.isArray(value)) return "JSON array · " + value.length + (value.length === 1 ? " item" : " items")
      if (typeof value !== "object") return "JSON " + typeof value
      const count = Object.keys(value).length
      return "JSON object · " + count + (count === 1 ? " key" : " keys")
    },
    catch: () => "Optional analysis unavailable · invalid JSON"
  }))
)
export const trigger = Trigger.bind({ flow: OptionalStep, title: "Optional step", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(OptionalStep, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)({ input })
  const output = await Effect.runPromise(
    OptionalStep.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result: output.bytes + (output.bytes === 1 ? " UTF-8 byte\n" : " UTF-8 bytes\n") + output.note }
}

export default OptionalStep
