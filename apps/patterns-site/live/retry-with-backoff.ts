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
  id: Schema.String.check(Schema.isPattern(/^[\w-]{1,48}$/)),
  entry: Schema.String.check(Schema.isMaxLength(1024)),
  attempts: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
  deadlineMs: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5000 }))
})
const Attempt = Schema.Struct({ id: Schema.String, ms: Schema.Int, outcome: Schema.String })
const Receipt = Schema.Struct({
  result: Schema.String, exhausted: Schema.Boolean, attempts: Schema.Array(Attempt)
})
export const Append = Action.make("examples/Append", { payload: Input, success: Receipt })
export const RetryWithBackoff = Flow.make("retry-with-backoff", {
  payload: Input, success: Receipt,
  body: Node.capture({ version: "journal/1" }, payload => Append.call(payload))
})

const layer = Append.toLayer(({ id, entry, attempts, deadlineMs }) => Effect.gen(function*() {
  const journal = new Map<string, string>()
  const stream = new WritableStream<{ key: string, value: string }>({
    write: ({ key, value }) => { journal.set(key, value) }
  })
  const header = stream.getWriter()
  yield* Effect.promise(() => header.write({ key: "", value: JSON.stringify({ version: 1 }) }))
  const release = setTimeout(() => header.releaseLock(), 50)
  const history: Array<typeof Attempt.Type> = []
  const start = performance.now()
  const elapsed = () => Math.floor(performance.now() - start)
  const stop = (result: string) => ({ result, exhausted: true, attempts: history })
  return yield* Effect.gen(function*() {
    for (let i = 0; i < attempts; i++) {
      const ms = elapsed()
      if (i && ms >= deadlineMs) return stop("Deadline reached")
      if (!entry.trim()) {
        history.push({ id, ms, outcome: "invalid" })
        return stop("Blank entry")
      }
      if (!stream.locked) {
        const writer = stream.getWriter()
        yield* Effect.promise(() => writer.write({ key: id, value: JSON.stringify({ id, entry }) })
          .finally(() => writer.releaseLock()))
        history.push({ id, ms, outcome: "written" })
        return { result: [...journal.values()].join("\n"), exhausted: false, attempts: history }
      }
      history.push({ id, ms, outcome: "busy" })
      if (i + 1 === attempts) break
      const next = ms + 25 * 2 ** i
      if (next >= deadlineMs) return stop("Deadline reached")
      let remaining = next - elapsed()
      while (remaining > 0) {
        yield* Effect.sleep(remaining)
        remaining = next - elapsed()
      }
    }
    return stop("Attempts exhausted")
  }).pipe(Effect.ensuring(Effect.sync(() => {
    clearTimeout(release)
    header.releaseLock()
  })))
}))
export const trigger = Trigger.bind({ flow: RetryWithBackoff, title: "Retry with backoff", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(RetryWithBackoff, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)(JSON.parse(input))
  const output = await Effect.runPromise(
    RetryWithBackoff.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, ...output, rounds: output.attempts.map(a => a.id + " · " + a.ms + " ms · " + a.outcome) }
}

export default RetryWithBackoff
