import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Text = Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(400))
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1000000000 }))
const State = Schema.Literals(["active", "maintained", "dormant", "archived", "uncertain"])
const Data = Schema.Struct({
  days: Count, projects: Schema.NonEmptyArray(Schema.Struct({
    id: Text, repo: Text, owner: Schema.optional(Text), fork: Schema.optional(Schema.Boolean),
    archived: Schema.optional(Schema.Boolean), supported: Schema.optional(Schema.Boolean),
    humanDays: Schema.optional(Count), previous: Schema.optional(State), override: Schema.optional(State)
  }))
})
export function classify(data: typeof Data.Type) {
  if (!data.days || new Set(data.projects.map(p => p.id)).size !== data.projects.length) throw Error("Use a positive window and unique repository IDs.")
  return data.projects.map(p => {
    const decision = p.archived && p.override && p.override !== "archived" ? ["uncertain", "archive conflicts with override"]
      : p.archived ? ["archived", "archived upstream"]
      : p.override ? [p.override, "explicit decision"]
      : p.humanDays !== undefined && p.humanDays <= data.days ? ["active", p.humanDays + " days since human activity"]
      : p.supported ? ["maintained", "support obligation"]
      : p.humanDays === undefined || p.supported === undefined ? ["uncertain", "need activity and support evidence"]
      : ["dormant", "outside " + data.days + " days with no support obligation"]
    return { id: p.id, repo: p.repo, owner: p.owner ?? "unassigned", fork: p.fork,
      state: decision[0], reason: decision[1], changed: p.previous !== undefined && p.previous !== decision[0] }
  })
}
export function evaluate(data: typeof Data.Type) {
  return classify(data).map(p => [p.changed ? "Changed" : "", p.repo, p.id, p.state, p.owner, p.fork ? "fork" : "", p.reason].filter(Boolean).join(" · ")).join("\n")
}

const Input = Schema.Struct({ input: Schema.String.check(Schema.isMaxLength(7000)) })
const Read = Action.make("patterns/ActiveProjects/Read", { payload: Input, success: Data, error: Schema.String })
const Decide = Action.make("patterns/ActiveProjects/Decide", { payload: Data, success: Schema.String, error: Schema.String })
export const ActiveProjects = Flow.make("active-projects", {
  payload: Input, success: Schema.String, error: Schema.String,
  body: Node.capture({ version: "active-projects/1" }, input =>
    Node.bindPlanned(Read.call(input), Node.capture({ version: "active-projects/decision/1" }, data => Decide.call(data))))
})
export const layer = Layer.merge(
  Read.toLayer(({ input }) => Effect.try({
    try: () => Schema.decodeUnknownSync(Data)(JSON.parse(input)),
    catch: () => "Use the example JSON shape with all required fields."
  })),
  Decide.toLayer(data => Effect.try({
    try: () => evaluate(data),
    catch: error => error instanceof Error ? error.message : "Invalid evidence."
  }))
)
export const trigger = Trigger.bind({ flow: ActiveProjects, title: "Classify active projects", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(ActiveProjects, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)({ input })
  const result = await Effect.runPromise(
    ActiveProjects.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result }
}
export default ActiveProjects
