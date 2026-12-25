/**
 * One host process of the demo, on the real engine:
 *
 * `host.ts <database> <workspace> <port> <sql|index> order <count>` runs orders,
 * and `host.ts <database> <workspace> <port> <sql|index> resume <cause>`
 * resumes a cause.
 *
 * An order is loaded, its stock is read from a file, and it is charged by a
 * payment service on `port`. Every step writes a line to `steps.log` when its
 * body runs, so a replayed step is one that left no line.
 */

import { DurableWriter } from "@smthrs/database"
import * as DatabaseMigrations from "@smthrs/database/Migrations"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import { Migrations, RunCatalogRead, RunChangeFeed, RunInspection } from "@smthrs/engine-store"
import { Action, Flow, Interpreter, Plan } from "@smthrs/flows"
import { NodeRuntime } from "@smthrs/platform-node"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import { appendFileSync, readFileSync, writeSync } from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
import * as CauseIndex from "../src/CauseIndex.ts"
import * as IndexedSql from "../src/IndexedSql.ts"

const { Node } = Plan
const [, , filename, workspace, port, approach, command, argument] = process.argv as unknown as ReadonlyArray<string> & [
  string, string, string, string, string, Approach, string, string
]

/** Plain SQL over the engine's own rows, or the cause index: the same answers either way. */
export type Approach = "sql" | "index"

export class Triage extends Context.Service<Triage, IndexedSql.Service>()("experiments/PORT-4418/demo/Triage") {}

/** Triage over a store another process may be using. */
export const triage = (file: string, by: Approach) =>
  Layer.effect(Triage)(
    by === "sql"
      ? IndexedSql.make({ region: "$.payload.region" })
      : CauseIndex.make({ facets: { version: "1", of: ({ payload }) => ({ region: String((payload as { region?: string }).region) }) } })
  ).pipe(
    Layer.provideMerge(Layer.mergeAll(RunChangeFeed.layer, RunCatalogRead.layer, RunInspection.layer)),
    Layer.provideMerge(DurableWriter.layer()),
    Layer.provideMerge(DatabaseMigrations.layer([
      ...Migrations.sets,
      by === "sql" ? IndexedSql.migrations({ region: "$.payload.region" }) : CauseIndex.migrations
    ])),
    Layer.provideMerge(NodeDatabase.layer({ filename: file, busyTimeout: 5_000 }))
  )

class StepFailed extends Schema.TaggedError<StepFailed>()("shop/StepFailed", { message: Schema.String }) {}

const Load = Action.make("shop/load", { payload: { order: Schema.String }, success: Schema.String })
const Reserve = Action.make("shop/reserve", { payload: { loaded: Schema.String, region: Schema.String }, success: Schema.String, error: StepFailed })
const Charge = Action.make("shop/charge", { payload: { reserved: Schema.String, region: Schema.String }, success: Schema.String, error: StepFailed })

export const Order = Flow.make("shop/order", {
  payload: { order: Schema.String, region: Schema.String },
  success: Schema.String,
  error: StepFailed,
  body: Node.capture({}, ({ order, region }) =>
    Load.call({ order }).pipe(
      Node.bindPlanned(Node.capture({ region }, function(loaded: Plan.Planned.Planned<string>) {
        return Reserve.call({ loaded, region: this.region })
      })),
      Node.bindPlanned(Node.capture({ region }, function(reserved: Plan.Planned.Planned<string>) {
        return Charge.call({ reserved, region: this.region })
      }))
    ))
})

const ran = (step: string, order: string) =>
  Effect.sync(() => appendFileSync(join(workspace, "steps.log"), `${step} ${order}\n`))
const failed = (error: unknown) => new StepFailed({ message: error instanceof Error ? error.message : String(error) })

const charge = Effect.callback<string, StepFailed>((resume) => {
  const socket = connect({ host: "127.0.0.1", port: Number(port) })
  socket.on("connect", () => socket.end(() => resume(Effect.succeed("charged"))))
  socket.on("error", (error) => resume(Effect.fail(failed(error))))
})

const registration = Interpreter.layer(Order).pipe(
  Layer.provideMerge(Load.toLayer(({ order }) => Effect.as(ran("load", order), order))),
  Layer.provideMerge(Reserve.toLayer(({ loaded, region }) =>
    Effect.andThen(
      ran("reserve", loaded),
      Effect.try({
        try: () => (region === "ap-south" ? readFileSync(join(workspace, loaded, "stock.json"), "utf8") : "", loaded),
        catch: failed
      })
    )
  )),
  Layer.provideMerge(Charge.toLayer(({ region, reserved }) =>
    Effect.andThen(ran("charge", reserved), region === "eu-west" ? charge.pipe(Effect.delay("150 millis")) : Effect.succeed("charged"))
  )),
  Layer.provideMerge(Action.layerImplementations)
)

const order = Effect.forEach(
  Array.from({ length: Number(argument) }, (_, index) => index),
  (index) =>
    Order.execute(
      { order: `o${index}`, region: ["us-east", "eu-west", "ap-south", "us-west"][index % 4]! },
      { executionId: `order-${index}` }
    ).pipe(Effect.exit),
  { concurrency: 4, discard: true }
)

/**
 * Resumes every open run of the cause from the step that failed, under an id
 * that names the run it retries, then waits for every run to settle, those a
 * killed process left behind included.
 */
const resume = Effect.gen(function*() {
  const triage = yield* Triage
  const inspection = yield* RunInspection.RunInspection
  const catalog = yield* RunCatalogRead.RunCatalogRead
  yield* triage.causes()
  const open = yield* triage.openRuns(argument)
  writeSync(1, `resuming ${open.length}\n`)
  for (const { runId } of open) {
    const { run } = yield* inspection.inspect(runId)
    yield* Order.retryFrom(runId, { step: run.failure!.nodeId!, executionId: `${runId}~retry` })
    writeSync(1, `resumed ${runId}\n`)
  }
  for (const status of ["pending", "running", "suspended"] as const) {
    while ((yield* catalog.listRuns({ filters: { status }, limit: 1 })).runs.length > 0) yield* Effect.sleep("50 millis")
  }
}).pipe(Effect.provide(triage(filename, approach)))

if (command !== undefined) {
  const host = NodeRuntime.layerHost({ filename, workspaceRoot: workspace, owner: { hostId: "demo" }, signals: [] }, registration)
  await Effect.runPromise((command === "order" ? order : resume).pipe(Effect.provide(host), Effect.scoped) as Effect.Effect<void>)
}
