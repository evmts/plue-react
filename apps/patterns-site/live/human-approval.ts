import { FlowEngine } from "@smthrs/engine"
import { DurableDeferred, Flow, HumanTask, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Note = Schema.String.check(Schema.isMaxLength(480), Schema.isPattern(/\S/))
const Request = Schema.Struct({
  text: Note,
  decision: Schema.optionalKey(Schema.Struct({
    executionId: Schema.String.check(Schema.isUUID()),
    digest: Schema.String,
    approved: Schema.Boolean,
    comment: Schema.String.check(Schema.isMaxLength(128))
  }))
})
export const HumanApproval = Flow.make("human-approval", {
  payload: { text: Note }, success: Schema.Json, error: HumanTask.HumanTaskFailed,
  body: Node.capture({ version: "save-note/1" }, ({ text }) =>
    HumanTask.action.call({ name: "save-note", kind: "confirm", prompt: text, maxAttempts: 1 }))
})
export const trigger = Trigger.bind({ flow: HumanApproval, title: "Human approval", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(HumanApproval, Layer.empty).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

// The browser keeps the proposal across restarts. Replaying this one pure question
// avoids keeping a Cloud process or bearer token alive while a human deliberates.
export async function run(input: string, signal?: AbortSignal) {
  const { text, decision } = Schema.decodeUnknownSync(Request)(JSON.parse(input))
  const executionId = decision?.executionId ?? crypto.randomUUID()
  const bytes = new TextEncoder().encode(JSON.stringify(["save-note/1", executionId, text]))
  const hash = await crypto.subtle.digest("SHA-256", bytes)
  const digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("")
  if (decision && decision.digest !== digest) throw new Error("This decision belongs to a different proposal.")
  const program = Effect.gen(function*() {
    yield* HumanApproval.execute({ text }, { executionId, discard: true })
    const state = yield* HumanApproval.poll(executionId).pipe(
      Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced(5) })
    )
    if (!Option.isSome(state) || state.value._tag !== "Suspended") {
      return yield* Effect.die("The review did not suspend.")
    }
    if (!decision) return { status: "pending", digest }
    const token = DurableDeferred.tokenFromExecutionId(HumanTask.deferred("save-note", 1), {
      flow: HumanApproval, executionId
    })
    yield* HumanTask.answer({ token, value: decision.approved })
    const approved = yield* HumanApproval.execute({ text }, { executionId })
    if (approved !== decision.approved) return yield* Effect.die("Unexpected confirmation.")
    return { status: approved ? "approved" : "denied", digest, comment: decision.comment }
  })
  const outcome = await Effect.runPromise(program.pipe(Effect.provide(runtime), Effect.timeout(5000)), { signal })
  return { executionId, result: JSON.stringify(outcome) }
}

export default HumanApproval
