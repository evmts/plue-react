import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Input = Schema.Struct({ input: Schema.String.check(Schema.isMaxLength(32)) })
const Byte = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 }))
export const RGB = Schema.Struct({ red: Byte, green: Byte, blue: Byte })
export const DecodeColor = Action.make("examples/DecodeColor", {
  payload: Input, success: RGB, error: Schema.String
})
export const SerializeColor = Action.make("examples/SerializeColor", {
  payload: RGB, success: Schema.String
})
export const Task = Flow.make("task", {
  payload: Input, success: Schema.String, error: Schema.String,
  body: Node.capture({ version: "color/1" }, payload => Node.bindPlanned(
    DecodeColor.call(payload), Node.capture({ version: "rgb/1" }, color => SerializeColor.call(color))
  ))
})
const layer = Layer.merge(
  DecodeColor.toLayer(({ input }) => {
    if (!/^#[0-9a-f]{6}$/i.test(input)) return Effect.fail("Enter # and six hexadecimal digits.")
    const byte = (offset: number) => Number.parseInt(input.slice(offset, offset + 2), 16)
    return Effect.succeed({ red: byte(1), green: byte(3), blue: byte(5) })
  }),
  SerializeColor.toLayer(rgb => Effect.succeed(JSON.stringify(rgb)))
)
export const trigger = Trigger.bind({ flow: Task, title: "Task", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(Task, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)({ input: input.trim() })
  const output = await Effect.runPromise(
    Task.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result: output }
}

export default Task
