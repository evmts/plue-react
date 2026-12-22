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
const Check = Schema.Struct({
  name: Text, revision: Text, state: Schema.Literals(["passed", "failed", "pending", "skipped", "cancelled"]),
  owner: Schema.optional(Text), detail: Schema.optional(Text), url: Schema.optional(Text)
})
const Data = Schema.Struct({
  revision: Text, audience: Schema.Literals(["self-hosted", "public", "cloud", "paid"]),
  checks: Schema.Array(Check), required: Schema.optional(Schema.Array(Text)),
  benchmark: Schema.optional(Schema.Struct({ revision: Text, faster: Count, total: Count }))
})
export function assess(data: typeof Data.Type) {
  const { revision, audience, checks, benchmark } = data
  const required = new Set(["ci", "install", "replay", ...(data.required ?? [])])
  if (audience === "cloud" || audience === "paid") {
    required.add("isolation")
    required.add("provisioning")
  }
  if (audience === "paid") required.add("billing")
  const gaps: string[] = []
  for (const name of required) {
    const all = checks.filter(c => c.name === name)
    const current = all.filter(c => c.revision === revision)
    const problem = current.find(c => c.state === "failed") ?? current.find(c => c.state !== "passed")
    if (current.length && !problem) continue
    const reason = problem?.state ?? (all.length ? "stale" : "missing")
    const owner = problem?.owner ?? "Release owner"
    const action = reason === "failed" ? "Repair and retest" : reason === "pending" ? "Track" : "Run"
    gaps.push([name + " · " + reason, owner, action + " on " + revision, problem?.detail, problem?.url].filter(Boolean).join(" · "))
  }
  if (audience === "public" && !(benchmark && benchmark.revision === revision && benchmark.total === 1000 &&
    benchmark.faster >= 999 && benchmark.faster <= benchmark.total)) {
    gaps.push("Benchmark · verify at least 999 faster repositories out of the fixed 1,000 on " + revision)
  }
  return { ready: gaps.length === 0, gaps, required: [...required] }
}
export function evaluate(data: typeof Data.Type) {
  const { ready, gaps, required } = assess(data)
  return [data.audience + " · " + data.revision + " · " + (ready ? "Ready for review" : "Hold"),
    ready ? "Passed: " + required.join(", ") : "Next: " + gaps[0], ...gaps.slice(1)].join("\n")
}

const Input = Schema.Struct({ input: Schema.String.check(Schema.isMaxLength(7000)) })
const Read = Action.make("patterns/LaunchReadiness/Read", { payload: Input, success: Data, error: Schema.String })
const Decide = Action.make("patterns/LaunchReadiness/Decide", { payload: Data, success: Schema.String, error: Schema.String })
export const LaunchReadiness = Flow.make("launch-readiness", {
  payload: Input, success: Schema.String, error: Schema.String,
  body: Node.capture({ version: "launch-readiness/1" }, input =>
    Node.bindPlanned(Read.call(input), Node.capture({ version: "launch-readiness/decision/1" }, data => Decide.call(data))))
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
export const trigger = Trigger.bind({ flow: LaunchReadiness, title: "Launch readiness", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(LaunchReadiness, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)({ input })
  const result = await Effect.runPromise(
    LaunchReadiness.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result }
}
export default LaunchReadiness
