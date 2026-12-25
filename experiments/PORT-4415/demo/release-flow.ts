/**
 * The user's program: build an artifact, wait for a person, then publish it.
 *
 * It names no runtime. `app.ts` runs it on a Bun host and `node-app.ts` on the
 * published Node host, against the same database.
 */
import { Capability, Permission } from "@smthrs/capability"
import { Action, DurableDeferred, Flow, FlowRuntime, Interpreter, RunStore } from "@smthrs/flows"
import { Cause, Effect, Exit, FileSystem, Layer, Option, Schema, Stream } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"

export const executionId = "release-1"

/** One command. Each real execution appends a line, so a repeat is visible. */
export type Command = (step: string) => ChildProcess.Command

const approval = DurableDeferred.make("release/approval", { success: Schema.String })
const Release = Action.make("release/run", { payload: {}, success: Schema.String, error: Schema.String })
export const flow = Flow.make("release/flow", {
  payload: {},
  success: Schema.String,
  error: Schema.String,
  body: () => Release.call({})
})

const recorded = (step: string, directory: string, command: Command) =>
  Action.make({
    name: `release/${step}`,
    success: Schema.String,
    error: Schema.String,
    tier: "sealed",
    idempotencyKey: `release/${step}/v1`,
    execute: Effect.gen(function*() {
      const spawner = yield* ChildProcessSpawner
      const files = yield* FileSystem.FileSystem
      const child = yield* spawner.spawn(command(step))
      const text = (stream: typeof child.stdout) => stream.pipe(Stream.decodeText(), Stream.mkString)
      const [printed, complaint, code] = yield* Effect.all(
        [text(child.stdout).pipe(Effect.map((all) => all.trim())), text(child.stderr), child.exitCode],
        { concurrency: "unbounded" }
      )
      // A sandbox that could not start is a failed command, not empty output.
      if (code !== 0) return yield* Effect.fail(`${step} exited ${code}: ${complaint.trim().slice(0, 300)}`)
      yield* files.writeFileString(join(directory, `${step}.receipt`), `${printed}\n`)
      return printed
    }).pipe(
      Effect.scoped,
      Effect.catchCause((cause) => Effect.fail(Cause.pretty(cause as Cause.Cause<unknown>).split("\n    at ")[0]!.slice(0, 600)))
    )
  })

export const registration = (directory: string, command: Command) =>
  Interpreter.layer(flow).pipe(
    Layer.provideMerge(Release.toLayer(() =>
      Effect.gen(function*() {
        const built = yield* recorded("build", directory, command)
        const approver = yield* DurableDeferred.await(approval)
        const published = yield* recorded("publish", directory, command)
        return `${built} | approved by ${approver} | ${published}`
      })
    )),
    Layer.provideMerge(Action.layerImplementations)
  )

/** The person running this program authorizes their own workspace. */
export const rules = [
  new Permission.Rule({
    effect: "allow",
    pattern: new Capability.CapabilityPattern({ action: "*", resource: "**" })
  })
]

export type Verb = "start" | "approve" | "status"

export interface Report {
  readonly verb: Verb
  readonly runtime: string
  readonly status: string
  readonly result: string | null
  readonly executions: ReadonlyArray<string>
}

export const drive = (verb: Verb, directory: string) =>
  Effect.gen(function*() {
    const runs = yield* RunStore.RunStore.RunStore
    if (verb === "start") yield* flow.execute({}, { executionId, discard: true })
    if (verb === "approve") {
      const engine = yield* FlowRuntime.FlowRuntime
      yield* engine.deferredDone(approval, {
        flowName: flow._tag,
        executionId,
        deferredName: approval.name,
        exit: Exit.succeed("a person")
      })
    }
    const settled = (row: { readonly status: string; readonly owner: unknown }) =>
      RunStore.RunStore.isTerminalRunStatus(row.status as never) ||
      (verb !== "approve" && row.status === "suspended" && row.owner === null)
    let row = yield* runs.get(executionId)
    for (let attempt = 0; attempt < 1_000 && !settled(row) && verb !== "status"; attempt++) {
      yield* Effect.sleep("10 millis")
      row = yield* runs.get(executionId)
    }
    const output = yield* flow.poll(executionId)
    const log = join(directory, "executions.log")
    const complete = Option.isSome(output) && output.value._tag === "Complete" ? output.value.exit : undefined
    const report: Report = {
      verb,
      runtime: process.versions.bun === undefined ? `node ${process.versions.node}` : `bun ${process.versions.bun}`,
      status: row.status,
      result: complete === undefined
        ? null
        : Exit.isSuccess(complete)
        ? String(complete.value)
        : `FAILED ${Cause.pretty(complete.cause as Cause.Cause<never>).split("\n    at ")[0]}`,
      executions: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []
    }
    return report
  })
