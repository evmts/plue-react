/**
 * The unmet job, end to end: the real durable engine runs one `compensable` step in a plain Git checkout. Attempt 1
 * leaves the checkout broken and fails (or is killed); attempt 2 must start from the clean tree.
 *
 *   node demo/agent-step.ts <checkout> node|wasm|embedded [hang]
 *
 * `node` is today's `NodeJj.layerAt`, `wasm` the published wasm engine with `WasmOnNode`'s overlay, and `embedded` this
 * experiment. Nothing else differs. `hang` stops inside the first attempt, to be killed; run it again to resume.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import { Action, EngineStore, Flow, Interpreter, RetryPolicy } from "@smthrs/flows"
import { Jj } from "@smthrs/jj"
import * as NodeJj from "@smthrs/jj/node/NodeJj"
import * as KernelFileSystem from "@smthrs/kernel/FileSystem"
import { NodeRuntime } from "@smthrs/platform-node"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Schema from "effect/Schema"
import * as fs from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import * as WasmOnNode from "../bench/WasmOnNode.ts"
import * as EmbeddedJj from "../src/EmbeddedJj.ts"

const Work = Action.make("demo/work", { payload: {}, success: Schema.String })
const Run = Flow.make("demo/run", { payload: {}, success: Schema.String, body: () => Work.call({}) })

/** What every attempt finds when it starts. */
const look = (root: string): string =>
  JSON.stringify({
    main: fs.readFileSync(join(root, "main.txt"), "utf8").trim(),
    executable: fs.existsSync(join(root, "tool.sh")) && (fs.statSync(join(root, "tool.sh")).mode & 0o100) !== 0,
    link: fs.lstatSync(join(root, "current")).isSymbolicLink(),
    debris: fs.existsSync(join(root, "debris"))
  })

/** An agent that rewrites a file, breaks a script and a link, leaves debris, and gives up on its first attempt. */
const step = (root: string, seen: Array<string>, hang: boolean) =>
  Action.make({
    name: "demo/edit",
    success: Schema.String,
    error: Schema.String,
    tier: "compensable",
    idempotencyKey: "demo/edit/v1",
    retryPolicy: RetryPolicy.make({ initialMs: 1, factor: 1, maxMs: 1, maxAttempts: 2 }),
    execute: Effect.suspend(() => {
      seen.push(look(root))
      if (seen.length > 1 || (!hang && fs.existsSync(join(root, ".flows/killed")))) return Effect.succeed("done")
      fs.writeFileSync(join(root, "main.txt"), "half an edit\n")
      fs.unlinkSync(join(root, "tool.sh"))
      fs.unlinkSync(join(root, "current"))
      fs.writeFileSync(join(root, "current"), "no longer a link\n")
      fs.mkdirSync(join(root, "debris"))
      fs.writeFileSync(join(root, "debris/note"), "left behind\n")
      if (!hang) return Effect.fail("the agent gave up")
      fs.writeFileSync(join(root, ".flows/killed"), "")
      console.log("HANGING")
      return Effect.never
    })
  })

/** The host's file system is what the engine's own sandbox needs; the checkout is edited in place, as an agent does. */
const host = Layer.mergeAll(
  NodeCrypto.layer,
  Layer.effect(
    FileSystem.FileSystem,
    Effect.map(FileSystem.FileSystem, (files) => KernelFileSystem.withIsolatedFileSystem(files))
  ).pipe(Layer.provide(NodeFileSystem.layer))
)

export const run = async (root: string, jj: Layer.Layer<Jj>, hang = false) => {
  const seen: Array<string> = []
  const flows = Interpreter.layer(Run).pipe(
    Layer.provideMerge(Work.toLayer(() => Effect.orDie(step(root, seen, hang)))),
    Layer.provideMerge(Action.layerImplementations)
  )
  const runtime = NodeRuntime.layer(
    {
      filename: join(root, ".flows/engine.db"),
      workspaceRoot: root,
      owner: { hostId: "demo" },
      isAlive: () => Effect.succeed(false)
    },
    EngineStore.StepBoundary.layer,
    EngineStore.WorkspaceSandbox.layerFileSystem(),
    flows
  ).pipe(Layer.provideMerge(Layer.merge(host, jj)), Layer.provideMerge(Logger.layer([])))
  const exit = await Effect.runPromiseExit(
    Run.execute({}, { executionId: "demo" }).pipe(Effect.provide(runtime), Effect.scoped)
  )
  const failure = Exit.isFailure(exit) ? (Cause.squash(exit.cause) as Error) : undefined
  return { outcome: Exit.isSuccess(exit) ? exit.value : `FAILED: ${failure!.message}`, attempts: seen }
}

export const adapters = {
  node: NodeJj.layerAt,
  wasm: (root: string) => Layer.sync(Jj)(() => WasmOnNode.make(root)),
  embedded: EmbeddedJj.layerAt
}

/** A synthetic checkout. */
export const checkout = (root: string): void => {
  fs.mkdirSync(join(root, "node_modules/.bin"), { recursive: true })
  fs.writeFileSync(join(root, "main.txt"), "good\n")
  fs.writeFileSync(join(root, "tool.sh"), "#!/bin/sh\n", { mode: 0o755 })
  fs.symlinkSync("main.txt", join(root, "current"))
  fs.writeFileSync(join(root, ".gitignore"), "node_modules/\n")
  fs.symlinkSync("../pkg/cli.js", join(root, "node_modules/.bin/pkg"))
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, adapter, hang] = process.argv.slice(2) as [string, keyof typeof adapters, string?]
  if (!fs.existsSync(root)) checkout(root)
  console.log(JSON.stringify(await run(root, adapters[adapter](root), hang === "hang"), null, 2))
  console.log("left behind", look(root))
}
