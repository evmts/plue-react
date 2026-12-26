/** Runs the pilot flow in memory and prints its report: `main.ts [--frozen-supersessions <count>]`. */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Interpreter } from "@smthrs/flow"
import { Effect, Layer } from "effect"
import { parseArgs } from "node:util"
import { layer, Pilot } from "./flow.ts"

const { values } = parseArgs({ options: { "frozen-supersessions": { type: "string" } } })
const count = values["frozen-supersessions"]
if (count !== undefined && !/^\d+$/.test(count)) throw new Error("--frozen-supersessions must be a whole number")

const engine = Interpreter.layerWithImplementations(Pilot, layer).pipe(
  Layer.provideMerge(FlowEngine.layerMemory),
  Layer.provideMerge(NodeCrypto.layer)
)
const report = await Effect.runPromise(
  Pilot.execute({ frozenSupersessions: count === undefined ? null : Number(count) }, { executionId: "pilot" }).pipe(
    Effect.provide(engine)
  )
)
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
