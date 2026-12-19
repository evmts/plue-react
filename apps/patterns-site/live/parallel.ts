import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Text = Schema.String.check(Schema.isMaxLength(2048))
const Input = Schema.Struct({ A: Text, B: Text, C: Text })
const Reading = Schema.Struct({ hex: Schema.String, bytes: Schema.Number, start: Schema.Number, end: Schema.Number })
export const Hash = Action.make("examples/Hash", {
  payload: { key: Schema.Literals(["A", "B", "C"]), text: Text }, success: Reading
})
export const Parallel = Flow.make("parallel", {
  payload: Input, success: Schema.Struct({ A: Reading, B: Reading, C: Reading }),
  body: Node.capture({ version: "sha256/1" }, ({ A, B, C }) => Node.all({
    A: Hash.call({ key: "A", text: A }),
    B: Hash.call({ key: "B", text: B }),
    C: Hash.call({ key: "C", text: C })
  }))
})
const layer = Hash.toLayer(({ text }) => Effect.promise(async () => {
  const start = performance.now()
  const bytes = new TextEncoder().encode(text)
  const buffer = await crypto.subtle.digest("SHA-256", bytes)
  const hex = Array.from(new Uint8Array(buffer), byte => byte.toString(16).padStart(2, "0")).join("")
  return { start, end: performance.now(), hex, bytes: bytes.length }
}))
export const trigger = Trigger.bind({ flow: Parallel, title: "Parallel", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(Parallel, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)(JSON.parse(input))
  const zero = performance.now()
  const output = await Effect.runPromise(
    Parallel.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  const keys = ["A", "B", "C"] as const
  return {
    executionId,
    result: keys.map(key => key + "  " + output[key].hex).join("\n"),
    lanes: keys.map(key => {
      const { bytes, start, end } = output[key]
      return `${bytes} bytes · ${(start - zero).toFixed(2)}–${(end - zero).toFixed(2)} ms`
    })
  }
}

export default Parallel
