/**
 * One incarnation of a durable run: `worker.ts <host> <directory> <phase>`.
 *
 * The flow is an ordinary agent chore. `scan` reads a log inside the confined
 * workspace and `publish` writes a report from what it found. In the `start`
 * phase `publish` announces itself and waits to be killed.
 */
import * as Capability from "@smthrs/capability/Capability"
import * as Permission from "@smthrs/capability/Permission"
import * as Runtime from "@smthrs/flows/Runtime"
import { Action, Flow, Interpreter } from "@smthrs/flows"
import * as Node from "@smthrs/plan/Node"
import { NativeRuntime, NodeHost, NodeRuntime } from "@smthrs/platform-node"
import { Cause, Effect, Exit, FileSystem, Layer, Schema, Stream } from "effect"
import { createHash } from "node:crypto"
import { appendFileSync } from "node:fs"
import { join } from "node:path"
import * as ConfinedHost from "../src/ConfinedHost.ts"

const [host, directory, phase] = process.argv.slice(2) as [string, string, string]
const workspaceRoot = join(directory, "workspace")
/** Outside the workspace, so that counting executions is not part of the run. */
const executed = (step: string) => appendFileSync(join(directory, "executions.log"), `${step}\n`)

// The same database a published runtime would open; only the host differs.
const bun = process.versions.bun !== undefined
const native = NativeRuntime.make({
  name: "PORT-4417",
  database: (filename) =>
    NodeRuntime.publishFreshDatabase(
      filename,
      (file) =>
        Layer.unwrap(Effect.map(
          Effect.promise(() => bun ? import("@smthrs/database/bun/BunDatabase") : import("@smthrs/database/node/NodeDatabase")),
          (Database) => Database.layer({ filename: file })
        )),
      Runtime.storage
    ),
  host: host === "original" ? NodeHost : ConfinedHost.bind(NodeHost),
  crypto: NodeHost.NodeCrypto.layer
})

class StepFailed extends Schema.TaggedError<StepFailed>()("StepFailed", { message: Schema.String }) {}
const Findings = Schema.Struct({ errors: Schema.Number, bytes: Schema.Number, sha256: Schema.String })
const scan = Action.make("log/scan", { payload: {}, success: Findings, error: StepFailed })
const publish = Action.make("log/publish", { payload: { findings: Findings }, success: Findings, error: StepFailed })
const flow = Flow.make("log/report", {
  payload: {},
  success: Findings,
  error: StepFailed,
  body: () => scan.call({}).pipe(Node.bindPlanned((findings) => publish.call({ findings })))
})

const failed = (error: { readonly message: string }) => new StepFailed({ message: error.message })

const actions = Interpreter.layer(flow).pipe(
  Layer.provideMerge(scan.toLayer(() =>
    Effect.gen(function*() {
      executed("scan")
      const fs = yield* FileSystem.FileSystem
      const log = join(workspaceRoot, "app.log")
      const hash = createHash("sha256")
      let [errors, bytes, tail] = [0, 0, ""]
      // Streams when the host can, and otherwise reads whole, as std's search does.
      yield* fs.stream(log).pipe(
        Stream.catch(() => Stream.fromEffect(fs.readFile(log))),
        Stream.runForEach((chunk) =>
          Effect.sync(() => {
            hash.update(chunk)
            bytes += chunk.byteLength
            const lines = (tail + Buffer.from(chunk).toString("latin1")).split("\n")
            tail = lines.pop()!
            errors += lines.filter((line) => line.includes("ERROR")).length
          })
        )
      )
      return { errors, bytes, sha256: hash.digest("hex") }
    }).pipe(Effect.mapError(failed))
  )),
  Layer.provideMerge(publish.toLayer(({ findings }) =>
    Effect.gen(function*() {
      executed("publish")
      if (phase === "start") {
        console.log("PUBLISHING")
        return yield* Effect.never
      }
      const fs = yield* FileSystem.FileSystem
      yield* fs.writeFileString(join(workspaceRoot, "report.json"), `${JSON.stringify(findings)}\n`)
      return findings
    }).pipe(Effect.mapError(failed))
  )),
  Layer.provideMerge(Action.layerImplementations)
)

const incarnation = native.layerHost({
  filename: join(directory, "state/engine.sqlite"),
  workspaceRoot,
  owner: { hostId: "port-4417" },
  // What the operator of this run allows: its own workspace, and nothing else.
  rules: (["fs:read", "fs:write"] as const).map((action) =>
    new Permission.Rule({
      effect: "allow",
      pattern: new Capability.CapabilityPattern({ action, resource: `${workspaceRoot}/**` })
    })
  )
}, actions)

const spawnsBefore = NodeHost.AtomicFileSystem.helperSpawns()
const exit = await Effect.runPromise(
  Effect.exit(flow.execute({}, { executionId: "run-1" })).pipe(Effect.provide(incarnation), Effect.scoped)
)
console.log(`RESULT=${JSON.stringify({
  runtime: bun ? `bun ${process.versions.bun}` : `node ${process.versions.node}`,
  helperProcesses: NodeHost.AtomicFileSystem.helperSpawns() - spawnsBefore,
  ...(Exit.isSuccess(exit)
    ? { completed: exit.value }
    : { failed: String((Cause.squash(exit.cause) as Error).message).replaceAll(directory, "") })
})}`)
process.exit(0)
