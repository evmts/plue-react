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
const Output = Schema.Struct({ branch: Schema.Literals([0, 1]), text: Schema.String })
export const Format = Action.make("examples/FormatDate", { payload: Input, success: Output })
export const Explain = Action.make("examples/ExplainDate", { payload: Input, success: Output })
const syntax = /^\d{4}-\d\d-\d\d$/
export const Branch = Flow.make("branch", {
  payload: Input, success: Output,
  body: Node.capture({ version: "date/1" }, payload => Node.branch(Node.succeed(payload), {
    if: Node.capture({ version: "calendar/1" }, ({ input }) => {
      if (!syntax.test(input) || input.startsWith("0000")) return false
      const date = new Date(input + "T00:00:00Z")
      return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === input
    }),
    then: value => Format.call(value),
    else: value => Explain.call(value)
  }))
})
const layer = Layer.merge(
  Format.toLayer(({ input }) => Effect.sync(() => ({
    branch: 0 as const,
    text: new Intl.DateTimeFormat("en-US", { timeZone: "UTC", dateStyle: "full" }).format(new Date(input))
  }))),
  Explain.toLayer(({ input }) => Effect.succeed({
    branch: 1 as const, text: syntax.test(input) ? "Enter a real calendar date in years 0001–9999." : "Use YYYY-MM-DD."
  }))
)
export const trigger = Trigger.bind({ flow: Branch, title: "Branch", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(Branch, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)({ input: input.trim() })
  const output = await Effect.runPromise(
    Branch.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result: output.text, branch: output.branch }
}

export default Branch
