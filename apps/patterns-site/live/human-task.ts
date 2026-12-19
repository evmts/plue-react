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

const Issue = Schema.String.check(Schema.isMaxLength(480), Schema.isPattern(/\S/))
const priorities = ["low", "normal", "high"] as const
export const taskSchema = {
  type: "object",
  properties: {
    owner: { type: "string" },
    priority: { type: "string", enum: [...priorities] },
    hours: { type: "integer" }
  },
  required: ["owner", "priority", "hours"]
}
const Answer = Schema.Struct({
  owner: Schema.String.check(Schema.isMaxLength(60), Schema.isPattern(/\S/)),
  priority: Schema.Literals(priorities),
  hours: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 40 }))
})
const TaskRequest = Schema.Struct({
  text: Issue,
  submission: Schema.optionalKey(Schema.Struct({
    executionId: Schema.String.check(Schema.isUUID()),
    digest: Schema.String,
    answer: Schema.Json
  }))
})

export function validateTriage(value: unknown) {
  const complaint = HumanTask.validate(value, { kind: "json", schema: taskSchema })
  if (complaint) throw new Error(complaint)
  if (!value || typeof value !== "object" || Object.keys(value).length !== 3) {
    throw new Error("Use exactly owner, priority and hours.")
  }
  if (!Schema.is(Answer)(value)) throw new Error("Enter an owner (1–60 characters) and 1–40 whole hours.")
  return value
}

export const Triage = Flow.make("human-task", {
  payload: { text: Issue }, success: Answer, error: HumanTask.HumanTaskFailed,
  body: Node.capture({ version: "triage/1" }, ({ text }) =>
    HumanTask.action.call({ name: "triage", kind: "json", prompt: text, schema: taskSchema, maxAttempts: 1 })
      .pipe(HumanTask.decode(Answer, { version: "triage/1" })))
})
export const trigger = Trigger.bind({ flow: Triage, title: "Human task", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(Triage, Layer.empty).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const { text, submission } = Schema.decodeUnknownSync(TaskRequest)(JSON.parse(input))
  const executionId = submission?.executionId ?? crypto.randomUUID()
  const bytes = new TextEncoder().encode(JSON.stringify(["triage/1", executionId, text, taskSchema]))
  const hash = await crypto.subtle.digest("SHA-256", bytes)
  const digest = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("")
  if (submission && submission.digest !== digest) throw new Error("This answer belongs to a different task.")
  const program = Effect.gen(function*() {
    yield* Triage.execute({ text }, { executionId, discard: true })
    const state = yield* Triage.poll(executionId).pipe(
      Effect.repeat({ until: Option.isSome, schedule: Schedule.spaced(5) })
    )
    if (!Option.isSome(state) || state.value._tag !== "Suspended") return yield* Effect.die("Task did not pause.")
    if (!submission) return { status: "pending", digest, schema: taskSchema }
    const token = DurableDeferred.tokenFromExecutionId(HumanTask.deferred("triage", 1), { flow: Triage, executionId })
    const value = validateTriage(submission.answer)
    yield* HumanTask.answer({ token, value })
    const answer = yield* Triage.execute({ text }, { executionId })
    return { issue: text, ...answer }
  })
  const output = await Effect.runPromise(program.pipe(Effect.provide(runtime), Effect.timeout(5000)), { signal })
  return { executionId, result: JSON.stringify(output, null, 2) }
}

export default Triage
