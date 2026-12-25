/**
 * One process of the crash test: `node crash.worker.ts <directory> <process> [step to die in]`.
 *
 * Files are real, the journal is SQLite, and dying is SIGKILL.
 */
import { Effects } from "@smthrs/core"
import { Action, Interpreter } from "@smthrs/flow"
import { TestNodeRuntime } from "@smthrs/platform-node"
import { Effect, Layer, Schema } from "effect"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as Weave from "../src/Weave.ts"

const [, , directory = "", name = "", dieIn] = process.argv

const effects = Effects.make({
  reads: ["**"],
  writes: ["**"],
  mode: "hermetic",
  onConflict: "serialize",
  tier: "irreversible"
})

/** Sets `into` to what `from` holds plus `add`. */
const Extend = Action.make("extend", {
  payload: { step: Schema.String, from: Schema.String, into: Schema.String, add: Schema.String, ms: Schema.Int },
  success: Schema.String,
  tier: "irreversible",
  idempotencyKey: ({ step }) => step,
  effects
})
const Pick = Action.make("pick", {
  payload: { step: Schema.String },
  success: Schema.String,
  tier: "irreversible",
  effects
})

const hermetic = (reads: ReadonlyArray<string>, writes: ReadonlyArray<string>) =>
  Effects.make({ reads, writes, mode: "hermetic", onConflict: "serialize", tier: "compensable" })

export const Crash = Weave.flow("crash", {
  payload: {},
  success: Schema.String,
  tools: {
    extend: Weave.tool(Extend, { version: "1", effects: ({ from, into }) => hermetic([from], [into]) }),
    pick: Weave.tool(Pick, { version: "1", effects: () => hermetic([], []) })
  },
  body: (w) => {
    w.extend({ step: "one", from: "log", into: "log", add: "1", ms: 20 })
    const chosen = w.pick({ step: "pick" })
    w.extend({ step: "late", from: chosen, into: chosen, add: "L", ms: 20 })
    w.extend({ step: "two", from: "log", into: "log", add: "2", ms: 300 })
    w.extend({ step: "side", from: "other", into: "other", add: "S", ms: 20 })
    return w.extend({ step: "three", from: "log", into: "copy", add: "3", ms: 20 })
  }
})

const at = (path: string) => join(directory, path)
const begin = (step: string) =>
  Effect.promise(async () => {
    appendFileSync(at("trace"), `${name}:${step}\n`)
    if (step !== dieIn) return
    // Long enough for the steps beside this one to be journaled.
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    process.kill(process.pid, "SIGKILL")
    await new Promise(() => undefined)
  })

const engine = Layer.mergeAll(
  Extend.toLayer(({ add, from, into, ms, step }) =>
    Effect.gen(function*() {
      yield* begin(step)
      const text = existsSync(at(from)) ? readFileSync(at(from), "utf8") : ""
      yield* Effect.sleep(ms)
      writeFileSync(at(into), text + add)
      return text + add
    })
  ),
  Pick.toLayer(({ step }) => Effect.as(begin(step), "picked")),
  Interpreter.layer(Crash)
).pipe(
  Layer.provideMerge(Action.layerImplementations),
  Layer.provideMerge(TestNodeRuntime.durableEngine(at("journal.sqlite"), "one-machine"))
)

const value = await Effect.runPromise(
  Effect.scoped(Crash.execute({}, { executionId: "crash-1" }).pipe(Effect.provide(engine))) as Effect.Effect<string>
)
writeFileSync(at("result"), value)
