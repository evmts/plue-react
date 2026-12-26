/**
 * Records one three-agent session from the real durable engine.
 *
 * Copy this file into `packages/smithers/gateway/test/` of a Smithers checkout
 * and run it with HANDOFF_PROBE_OUT set (see the pilot README). A lead run hands
 * control to three child runs in turn. Each child writes one file through the
 * production workspace sandbox; the last one then parks on a human question.
 * The children are scripted actions, not models. No journal record here is
 * written by hand: the output is the engine journal of all four runs.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { StepBoundary, WorkspaceSandbox } from "@smthrs/engine-store"
import { Action, Flow, HumanTask, Interpreter } from "@smthrs/flow"
import * as Journal from "@smthrs/journal/Journal"
import * as JournalEvent from "@smthrs/journal/JournalEvent"
import { Jj } from "@smthrs/kernel"
import { Node } from "@smthrs/plan"
import { NodeRuntime } from "@smthrs/platform-node"
import * as AtomicFileSystem from "@smthrs/platform-node/AtomicFileSystem"
import { Effect, FileSystem, Layer, Schema } from "effect"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"

const write = (tag: string, path: string) =>
  Action.make(tag, {
    payload: {},
    success: Schema.String,
    implementationVersion: "1",
    fileBoundary: { readSet: [], writeSet: [path], boundaryMode: "hard" },
    idempotencyKey: () => tag
  })
const WritePlan = write("probe/WritePlan", "docs/plan.md")
const WriteCode = write("probe/WriteCode", "src/retry.ts")
const WriteReview = write("probe/WriteReview", "docs/review.md")

const Planner = Flow.make("planner", {
  payload: {}, success: Schema.Unknown, error: Schema.Unknown, body: () => WritePlan.call({})
})
const Builder = Flow.make("builder", {
  payload: {}, success: Schema.Unknown, error: Schema.Unknown, body: () => WriteCode.call({})
})
const Reviewer = Flow.make("reviewer", {
  payload: {}, success: Schema.Unknown, error: Schema.Unknown,
  body: () =>
    WriteReview.call({}).pipe(Node.andThen(
      HumanTask.action.call({ name: "ship", kind: "confirm", prompt: "Ship the retry change?", maxAttempts: 1 })
    ))
})
const Lead = Flow.make("lead", {
  payload: {}, success: Schema.Unknown, error: Schema.Unknown,
  body: () => Planner.child({}).pipe(Node.andThen(Builder.child({})), Node.andThen(Reviewer.child({})))
})

const jj = Layer.succeed(Jj.Jj, Jj.make({
  snapshot: () => Effect.succeed({ commitId: "probe" as never, changeId: "probe" as never }),
  restore: () => Effect.void,
  diff: () => Effect.succeed(""),
  workspaceAdd: () => Effect.void,
  workspaceForget: () => Effect.void,
  status: () => Effect.succeed("")
}))

const body = (path: string) => () =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(path, `${path}\n`)
    return path
  }).pipe(Effect.orDie)

it("records three handoffs, their landed files and the open question", { timeout: 60_000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), "handoff-probe-"))
  const layer = NodeRuntime.layer(
    { filename: join(root, "engine.db"), workspaceRoot: root, owner: { hostId: "probe" }, isAlive: () => Effect.succeed(false) },
    StepBoundary.layer,
    WorkspaceSandbox.layerFileSystem(),
    Layer.mergeAll(
      WritePlan.toLayer(body("docs/plan.md") as never, { implementationVersion: "1" }),
      WriteCode.toLayer(body("src/retry.ts") as never, { implementationVersion: "1" }),
      WriteReview.toLayer(body("docs/review.md") as never, { implementationVersion: "1" }),
      HumanTask.layer,
      Interpreter.layer(Planner), Interpreter.layer(Builder), Interpreter.layer(Reviewer), Interpreter.layer(Lead)
    ).pipe(Layer.provideMerge(Action.layerImplementations)) as never
  ).pipe(Layer.provide([jj, NodeCrypto.layer, AtomicFileSystem.layer]))

  const program = Effect.gen(function*() {
    const journal = yield* Journal.Journal
    const read = (runId: string) =>
      journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 500 }).pipe(Effect.map((page) => page.entries))
    yield* Lead.execute({}, { executionId: "session-1", discard: true }) as Effect.Effect<unknown>
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const entries: Array<JournalEvent.Entry> = []
      const queue = ["session-1"]
      for (let index = 0; index < queue.length; index += 1) {
        for (const entry of yield* read(queue[index]!)) {
          entries.push(entry)
          const child = JSON.stringify(entry.payload).match(/"childRunId":"((?:[^"\\]|\\.)*)"/)?.[1]
          if (child !== undefined) {
            const id = JSON.parse(`"${child}"`) as string
            if (!queue.includes(id)) queue.push(id)
          }
        }
      }
      if (queue.length === 4 && entries.some((entry) => JSON.stringify(entry.payload).includes("\"reason\":\"approval\""))) {
        // The same work again, under a new run: what does a rewrite of identical bytes record?
        yield* Planner.execute({}, { executionId: "planner-again" }) as Effect.Effect<unknown>
        return { entries, again: yield* read("planner-again") }
      }
      yield* Effect.sleep("10 millis")
    }
    return yield* Effect.die("the session never reached its question")
  })
  type Recorded = { entries: Array<JournalEvent.Entry>; again: ReadonlyArray<JournalEvent.Entry> }
  const { again, entries } = await Effect.runPromise(
    Effect.scoped(program).pipe(Effect.provide(layer)) as Effect.Effect<Recorded>
  )
  const count = (type: string) => entries.filter((entry) => entry.eventType === type).length
  expect(count("flows.engine.diff-bundle-captured")).toBe(3)
  expect(count("flows.engine.copy-back-settled")).toBe(3)
  // Rewriting identical bytes is recorded as an empty bundle, so a receipt shows no change.
  expect(
    again.filter((entry) => entry.eventType === "flows.engine.diff-bundle-captured")
      .map((entry) => (entry.payload as { readonly changedPaths: unknown }).changedPaths)
  ).toEqual([[]])
  if (process.env.HANDOFF_PROBE_OUT !== undefined) {
    writeFileSync(
      process.env.HANDOFF_PROBE_OUT,
      `[\n${entries.map((entry) => JSON.stringify(entry)).join(",\n")}\n]\n`.replaceAll(root, "/workspace")
    )
  }
})
