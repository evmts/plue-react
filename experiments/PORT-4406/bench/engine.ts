/** Runs a synthetic flow through the real durable engine, so the journal under test holds what the engine writes. */

import { Action, Flow, Interpreter } from "@smthrs/flow"
import * as Journal from "@smthrs/journal/Journal"
import { TestNodeRuntime } from "@smthrs/platform-node"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"

const Edited = Schema.Struct({ path: Schema.String, lines: Schema.Int, summary: Schema.String })
const Edit = Action.make("synthetic/Edit", { payload: { path: Schema.String, lines: Schema.Int }, success: Edited })
const Work = Flow.make("synthetic/Work", {
  payload: { topic: Schema.String },
  success: Edited,
  body: ({ topic }) => Edit.call({ path: `src/${topic}.ts`, lines: 3 })
})

export const executionId = (at: number): string => `synthetic-run-${String(at).padStart(4, "0")}`

export const runEngine = (filename: string, executions: number) =>
  Effect.gen(function*() {
    for (let at = 0; at < executions; at++) {
      yield* Work.execute({ topic: `module-${at}` }, { executionId: executionId(at) })
    }
    yield* (yield* Journal.Journal).flush
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Edit.toLayer(({ lines, path }) => Effect.succeed({ path, lines, summary: `edited ${path} (${lines} lines)` })),
        Interpreter.layer(Work)
      ).pipe(
        Layer.provideMerge(Action.layerImplementations),
        Layer.provideMerge(TestNodeRuntime.durableEngine(filename, "synthetic-worker"))
      )
    ),
    Effect.scoped,
    Effect.orDie
  )
