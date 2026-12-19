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
export const Decode = Action.make("examples/DecodeComponent", {
  payload: Input, success: Schema.String, error: Schema.String
})
export const TryCatchFinally = Flow.make("try-catch-finally", {
  payload: Input, success: Schema.String,
  body: Node.capture({ version: "component/1" }, payload =>
    Node.catch(Decode.call(payload), { onFailure: original => Node.succeed(original) }))
})
export const trigger = Trigger.bind({ flow: TryCatchFinally, title: "Try / Catch / Finally", on: On.manual() })

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)({ input })
  const stream = new ReadableStream<string>({
    start(controller) {
      controller.enqueue(payload.input)
      controller.close()
    }
  })
  let releases = 0
  const program = Effect.acquireUseRelease(
    Effect.sync(() => stream.getReader()),
    reader => {
      const layer = Decode.toLayer(({ input }) => Effect.gen(function*() {
        const part = yield* Effect.promise(() => reader.read())
        if (part.done || part.value !== input) return yield* Effect.die("Unexpected stream contents")
        return yield* Effect.try({
          try: () => "Decoded · " + decodeURIComponent(part.value),
          catch: () => "Recovered · kept original: " + input
        })
      }))
      const runtime = Interpreter.layerWithImplementations(TryCatchFinally, layer).pipe(
        Layer.provideMerge(FlowEngine.layerMemory),
        Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
      )
      return TryCatchFinally.execute(payload, { executionId }).pipe(Effect.provide(runtime))
    },
    reader => Effect.sync(() => {
      reader.releaseLock()
      releases++
    })
  )
  const output = await Effect.runPromise(program, { signal })
  if (stream.locked || releases !== 1) throw new Error("Reader cleanup failed.")
  return { executionId, result: output + "\nReader released once" }
}

export default TryCatchFinally
