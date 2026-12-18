/**
 * Child host process fixture for `CrashResumeCli.e2e.test.ts`.
 *
 * Runs a 2-step durable flow over `NodeRuntime.layerHost` against a shared
 * SQLite database:
 * - Step 1 (`tier: "sealed"` + explicit `idempotencyKey`) appends 1 record to
 *   `step1Log`. It must never re-execute after crash recovery.
 * - Step 2 appends 1 record to `step2Log`, prints `STATUS=step2-started`, and
 *   either parks forever (`mode = "crash"`, awaiting `SIGKILL`) or finishes
 *   (`mode = "resume"`) and prints `RESULT=<output>`.
 */
import { Action, Flow, Interpreter, Plan } from "@smthrs/flows"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { appendFileSync } from "node:fs"
import { dirname } from "node:path"
import * as NodeRuntime from "../../src/NodeRuntime.ts"

const { Node } = Plan

const filename = process.argv[2]
const executionId = process.argv[3]
const mode = process.argv[4]
const step1Log = process.argv[5]
const step2Log = process.argv[6]

if (
  filename === undefined ||
  executionId === undefined ||
  (mode !== "crash" && mode !== "resume") ||
  step1Log === undefined ||
  step2Log === undefined
) {
  throw new Error("usage: crash-resume-host.ts <sqlite> <executionId> <crash|resume> <step1Log> <step2Log>")
}

const Step1 = Action.make("flows/crash-resume/step1", {
  payload: {},
  success: Schema.String
})

const Step2 = Action.make("flows/crash-resume/step2", {
  payload: { prior: Schema.String },
  success: Schema.String
})

const sealedStep1 = Action.make({
  name: "flows/crash-resume/step1-impl",
  success: Schema.String,
  tier: "sealed",
  idempotencyKey: `crash-resume-step1:${executionId}`,
  execute: Effect.sync(() => {
    appendFileSync(step1Log, JSON.stringify({ step: 1, pid: process.pid }) + "\n", "utf8")
    return `sealed-from-${process.pid}`
  })
})

const step2Impl = (payload: { readonly prior: string }) =>
  Effect.gen(function*() {
    yield* Effect.sync(() => {
      appendFileSync(step2Log, JSON.stringify({ step: 2, pid: process.pid }) + "\n", "utf8")
      process.stdout.write("STATUS=step2-started\n")
    })
    if (mode === "crash") {
      return yield* Effect.never
    }
    return `${payload.prior}+resumed-by-${process.pid}`
  })

const CrashResumeFlow = Flow.make("flows/crash-resume/flow", {
  payload: {},
  success: Schema.String,
  body: () =>
    Step1.call({}).pipe(
      Node.bindPlanned((prior) => Step2.call({ prior }))
    )
})

const registration = Interpreter.layer(CrashResumeFlow).pipe(
  Layer.provideMerge(Step1.toLayer(() => sealedStep1)),
  Layer.provideMerge(Step2.toLayer(step2Impl)),
  Layer.provideMerge(Action.layerImplementations)
)

const program = CrashResumeFlow.execute({}, { executionId }).pipe(
  Effect.provide(
    NodeRuntime.layerHost(
      {
        filename,
        workspaceRoot: dirname(filename),
        owner: { hostId: "crash-resume-same-host" },
        signals: []
      },
      registration
    )
  ),
  Effect.scoped
)

const output = await Effect.runPromise(program)
process.stdout.write(`RESULT=${output}\n`)
