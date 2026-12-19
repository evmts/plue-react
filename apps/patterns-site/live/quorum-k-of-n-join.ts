// Two of three independent sample sets must meet the nearest-rank p95 limit.
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Ms = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
const Samples = Schema.NonEmptyArray(Ms).check(Schema.isMaxLength(500))
const Input = Schema.Struct({ limitMs: Ms, A: Samples, B: Samples, C: Samples })
const Reading = Schema.Struct({ p95: Ms, count: Schema.Number })
const Member = Schema.Literals(["A", "B", "C"])
export const Check = Action.make("examples/LatencyCheck", {
  payload: { member: Member, samples: Samples, limitMs: Ms },
  success: Reading,
  error: Schema.String
})
export const Quorum = Flow.make("quorum-k-of-n-join", {
  payload: Input,
  success: Schema.Struct({
    A: Schema.optionalKey(Reading), B: Schema.optionalKey(Reading), C: Schema.optionalKey(Reading)
  }),
  error: Schema.String,
  body: Node.capture({ version: "latency-quorum/1" }, ({ A, B, C, limitMs }) => Node.quorum(2, {
    A: Check.call({ member: "A", samples: A, limitMs }),
    B: Check.call({ member: "B", samples: B, limitMs }),
    C: Check.call({ member: "C", samples: C, limitMs })
  }))
})
export const trigger = Trigger.bind({ flow: Quorum, title: "Quorum (k-of-n join)", on: On.manual() })

export const implementation = (states: Map<string, string>) =>
  Check.toLayer(({ member, samples, limitMs }) => Effect.suspend(() => {
    const sorted = [...samples].sort((a, b) => a - b)
    const p95 = sorted[Math.ceil(0.95 * sorted.length) - 1]!
    if (p95 > limitMs) {
      states.set(member, "failed")
      return Effect.fail("Quorum impossible. Fewer than two sample sets met the p95 limit.")
    }
    states.set(member, "finished")
    return Effect.succeed({ p95, count: samples.length })
  }).pipe(Effect.onInterrupt(() => Effect.sync(() => states.set(member, "interrupted")))))

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const states = new Map<string, string>()
  const runtime = Interpreter.layerWithImplementations(Quorum, implementation(states)).pipe(
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
  )
  const payload = Schema.decodeUnknownSync(Input)(JSON.parse(input))
  const readings = await Effect.runPromise(
    Quorum.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  const members = ["A", "B", "C"] as const
  return {
    executionId,
    result: [`Quorum reached · p95 ≤ ${payload.limitMs} ms`, ...members.flatMap(key => {
      const value = readings[key]
      return value ? [`${key} · ${value.p95} ms from ${value.count} sample${value.count === 1 ? "" : "s"}`] : []
    })].join("\n"),
    lanes: members.map(key => readings[key] ? "Quorum member" : states.get(key) ?? "Not started")
  }
}

export default Quorum
