import * as Cell from "@smthrs/harness/Cell"
import * as QuickJS from "@smthrs/harness/QuickJSSandbox"
import * as Workerd from "@smthrs/harness/QuickJSWorkerd"
import * as Sandbox from "@smthrs/harness/Sandbox"
import { Effect, Layer } from "effect"
import { block, problem, readDraft, types } from "./site/flow.mjs"

const limits = { calls: 0, timeMs: 250, totalMs: 1000, callMs: 250, steps: 50000, memoryBytes: 16 * 1024 * 1024 }
const runtime = globalThis.navigator?.userAgent === "Cloudflare-Workers"
  ? QuickJS.layerWithVariant.pipe(Layer.provide(Workerd.variant))
  : QuickJS.layer

// Only data crosses the realm boundary. No session, network or host tools.
export async function author(code) {
  if (typeof code !== "string" || !code.trim() || code.length > 16384) {
    throw new Error("Provide 1 to 16384 characters of JavaScript.")
  }
  const defaults = Object.fromEntries(Object.keys(types).map(kind => [kind, block(kind)]))
  const cell = Cell.source(`{
    const defaults = ${JSON.stringify(defaults)}
    const block = (kind, name, fields = {}) => {
      if (!Object.hasOwn(defaults, kind)) throw Error("Unknown block kind")
      return { ...JSON.parse(JSON.stringify(defaults[kind])), name, ...fields }
    }
    const flow = (name, steps, trigger = block("manual", "Start")) => ({name, steps, trigger})
    const result = (() => {
      ${code}
    })()
    ctx.done(JSON.stringify(result))
  }`)
  const frame = await Effect.runPromise(Effect.gen(function* () {
    const sandbox = yield* Sandbox.Sandbox
    const realm = yield* sandbox.openRealm({ flows: {}, limits })
    return yield* realm.evaluate({ frame: 0, cell, limits, call: () => Effect.die("No host calls") })
  }).pipe(Effect.scoped, Effect.provide(runtime)))
  const outcome = frame.outcome
  if (outcome._tag !== "settled" || outcome.transition._tag !== "complete") {
    throw new Error("The program must finish within the sandbox limits and return a flow.")
  }
  const raw = outcome.transition.value
  if (typeof raw !== "string" || raw.length > 65536) throw new Error("Return a flow under 64 KiB.")
  const draft = readDraft(raw)
  const issue = problem(draft)
  if (issue) throw new Error(issue)
  return draft
}
