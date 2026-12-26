/**
 * The release flow as a command-line application.
 *
 *   app start|approve|status DIRECTORY [--shell]
 *
 * Compile it with `bun scripts/build.ts demo/app.ts release-app` and copy the
 * one file anywhere. By default each step runs this same executable as its
 * worker, so nothing else has to be installed; `--shell` uses /bin/sh instead.
 */
import { BunRuntime } from "@smthrs/platform-bun"
import { Effect, Logger } from "effect"
import * as Layer from "effect/Layer"
import * as ChildProcess from "effect/process/ChildProcess"
import { appendFileSync, mkdirSync } from "node:fs"
import { join, resolve } from "node:path"
import * as OneFileRuntime from "../src/OneFileRuntime.ts"
import { type Command, drive, registration, rules, type Verb } from "./release-flow.ts"

declare const FLOW_HOST: "today" | "current" | "native" | undefined
const variant = typeof FLOW_HOST === "undefined" ? (process.env.FLOW_HOST ?? "native") : FLOW_HOST
const compiled = Bun.main.startsWith("/$bunfs/")

if (process.argv[2] === "--worker") {
  const step = process.argv[3]!
  appendFileSync("executions.log", `${step}\n`)
  if (process.argv[4] !== undefined) await Bun.sleep(Number(process.argv[4]))
  console.log(`${step} done`)
  process.exit(0)
}

const verb = process.argv[2] as Verb
const directory = resolve(process.argv[3] ?? ".")
if (!["start", "approve", "status"].includes(verb)) throw new Error("usage: app start|approve|status DIRECTORY [--shell]")
mkdirSync(directory, { recursive: true })

const slow = process.env.FLOW_DEMO_STEP_MS
const command: Command = (step) =>
  process.argv.includes("--shell") || !compiled
    ? ChildProcess.make("/bin/sh", ["-c", `echo ${step} >> executions.log; sleep ${Number(slow ?? 0) / 1000}; echo ${step} done`], { cwd: directory })
    : ChildProcess.make(process.execPath, ["--worker", step, ...slow === undefined ? [] : [slow]], { cwd: directory })

const host = variant === "native" ? OneFileRuntime : BunRuntime
const report = await Effect.runPromise(
  drive(verb, directory).pipe(
    Effect.provide(host.layerHost({
      filename: join(directory, ".flows", "engine.db"),
      workspaceRoot: directory,
      owner: { hostId: "release-host" },
      rules
    }, registration(directory, command))),
    Effect.provide(process.env.FLOW_DEMO_LOGS === "1" ? Layer.empty : Logger.layer([])),
    Effect.scoped
  )
)
console.log(JSON.stringify(report))
process.exit(report.result?.startsWith("FAILED") ? 1 : 0)
