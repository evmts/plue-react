import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

// Every research workflow is two durable steps: validate the supplied records,
// then decide from them. build.mjs inlines this factory into each download, so
// keep every helper inside it and out of the workflow's own names.
export function researchFlow<const Id extends string, Fields extends Schema.Struct.Fields>(
  id: Id,
  title: string,
  Data: Schema.Struct<Fields> & Schema.Codec<Schema.Struct.Type<Fields>, unknown>,
  evaluate: (data: Schema.Struct.Type<Fields>) => string
) {
  const Input = Schema.Struct({ input: Schema.String.check(Schema.isMaxLength(7000)) })
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 600)
  const parse = (input: string): unknown => {
    try {
      return JSON.parse(input)
    } catch {
      throw new Error("Enter valid JSON. Start from the example.")
    }
  }
  const Read = Action.make(`patterns/${id}/Read`, { payload: Input, success: Data, error: Schema.String })
  const Decide = Action.make(`patterns/${id}/Decide`, { payload: Data, success: Schema.String, error: Schema.String })
  // A decoded value is always a valid constructor input. TypeScript cannot
  // relate the two views while Fields is generic.
  type Decoded = Parameters<typeof Decide.call>[0]
  const flow = Flow.make(id, {
    payload: Input, success: Schema.String, error: Schema.String,
    body: Node.capture({ id, version: "research/1" }, input =>
      Node.bindPlanned(Read.call(input), Node.capture({ id, version: "research/decision/1" }, data => Decide.call(data as Decoded))))
  })
  const layer = Layer.merge(
    Read.toLayer(({ input }) => Effect.try({
      try: () => Schema.decodeUnknownSync(Data)(parse(input)),
      catch: message
    })),
    Decide.toLayer(data => Effect.try({ try: () => evaluate(data), catch: message }))
  )
  const trigger = Trigger.bind({ flow, title, on: On.manual() })
  const runtime = Interpreter.layerWithImplementations(flow, layer).pipe(
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
  )
  async function run(input: string, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const executionId = crypto.randomUUID()
    const payload = Schema.decodeUnknownSync(Input)({ input })
    const result = await Effect.runPromise(flow.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal })
    return { executionId, result }
  }
  return { flow, trigger, layer, run }
}
