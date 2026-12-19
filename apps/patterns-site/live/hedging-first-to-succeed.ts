// Decode a Base64 archive without knowing which of three formats wrote it.
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Archive = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4608))
const Format = Schema.Literals(["gzip", "deflate", "deflate-raw"])
const Text = Schema.Struct({ format: Format, value: Schema.String })
export const Decode = Action.make("examples/DecodeArchive", {
  payload: { input: Archive, format: Format },
  success: Text,
  error: Schema.String
})
export const Hedge = Flow.make("hedging-first-to-succeed", {
  payload: { input: Archive },
  success: Text,
  error: Schema.String,
  body: Node.capture({ version: "decode/1" }, ({ input }) => Node.any({
    primary: Decode.call({ input, format: "gzip" }),
    backup: Decode.call({ input, format: "deflate" }),
    raw: Decode.call({ input, format: "deflate-raw" })
  }))
})
export const trigger = Trigger.bind({ flow: Hedge, title: "Hedging (first to succeed)", on: On.manual() })

async function decode(input: string, format: typeof Format.Type, signal: AbortSignal) {
  const bytes = Uint8Array.from(atob(input), ch => ch.charCodeAt(0))
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format), { signal })
  const reader = stream.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
  let count = 0
  let text = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      count += value.byteLength
      if (count > 3072) throw new Error("Archive too large.")
      text += decoder.decode(value, { stream: true })
    }
    return { format, value: text + decoder.decode() }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export const implementation = (states: Map<string, string>) =>
  Decode.toLayer(({ input, format }) => Effect.tryPromise({
    try: signal => decode(input, format, signal),
    catch: () => "No supported decoder recovered UTF-8 text within 3072 bytes."
  }).pipe(
    Effect.tap(() => Effect.sync(() => states.set(format, "finished"))),
    Effect.tapError(() => Effect.sync(() => states.set(format, "failed"))),
    Effect.onInterrupt(() => Effect.sync(() => states.set(format, "interrupted")))
  ))

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const states = new Map<string, string>()
  const runtime = Interpreter.layerWithImplementations(Hedge, implementation(states)).pipe(
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
  )
  const decoded = await Effect.runPromise(
    Hedge.execute({ input: input.trim() }, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return {
    executionId, result: decoded.value,
    lanes: ["gzip", "deflate", "deflate-raw"].map(format =>
      format === decoded.format ? "Winner" : states.get(format) ?? "Not started")
  }
}

export default Hedge
