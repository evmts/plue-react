/**
 * Runs each trace as a Smithers flow on the in-memory engine: ten-second windows, one recorded
 * step each, put back in order. Prints what came out against what went in.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { fileURLToPath } from "node:url"
import { makeTrace, TRACE_MS } from "../src/traces.mjs"

const WINDOW_MS = 10_000
const WINDOWS = Array.from({ length: TRACE_MS / WINDOW_MS }, (_, index) => index)
const EventSchema = Schema.Struct({ id: Schema.String, t: Schema.Number, agent: Schema.String, kind: Schema.String, text: Schema.String })
const Where = { trace: Schema.String, form: Schema.String }

const Emit = Action.make("trace/Emit", {
  implementationVersion: "emit/v1",
  payload: { ...Where, window: Schema.Number },
  success: Schema.Array(EventSchema),
})

const Replay = Flow.make("trace/Replay", {
  payload: Where,
  success: Schema.Array(Schema.Array(EventSchema)),
  body: Node.capture({ action: Emit.name, windows: WINDOWS.length, version: "replay/v1" }, ({ trace, form }) =>
    Node.all(Object.fromEntries(WINDOWS.map((window) => [`w${window}`, Emit.call({ trace, form, window })]))).pipe(
      Node.map(Node.capture({ windows: WINDOWS.length }, function (parts) {
        return Array.from({ length: this.windows }, (_, window) => parts[`w${window}`])
      })),
    )),
})

/** Plays one trace through the engine twice under one id. `steps` counts how often the step's code ran. */
export async function flowReplay(trace, form = "A") {
  let steps = 0
  const layer = Interpreter.layerWithImplementations(
    Replay,
    Emit.toLayer(({ trace, form, window }) => Effect.sync(() => {
      steps++
      return makeTrace(trace, form).filter(({ t }) => Math.floor(t / WINDOW_MS) === window)
    }), { implementationVersion: "emit/v1" }),
  ).pipe(Layer.provideMerge(FlowEngine.layerMemory), Layer.provideMerge(NodeCrypto.layer))
  const run = Replay.execute({ trace, form }, { executionId: `replay-${trace}-${form}` })
  const [first, again] = await Effect.runPromise(Effect.all([run, run]).pipe(Effect.orDie, Effect.provide(layer)))
  return { events: first.flat(), again: again.flat(), steps }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const trace of ["quiet", "mixed", "busy"]) {
    const { events, again, steps } = await flowReplay(trace)
    const same = (list) => JSON.stringify(list) === JSON.stringify(makeTrace(trace))
    console.log(`${trace}: ${events.length} events, ${steps} steps, same as the trace: ${same(events)}, same on a second run: ${same(again)}`)
  }
}
