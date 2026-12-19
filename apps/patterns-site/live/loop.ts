import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Input = Schema.Struct({
  draft: Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(2048)),
  limit: Schema.Int.check(Schema.isGreaterThan(0)),
  counts: Schema.Array(Schema.Int)
})
export const Revise = Action.make("examples/Revise", { payload: Input, success: Input })
type DraftLoop = Flow.Flow<"loop", typeof Input, typeof Input, typeof Schema.Never, Action.Requirement<"examples/Revise">>
export const Loop: DraftLoop = Flow.make("loop", {
  payload: Input, success: Input, maxRounds: 3,
  body: Node.capture({ version: "trim/1" }, payload =>
    Node.branch(Revise.call(payload), {
      if: Node.capture({ version: "count/1" }, ({ counts, limit }) => counts.at(-1)! <= limit || counts.length >= 3),
      then: value => Flow.done(value),
      else: value => Loop.to(value)
    }))
})
const layer = Revise.toLayer(({ draft, limit, counts }) => Effect.sync(() => {
  const words = draft.trim().split(/\s+/)
  const index = words.findIndex(word => /^(really|just|very|basically)$/i.test(word))
  if (words.length > limit && index >= 0) words.splice(index, 1)
  return { draft: words.join(" "), limit, counts: [...counts, words.length] }
}))
export const trigger = Trigger.bind({ flow: Loop, title: "Loop", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(Loop, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)({ ...JSON.parse(input), counts: [] })
  const output = await Effect.runPromise(
    Loop.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  const exhausted = output.counts.at(-1)! > output.limit
  const rounds = output.counts.map(n => n + (n === 1 ? " word" : " words"))
  const result = [exhausted ? "Limit reached" : "Target met", rounds.at(-1)].join(" · ") + "\n" + output.draft
  return { executionId, result, rounds, exhausted }
}

export default Loop
