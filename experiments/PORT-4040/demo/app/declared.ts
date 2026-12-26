/** What every version of the flow declares about its steps, and how it runs. */
import { Action, Flow, Graph, Interpreter, Plan } from "@smthrs/flows"
import { NodeRuntime } from "@smthrs/platform-node"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"

const testFile = "workspace/math.test.mjs"

export const makePlanStep = {
  payload: { issue: Schema.String },
  success: Schema.String,
  fileBoundary: { readSet: [], writeSet: [], boundaryMode: "hard" }
} as const

export const runTestsStep = {
  payload: { plan: Schema.String },
  success: Schema.String,
  fileBoundary: {
    readSet: [{ path: testFile, digest: createHash("sha256").update(readFileSync(testFile)).digest("hex") }],
    writeSet: [],
    boundaryMode: "hard"
  }
} as const

export const writeReportStep = {
  payload: { result: Schema.String },
  success: Schema.String,
  fileBoundary: { readSet: [], writeSet: [], boundaryMode: "hard" }
} as const

const then = Plan.Node.bindPlanned

interface Steps {
  readonly makePlan: Action.Declared<"fix/MakePlan", Schema.Struct<typeof makePlanStep.payload>, Schema.String, Schema.Never>
  readonly runTests: Action.Declared<"fix/RunTests", Schema.Struct<typeof runTestsStep.payload>, Schema.String, Schema.Never>
  readonly writeReport: Action.Declared<"fix/WriteReport", Schema.Struct<typeof writeReportStep.payload>, Schema.String, Schema.Never>
}

type Implementations = Parameters<typeof Layer.mergeAll>[0]

export const run = async (steps: Steps, implementations: ReadonlyArray<Implementations>): Promise<string> => {
  const Fix = Flow.make("fix/Fix", {
    payload: { issue: Schema.String },
    success: Schema.String,
    body: (input) =>
      steps.makePlan.call(input).pipe(
        then((plan) => steps.runTests.call({ plan })),
        then((result) => steps.writeReport.call({ result }))
      )
  })
  Graph.build(Fix, { issue: "#42" })
  const flows = Interpreter.layer(Fix).pipe(
    Layer.provideMerge(Layer.mergeAll(implementations[0]!, ...implementations.slice(1))),
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(Action.layerCacheEnvironment({ layers: [`node@${process.versions.node}`], capabilities: {} }))
  )
  const host = NodeRuntime.layerHost(
    { filename: ".flows/engine.db", workspaceRoot: process.cwd(), owner: { hostId: "fix" } },
    flows as never
  )
  return await Effect.runPromise(
    Fix.execute({ issue: process.env["ISSUE"] ?? "#42" }).pipe(
      Effect.provide(host),
      Effect.provideService(References.MinimumLogLevel, "Error"),
      Effect.scoped
    ) as Effect.Effect<string>
  )
}
