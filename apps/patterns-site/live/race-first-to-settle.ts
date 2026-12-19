// Run the same lossless job three ways. The first settlement wins, even on failure.
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Input = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))
const Format = Schema.Literals(["gzip", "deflate", "deflate-raw"])
const Archive = Schema.Struct({ format: Format, bytes: Schema.Number, base64: Schema.String })
export const Compress = Action.make("examples/Compress", {
  payload: { input: Input, format: Format, limit: Schema.Number },
  success: Archive,
  error: Schema.String
})
export const Race = Flow.make("race-first-to-settle", {
  payload: { input: Input, limit: Schema.Number },
  success: Archive,
  error: Schema.String,
  body: Node.capture({ version: "web-compression/1" }, ({ input, limit }) =>
    Node.race({
      gzip: Compress.call({ input, limit, format: "gzip" }),
      deflate: Compress.call({ input, limit, format: "deflate" }),
      raw: Compress.call({ input, limit, format: "deflate-raw" })
    }))
})
export const trigger = Trigger.bind({ flow: Race, title: "Race (first to settle)", on: On.manual() })

type Status = "running" | "finished" | "failed" | "interrupted"
export const implementation = (states: Map<string, Status>) =>
  Compress.toLayer(({ input, format, limit }) => Effect.tryPromise({
    try: async signal => {
      states.set(format, "running")
      const stream = new Blob([input]).stream().pipeThrough(new CompressionStream(format), { signal })
      const bytes = new Uint8Array(await new Response(stream).arrayBuffer())
      if (bytes.length > limit) throw new Error("Output exceeds byte limit.")
      return { format, bytes: bytes.length, base64: btoa(String.fromCharCode(...bytes)) }
    },
    catch: () => `${format} compression failed or exceeded the byte limit.`
  }).pipe(
    Effect.tap(() => Effect.sync(() => states.set(format, "finished"))),
    Effect.tapError(() => Effect.sync(() => states.set(format, "failed"))),
    Effect.onInterrupt(() => Effect.sync(() => states.set(format, "interrupted")))
  ))

export async function run(input: string, signal?: AbortSignal, limit = 8192) {
  const executionId = crypto.randomUUID()
  const states = new Map<string, Status>()
  const runtime = Interpreter.layerWithImplementations(Race, implementation(states)).pipe(
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
  )
  const archive = await Effect.runPromise(
    Race.execute({ input, limit }, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  const lanes = ["gzip", "deflate", "deflate-raw"].map(format =>
    format === archive.format ? "Winner" : states.get(format) ?? "Not started")
  return {
    executionId,
    result: `${archive.format} · ${archive.bytes} bytes\n${archive.base64}`,
    lanes
  }
}

export default Race
