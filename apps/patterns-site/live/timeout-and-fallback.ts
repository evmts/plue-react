import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"


const Text = Schema.String.check(Schema.isMaxLength(600))
const Input = Schema.Struct({
  from: Text, to: Text, deadlineMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 }))
})
const Output = Schema.Struct({ branch: Schema.Literals([0, 1]), text: Schema.String })
export const Compare = Action.make("examples/EditDistance", { payload: Input, success: Output, error: Input })
export const Bounds = Action.make("examples/EditBounds", { payload: Input, success: Output })
export const TimeoutAndFallback = Flow.make("timeout-and-fallback", {
  payload: Input, success: Output, deadline: 5000,
  body: Node.capture({ version: "distance/1" }, payload =>
    Node.catch(Compare.call(payload), { onFailure: original => Bounds.call(original) }))
})

const layer = Layer.merge(
  Compare.toLayer(input => Effect.gen(function*() {
    const a = Array.from(input.from)
    const b = Array.from(input.to)
    const rows = [new Uint16Array(b.length + 1), new Uint16Array(b.length + 1)]
    const distance = Effect.gen(function*() {
      const start = performance.now()
      let [previous, current] = rows
      for (let j = 0; j <= b.length; j++) previous[j] = j
      for (let i = 1; i <= a.length; i++) {
        // Allow the deadline and the browser's Stop button to interrupt long inputs.
        if (i % 16 === 0) yield* Effect.sleep(1)
        if (performance.now() - start >= input.deadlineMs) return undefined
        current[0] = i
        for (let j = 1; j <= b.length; j++) {
          const cost = a[i - 1] === b[j - 1] ? 0 : 1
          current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
        }
        const swap = current
        current = previous
        previous = swap
      }
      return previous[b.length]
    })
    const result = yield* distance.pipe(
      Effect.ensuring(Effect.sync(() => { rows.length = 0 })),
      Effect.timeoutOption(input.deadlineMs)
    )
    if (rows.length) return yield* Effect.die("Comparison still running")
    if (result._tag === "None" || result.value === undefined) return yield* Effect.fail(input)
    return { branch: 0 as const, text: "Exact edit distance · " + result.value }
  })),
  Bounds.toLayer(({ from, to }) => Effect.sync(() => {
    const a = Array.from(from)
    const b = Array.from(to)
    const gap = Math.abs(a.length - b.length)
    const lower = Math.max(gap, from === to ? 0 : 1)
    let upper = gap
    for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) upper++
    return { branch: 1 as const, text: "Timed out · comparison stopped\nEdit distance between " + lower + " and " + upper }
  }))
)
export const trigger = Trigger.bind({ flow: TimeoutAndFallback, title: "Timeout and fallback", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(TimeoutAndFallback, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)(JSON.parse(input))
  const output = await Effect.runPromise(
    TimeoutAndFallback.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result: output.text, branch: output.branch }
}

export default TimeoutAndFallback
