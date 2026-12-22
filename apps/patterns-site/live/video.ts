import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"

const Input = Schema.Struct({ input: Schema.String.check(Schema.isMaxLength(3500)) })
const line = (max: number) => Schema.String.check(Schema.isPattern(/\S/), Schema.isMaxLength(max),
  Schema.isPattern(/^[^\u0000-\u001f\u007f\u2028\u2029]+$/))
const Brief = Schema.Struct({ product: line(24), captions: Schema.Array(line(52)) })
const formats = {
  "social-video": { portrait: true, seconds: [2, 5, 3], labels: ["Hook", "In action", "Next step"] },
  "product-launch-video": { portrait: false, seconds: [3, 5, 5, 3], labels: ["Opening", "Feature", "Payoff", "Next step"] },
  "feature-walkthrough-video": { portrait: false, seconds: [3, 6, 6, 6, 4], labels: ["Goal", "Step 01", "Step 02", "Step 03", "Result"] }
} as const
type Format = keyof typeof formats

export function storyboard(id: Format, brief: typeof Brief.Type) {
  const { portrait, seconds, labels } = formats[id]
  if (brief.captions.length !== seconds.length) throw Error("Expected " + seconds.length + " captions.")
  let time = 0
  const shots = seconds.map((length, index) => {
    const start = time
    const text = brief.captions[index]!.trim()
    if (text.length > length * 17) throw Error("Shorten caption " + (index + 1) + " to " + length * 17 + " characters.")
    time += length
    return { label: labels[index], text, start, end: time }
  })
  const stamp = (n: number) => "00:00:" + String(n).padStart(2, "0") + ".000"
  const vtt = "WEBVTT\n\n" + shots.map(s => stamp(s.start) + " --> " + stamp(s.end) + "\n" +
    s.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;") + "\n").join("\n")
  return { id, product: brief.product.trim(), width: portrait ? 720 : 1280, height: portrait ? 1280 : 720,
    duration: time, shots, vtt, status: "For review" }
}

// Keep assets and encoding on the playback device. The portable program
// returns a timed, editable cut list that also works in headless hosts.
export function videoFlow(id: Format, title: string) {
  const Read = Action.make("patterns/Brief/" + id, { payload: Input, success: Brief, error: Schema.String })
  const Cut = Action.make("patterns/Cut/" + id, { payload: Brief, success: Schema.String, error: Schema.String })
  const flow = Flow.make(id, {
    payload: Input, success: Schema.String, error: Schema.String,
    body: Node.capture({ id, version: "film/1" }, input =>
      Node.bindPlanned(Read.call(input), Node.capture({ id, version: "cut/1" }, brief => Cut.call(brief))))
  })
  const layer = Layer.merge(
    Read.toLayer(({ input }) => Effect.try({
      try: () => Schema.decodeUnknownSync(Brief)(JSON.parse(input)),
      catch: () => "Supply a product name and short, single-line captions."
    })),
    Cut.toLayer(brief => Effect.try({
      try: () => JSON.stringify(storyboard(id, brief)),
      catch: e => e instanceof Error ? e.message : "Invalid shot list."
    }))
  )
  const trigger = Trigger.bind({ flow, title, on: On.manual() })
  const runtime = Interpreter.layerWithImplementations(flow, layer).pipe(
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
  )
  async function run(input: string, signal?: AbortSignal) {
    const executionId = crypto.randomUUID()
    const payload = Schema.decodeUnknownSync(Input)({ input })
    const result = await Effect.runPromise(flow.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal })
    return { executionId, result }
  }
  return { flow, trigger, layer, run }
}

