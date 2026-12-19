// Run with run(input) in a Web Crypto host, or provide the layer to your interpreter.
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))
export const Greet = Action.make("examples/Greet", {
  payload: { name: Name },
  success: Schema.String
})
export const SimpleWorkflow = Flow.make("simple-workflow", {
  payload: { input: Name },
  success: Schema.String,
  body: Node.capture({ version: "greet/1" }, ({ input }) => Greet.call({ name: input }))
})
export const trigger = Trigger.bind({ flow: SimpleWorkflow, title: "Simple workflow", on: On.manual() })
export const layer = Greet.toLayer(({ name }) => Effect.succeed(`Hello, ${name}.`))
const runtime = Interpreter.layerWithImplementations(SimpleWorkflow, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const name = Schema.decodeUnknownSync(Name)(input.trim())
  const result = await Effect.runPromise(
    SimpleWorkflow.execute({ input: name }, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result }
}

export default SimpleWorkflow
