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
const Tags = Schema.NonEmptyArray(Schema.String)
export const Normalize = Action.make("examples/NormalizeTags", {
  payload: Input, success: Tags, error: Schema.String
})
export const Encode = Action.make("examples/EncodeQuery", {
  payload: { tags: Tags }, success: Schema.String
})
export const Sequence = Flow.make("sequence", {
  payload: Input, success: Schema.String, error: Schema.String,
  body: Node.capture({ version: "tags/1" }, payload =>
    Node.bindPlanned(Normalize.call(payload), Node.capture({ version: "query/1" }, tags => Encode.call({ tags }))))
})
export const layer = Layer.merge(
  Normalize.toLayer(({ input }) => {
    const [first, ...rest] = new Set(input.split(",").map(tag => tag.trim().toLowerCase()).filter(Boolean))
    return first ? Effect.succeed([first, ...rest] as const) : Effect.fail("Enter at least one tag.")
  }),
  Encode.toLayer(({ tags }) => Effect.sync(() => {
    const params = new URLSearchParams()
    for (const tag of tags) params.append("tag", tag)
    return "?" + params.toString()
  }))
)
export const trigger = Trigger.bind({ flow: Sequence, title: "Sequence", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(Sequence, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)({ input })
  const output = await Effect.runPromise(
    Sequence.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result: output }
}

export default Sequence
