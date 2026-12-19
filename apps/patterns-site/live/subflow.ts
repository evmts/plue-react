import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"


const Article = Schema.Struct({ text: Schema.String.check(Schema.isMaxLength(1536), Schema.isPattern(/\S/)) })
const Input = Schema.Struct({
  child: Schema.Literal("word-count"), text: Article.fields.text,
  wordsPerMinute: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 }))
})
const Counted = Schema.Struct({ childExecutionId: Schema.String, words: Schema.Int })
const Estimate = Schema.Struct({ childExecutionId: Schema.String, result: Schema.String })
export const Count = Action.make("examples/CountWords", { payload: Article, success: Counted })
export const WordCount = Flow.make("word-count", {
  payload: Article, success: Counted,
  body: Node.capture({ version: "count/1" }, payload => Count.call(payload))
})
export const ReadTime = Action.make("examples/ReadTime", {
  payload: Schema.Struct({ count: Counted, rate: Schema.Int }), success: Estimate
})
export const Subflow = Flow.make("subflow", {
  payload: Input, success: Estimate,
  body: Node.capture({ version: "read/1" }, ({ text, wordsPerMinute }) =>
    Node.bindPlanned(WordCount.child({ text }), Node.capture({ version: "estimate/1", wordsPerMinute },
      count => ReadTime.call({ count, rate: wordsPerMinute }))))
})
export const trigger = Trigger.bind({ flow: Subflow, title: "Subflow", on: On.manual() })

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)(JSON.parse(input))
  let calls = 0
  const child = Count.toLayer(article => Effect.gen(function*() {
    const instance = yield* FlowRuntime.FlowInstance
    calls++
    const segments = new Intl.Segmenter("en", { granularity: "word" }).segment(article.text)
    const words = Array.from(segments).filter(s => s.isWordLike).length
    return { childExecutionId: instance.executionId, words }
  }))
  const parent = ReadTime.toLayer(({ count, rate }) => Effect.sync(() => {
    const seconds = Math.ceil(60 * count.words / rate)
    return {
      childExecutionId: count.childExecutionId,
      result: count.words + (count.words === 1 ? " word" : " words") + " · " +
        seconds + (seconds === 1 ? " second" : " seconds")
    }
  }))
  const runtime = Layer.merge(
    Interpreter.layerWithImplementations(WordCount, child),
    Interpreter.layerWithImplementations(Subflow, parent)
  ).pipe(
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
  )
  return Effect.runPromise(Effect.gen(function*() {
    const first = yield* Subflow.execute(payload, { executionId })
    const replay = yield* Subflow.execute(payload, { executionId })
    if (calls !== 1 || first.childExecutionId === executionId ||
      first.childExecutionId !== replay.childExecutionId || first.result !== replay.result) {
      return yield* Effect.die("Child replay mismatch")
    }
    return { executionId, ...first }
  }).pipe(Effect.provide(runtime)), { signal })
}
export default Subflow
