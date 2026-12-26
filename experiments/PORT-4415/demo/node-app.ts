/** The same release flow on the published Node host: `node demo/node-app.ts start|approve|status DIRECTORY`. */
import { NodeRuntime } from "@smthrs/platform-node"
import { Effect, Logger } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import { type Command, drive, registration, rules, type Verb } from "./release-flow.ts"

const verb = process.argv[2] as Verb
const directory = resolve(process.argv[3] ?? ".")
mkdirSync(directory, { recursive: true })
const command: Command = (step) =>
  ChildProcess.make("/bin/sh", ["-c", `echo ${step} >> executions.log; echo ${step} done`], { cwd: directory })
const report = await Effect.runPromise(
  drive(verb, directory).pipe(
    Effect.provide(NodeRuntime.layerHost({
      filename: join(directory, ".flows", "engine.db"),
      workspaceRoot: directory,
      owner: { hostId: "release-host" },
      rules
    }, registration(directory, command))),
    Effect.provide(Logger.layer([])),
    Effect.scoped
  )
)
console.log(JSON.stringify(report))
process.exit(report.result?.startsWith("FAILED") ? 1 : 0)
