import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Sidecar from "@smthrs/patterns/Sidecar"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Text = Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(400))
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000000000 }))
const Lane = Schema.Struct({ name: Text, operation: Schema.Literals(["trim", "tags", "lower", "recorded"]),
  input: Schema.optional(Schema.String), output: Schema.optional(Schema.String),
  tokens: Schema.optional(Count), milliseconds: Schema.optional(Count) })
const Data = Schema.Struct({ input: Schema.String, expected: Schema.String, primary: Lane, shadow: Lane })
function lane(spec: typeof Lane.Type, input: string) {
  switch (spec.operation) {
    case "trim": return input.trim()
    case "lower": return input.trim().toLowerCase()
    case "tags": return [...new Set(input.split(",").map(s => s.trim()).filter(Boolean))].sort().join(",")
    case "recorded":
      if (spec.input !== input || spec.output === undefined) throw Error("Missing or mismatched recorded input.")
      return spec.output
  }
}
export function compare(data: typeof Data.Type) {
  return Sidecar.run(data.input, {
    primary: input => Effect.try({ try: () => lane(data.primary, input), catch: () => "Primary failed" }),
    shadow: input => Effect.try({ try: () => lane(data.shadow, input), catch: () => "Shadow failed" }),
    score: ({ primary, shadow }) => Effect.succeed({ primary: Number(primary === data.expected), shadow: Number(shadow === data.expected) })
  })
}
export function evaluate(data: typeof Data.Type) {
  return compare(data).pipe(Effect.map(pair => {
    const describe = (spec: typeof Lane.Type) => [spec.name, spec.tokens === undefined ? "" : spec.tokens + " tokens",
      spec.milliseconds === undefined ? "" : spec.milliseconds + " ms"].filter(Boolean).join(" · ")
    return ["Primary retained: " + JSON.stringify(pair.primary), describe(data.primary),
      pair.shadow.quarantined ? "Shadow quarantined · no score" : "Shadow: " + JSON.stringify(pair.shadow.value),
      describe(data.shadow), pair.delta ? "Exact match · primary " + pair.delta.primary + " · shadow " + pair.delta.shadow +
        " · difference " + pair.delta.difference : "No comparison"].join("\n")
  }), Effect.mapError(() => "Primary result unavailable. Check the input and scoring pair."))
}

const Input = Schema.Struct({ input: Schema.String.check(Schema.isMaxLength(7000)) })
const Read = Action.make("patterns/SidecarShadow/Read", { payload: Input, success: Data, error: Schema.String })
const Decide = Action.make("patterns/SidecarShadow/Decide", { payload: Data, success: Schema.String, error: Schema.String })
export const SidecarShadow = Flow.make("sidecar-shadow", {
  payload: Input, success: Schema.String, error: Schema.String,
  body: Node.capture({ version: "sidecar-shadow/1" }, input =>
    Node.bindPlanned(Read.call(input), Node.capture({ version: "sidecar-shadow/decision/1" }, data => Decide.call(data))))
})
export const layer = Layer.merge(
  Read.toLayer(({ input }) => Effect.try({
    try: () => Schema.decodeUnknownSync(Data)(JSON.parse(input)),
    catch: () => "Use the example JSON shape with all required fields."
  })),
  Decide.toLayer(evaluate)
)
export const trigger = Trigger.bind({ flow: SidecarShadow, title: "Sidecar shadow", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(SidecarShadow, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)({ input })
  const result = await Effect.runPromise(
    SidecarShadow.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result, lanes: ["Primary retained", result.endsWith("\nNo comparison") ? "failed" : "Compared"] }
}
export default SidecarShadow
