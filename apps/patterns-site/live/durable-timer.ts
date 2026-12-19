import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter, Sleep } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"


const Input = Schema.Struct({
  until: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  message: Schema.String.check(Schema.isMaxLength(180), Schema.isPattern(/\S/))
})
const Fired = Schema.Struct({ firedAt: Schema.Int, message: Schema.String })
export const Remind = Action.make("examples/Remind", { payload: Input, success: Fired })
export const DurableTimer = Flow.make("durable-timer", {
  payload: Input, success: Fired, error: Sleep.SleepRequestInvalid,
  body: Node.capture({version: "remind/1"}, payload =>
    Sleep.action.call({ until: payload.until }).pipe(Node.andThen(Remind.call(payload))))
})
const layer = Layer.merge(Sleep.layer, Remind.toLayer(({ until, message }) => Effect.sync(() => {
  const firedAt = Date.now()
  if (firedAt < until) throw new Error("Timer woke early")
  return { firedAt, message }
})))
export const trigger = Trigger.bind({ flow: DurableTimer, title: "Durable timer", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(DurableTimer, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const raw = JSON.parse(input)
  const now = Date.now()
  const fresh = raw.seconds !== undefined
  if (fresh && (raw.until !== undefined || raw.executionId !== undefined)) throw new Error("Ambiguous timer")
  const executionId = fresh ? crypto.randomUUID() :
    Schema.decodeUnknownSync(Schema.String.check(Schema.isUUID()))(raw.executionId)
  const until = fresh ? now + 1000 * Schema.decodeUnknownSync(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86400 }))
  )(raw.seconds) : raw.until
  const payload = Schema.decodeUnknownSync(Input)({ until, message: raw.message })
  if (payload.until - now > 86400000) throw new Error("Timer exceeds one day")
  const output = await Effect.runPromise(
    DurableTimer.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result: output.message, timer: { until: payload.until, firedAt: output.firedAt } }
}
export default DurableTimer
