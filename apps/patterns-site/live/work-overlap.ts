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
const Scope = {
  id: Text, repo: Text, goal: Text, family: Schema.optional(Text), issue: Schema.optional(Text),
  files: Schema.optional(Schema.Array(Text)), contracts: Schema.optional(Schema.Array(Text))
}
const Data = Schema.Struct({
  current: Schema.Struct(Scope),
  work: Schema.Array(Schema.Struct({ ...Scope, owner: Text, stage: Schema.Literals(["planned", "active", "closed"]) })),
  seen: Schema.optional(Schema.Array(Schema.String)), incomplete: Schema.optional(Schema.Boolean)
})
const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ")
const intersection = (a: readonly string[] = [], b: readonly string[] = []) =>
  [...new Set(a.filter(x => b.includes(x)))].sort()
export function compare({ current: a, work, seen = [] }: typeof Data.Type) {
  const notices = new Map<string, string>()
  for (const b of work) {
    if (b.stage === "closed" || b.id === a.id || (a.family && a.family === b.family)) continue
    const same = normalize(a.repo) === normalize(b.repo)
    const duplicate = same && ((a.issue && a.issue === b.issue) || normalize(a.goal) === normalize(b.goal))
    const files = same ? intersection(a.files, b.files).filter(x => !/(^|\/)(pnpm-lock.yaml|package-lock.json|yarn.lock|bun.lock)$/.test(x)) : []
    const shared = intersection(a.contracts, b.contracts)
    const reason = duplicate ? "Duplicate goal" : files.length ? "Overlapping edits" : shared.length ? "Share context" : ""
    if (!reason) continue
    const key = JSON.stringify([a.id, b.id, b.owner, b.stage, b.repo, b.goal, reason, files, shared])
    if (!seen.includes(key)) notices.set(key, [reason, b.owner, b.stage, b.id, b.goal, ...files, ...shared].join(" · "))
  }
  return [...notices].map(([key, message]) => ({ key, message }))
}
export function evaluate(data: typeof Data.Type) {
  const notices = compare(data)
  return [data.incomplete ? "Partial coverage" : "Compared " + data.work.length + " supplied tasks",
    ...notices.map(n => n.message), notices.length ? "Notice keys: " + JSON.stringify(notices.map(n => n.key)) : "No new matches in these records."].join("\n")
}

const Input = Schema.Struct({ input: Schema.String.check(Schema.isMaxLength(7000)) })
const Read = Action.make("patterns/WorkOverlap/Read", { payload: Input, success: Data, error: Schema.String })
const Decide = Action.make("patterns/WorkOverlap/Decide", { payload: Data, success: Schema.String, error: Schema.String })
export const WorkOverlap = Flow.make("work-overlap", {
  payload: Input, success: Schema.String, error: Schema.String,
  body: Node.capture({ version: "work-overlap/1" }, input =>
    Node.bindPlanned(Read.call(input), Node.capture({ version: "work-overlap/decision/1" }, data => Decide.call(data))))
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
export const trigger = Trigger.bind({ flow: WorkOverlap, title: "Work overlap", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(WorkOverlap, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)({ input })
  const result = await Effect.runPromise(
    WorkOverlap.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result }
}
export default WorkOverlap
