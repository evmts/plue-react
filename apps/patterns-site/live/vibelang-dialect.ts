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
const Pair = Schema.Struct({ id: Text, split: Schema.Literals(["train", "holdout"]), before: Count, after: Count, equivalent: Schema.Boolean })
const Data = Schema.Struct({ source: Schema.String, model: Text, tokenizer: Text, setupTokens: Count, pairs: Schema.Array(Pair) })
export function migrate(source: string) {
  const changes: { line: number; before: string; after: string }[] = []
  // Restrict the whole snippet to standalone aliases. Do not rewrite comments, strings or nested types.
  const lines = source.split("\n")
  const alias = /^(\s*(?:export\s+)?type\s+[A-Za-z_]\w*\s*=\s*)Effect\.Effect<([A-Za-z_]\w*),\s*([A-Za-z_]\w*),\s*([A-Za-z_]\w*)>(;?\s*)$/
  const migrated = lines.map((line, i) => {
    if (!line.trim() || /^\s*(?:export\s+)?type\s+\w+\s*=\s*\w+!\w+!\w+;?\s*$/.test(line)) return line
    const m = alias.exec(line)
    if (!m) throw Error("Use standalone three-argument Effect.Effect aliases only. Unsupported line " + (i + 1))
    const after = line.replace(alias, "$1$2!$3!$4$5")
    changes.push({ line: i + 1, before: line, after })
    return after
  })
  return { migrated: migrated.join("\n"), changes }
}
export function evaluate(data: typeof Data.Type) {
  const { migrated, changes } = migrate(data.source)
  const { pairs, model, tokenizer, setupTokens } = data
  if (new Set(pairs.map(p => p.id)).size !== pairs.length || pairs.some(p => !p.before || !p.after)) throw Error("Use unique trial IDs and positive counts.")
  const saved = (rows: readonly (typeof Pair.Type)[]) => rows.reduce((n, p) => n + p.before - p.after, 0)
  const hold = pairs.filter(p => p.split === "holdout")
  const failures = pairs.filter(p => !p.equivalent)
  const net = saved(pairs) - setupTokens
  const review = changes.length && !failures.length && hold.length && pairs.length > hold.length && saved(hold) > 0 && net > 0
  return [review ? "Review candidate" : "Hold migration", model + " · " + tokenizer + " · supplied measurements",
    "Effect.Effect<A, E, R> → A!E!R", migrated,
    "Net tokens saved: " + net + " · held-out savings: " + saved(hold) + " across " + hold.length + " trials",
    "Semantic failures: " + failures.length, "Rollback: " + JSON.stringify(changes)].join("\n")
}

const Input = Schema.Struct({ input: Schema.String.check(Schema.isMaxLength(7000)) })
const Read = Action.make("patterns/VibelangDialect/Read", { payload: Input, success: Data, error: Schema.String })
const Decide = Action.make("patterns/VibelangDialect/Decide", { payload: Data, success: Schema.String, error: Schema.String })
export const VibelangDialect = Flow.make("vibelang-dialect", {
  payload: Input, success: Schema.String, error: Schema.String,
  body: Node.capture({ version: "vibelang-dialect/1" }, input =>
    Node.bindPlanned(Read.call(input), Node.capture({ version: "vibelang-dialect/decision/1" }, data => Decide.call(data))))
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
export const trigger = Trigger.bind({ flow: VibelangDialect, title: "VibeLang dialect lab", on: On.manual() })
const runtime = Interpreter.layerWithImplementations(VibelangDialect, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
)

export async function run(input: string, signal?: AbortSignal) {
  const executionId = crypto.randomUUID()
  const payload = Schema.decodeUnknownSync(Input)({ input })
  const result = await Effect.runPromise(
    VibelangDialect.execute(payload, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  return { executionId, result }
}
export default VibelangDialect
