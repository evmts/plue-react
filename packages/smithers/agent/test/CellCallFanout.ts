/**
 * One real agent run whose single cell issues `width` flow calls, shared by
 * `CellCallFanout.bench.ts` and `CellCallFanout.test.ts`.
 *
 * Everything below the model is the production composition: `Agent.run`, the
 * default zembed sandbox, the cell boundary and a real flow engine. Only the
 * provider is scripted: it answers one frame with one fixed cell. No live
 * model is involved, so nothing timed here is model latency.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import * as EngineStore from "@smthrs/engine-store/EngineStore"
import * as StepBoundary from "@smthrs/engine-store/StepBoundary"
import * as TestStores from "@smthrs/engine-store/test/TestStores"
import { Flow, FlowRuntime } from "@smthrs/flow"
import type * as AgentEvent from "@smthrs/harness/AgentEvent"
import * as FlowBinding from "@smthrs/harness/FlowBinding"
import * as Jj from "@smthrs/kernel/Jj"
import * as Model from "@smthrs/model/Model"
import * as ModelEvent from "@smthrs/model/ModelEvent"
import { Node } from "@smthrs/plan"
import * as Descriptor from "@smthrs/registry/Descriptor"
import * as Registry from "@smthrs/registry/Registry"
import { Effect, Exit, Layer, ManagedRuntime, Option, Schema, Scope, Stream } from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { expect } from "vitest"
import * as Agent from "../src/Agent.ts"
import { layer as scriptedCompletionJudge } from "../src/ScriptedJudge.ts"
import * as Seat from "../src/Seat.ts"
import * as SeatResolver from "../src/SeatResolver.ts"
import * as Safety from "./Safety.ts"

/**
 * How one cell asks for `width` units of the same work.
 *
 * - `sequential` awaits each `ctx.call` before issuing the next.
 * - `concurrent` issues every `ctx.call` at once under `Promise.all`.
 * - `batched` issues one call and lets its handler fan out on the host.
 * - `children` is `concurrent` over a markdown flow, so every call is a nested
 *   agent run with a model turn of its own.
 */
export type Shape = "sequential" | "concurrent" | "batched" | "children"

const cells: { readonly [S in Shape]: (width: number) => string } = {
  sequential: (width) =>
    `const answers = []
for (let index = 0; index < ${width}; index++) answers.push((await ctx.call("probe/tool", { index })).index)
ctx.done(JSON.stringify(answers))`,
  concurrent: (width) =>
    `const indexes = Array.from({ length: ${width} }, (_, index) => index)
const answers = await Promise.all(indexes.map((index) => ctx.call("probe/tool", { index })))
ctx.done(JSON.stringify(answers.map((answer) => answer.index)))`,
  batched: (width) =>
    `const indexes = Array.from({ length: ${width} }, (_, index) => index)
const answer = await ctx.call("probe/batch", { indexes })
ctx.done(JSON.stringify(answer.indexes))`,
  children: (width) =>
    `const indexes = Array.from({ length: ${width} }, (_, index) => index)
const answers = await Promise.all(indexes.map((index) => ctx.call("worker", { args: String(index) })))
ctx.done(JSON.stringify(answers.map(Number)))`
}

/** What one run did, as its events, its handlers and its engine saw it. */
export interface Observed {
  /** The indexes the cell completed with, in the order it returned them. */
  readonly answers: ReadonlyArray<number>
  /** The indexes the host worked on, in the order the work started. */
  readonly executed: ReadonlyArray<number>
  /** The most units of work the host had open at once. */
  readonly peak: number
  /** `performance.now()` when each unit of work started. */
  readonly startedAt: ReadonlyArray<number>
  /** The caller's call events in stream order, such as `started 0` then `success 0`. */
  readonly calls: ReadonlyArray<string>
  /** How many times the engine was asked to run each named action. */
  readonly dispatches: Readonly<Record<string, number>>
  readonly executionId: string
}

export type Engine = "memory" | "sqlite"

const jj = Jj.make({
  snapshot: () => Effect.succeed({ commitId: "fanout" as never, changeId: "fanout" as never }),
  restore: () => Effect.void,
  diff: () => Effect.succeed(""),
  workspaceAdd: () => Effect.void,
  workspaceForget: () => Effect.void,
  status: () => Effect.succeed("")
})

const sqlite = Layer.effect(FlowRuntime.FlowRuntime)(
  EngineStore.make({ owner: { hostId: "cell-call-fanout" }, journalSource: "cell-call-fanout" })
).pipe(
  Layer.provideMerge(
    Layer.mergeAll(TestStores.layerAt(":memory:"), StepBoundary.layerTest(), Layer.succeed(Jj.Jj)(jj))
  )
)

const agentOver = <A, E, R>(engine: Layer.Layer<A, E, R>) =>
  Agent.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(engine, Safety.layer, Agent.layerDefaults, scriptedCompletionJudge)),
    Layer.provideMerge(NodeCrypto.layer)
  )

/** Every service a run's body may use, whichever engine is below it. */
type Services =
  | Layer.Success<ReturnType<typeof agentOver<FlowRuntime.FlowRuntime, never, never>>>
  | FlowRuntime.FlowInstance

const Fanout = Flow.make("agent/test/cell-call-fanout", {
  payload: {},
  success: Schema.Void,
  error: Schema.Never,
  body: () => Node.succeed(undefined)
})

const childTask = "CHILD-TASK"

const worker = new Descriptor.FlowDescriptor({
  name: "worker",
  description: "Answers with its own index.",
  body: new Descriptor.BodyRefMarkdown({ path: "/flows/worker/flow.md", baseDirectory: "/flows/worker" }),
  input: new Descriptor.SchemaRefNone(),
  output: new Descriptor.SchemaRefNone(),
  model: Option.none(),
  flows: [],
  capabilities: [],
  effects: { reads: [], writes: [], mode: "hermetic", onConflict: "serialize", tier: "sealed" },
  placement: Option.none(),
  modelInvocable: true,
  path: "/flows/worker",
  frontmatter: {},
  provenance: new Descriptor.Provenance({ source: "test", root: "/flows" })
})

const registry = Registry.makeNoop({
  list: () => Effect.succeed([worker]),
  visible: () => Effect.succeed([worker]),
  getOption: (name) => Effect.succeed(name === worker.name ? Option.some(worker) : Option.none()),
  runPrompt: (_, input) => Effect.succeed(`${childTask} ${input.args}.`)
})

/** Answers a child with its own index, which `asked` sees first, and the caller with `source`. */
const scriptedModel = (source: string, asked: (child: number) => void) =>
  Model.make({
    stream: (request) =>
      Stream.suspend(() => {
        const child = new RegExp(`${childTask} (\\d+)\\.`).exec(JSON.stringify(request))
        if (child !== null) asked(Number(child[1]))
        const cell = child === null ? source : `ctx.done("${child[1]}")`
        return Stream.fromIterable([
          ModelEvent.ModelEvent.TextStart({ type: "text-start", id: "cell" }),
          ModelEvent.ModelEvent.TextDelta({ type: "text-delta", id: "cell", text: "```cell\n" + cell + "\n```" }),
          ModelEvent.ModelEvent.TextEnd({ type: "text-end", id: "cell" }),
          ModelEvent.ModelEvent.Settle({ type: "settle", stopReason: "stop" })
        ])
      })
  })

const route = {
  prepare: () =>
    Effect.succeed({
      routeId: "scripted",
      protocolId: "scripted",
      method: "POST" as const,
      url: "https://example.invalid/v1/messages",
      publicHeaders: {},
      body: new TextEncoder().encode("{}"),
      bodyText: "{}"
    })
}

const effects = { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "irreversible" } as const

/** Builds one engine and one agent host; every run is a fresh durable execution on them. */
export const makeHost = async (engine: Engine) => {
  const runtime = ManagedRuntime.make(engine === "memory" ? agentOver(FlowEngine.layerMemory) : agentOver(sqlite))
  const registration = Effect.runSync(Scope.make())
  let body: Effect.Effect<void, never, Services> = Effect.void
  await runtime.runPromise(Effect.gen(function*() {
    const flows = yield* FlowRuntime.FlowRuntime
    yield* flows.register(Fanout, () => Effect.suspend(() => body)).pipe(Scope.provide(registration))
  }))
  let runs = 0

  /** Runs one cell of `shape` to completion. `calls` raises the run's call cap. */
  const run = async (shape: Shape, width: number, options: { readonly calls?: number } = {}): Promise<Observed> => {
    const executionId = `fanout-${runs++}`
    const executed: Array<number> = []
    const startedAt: Array<number> = []
    const calls: Array<string> = []
    const dispatches: Record<string, number> = {}
    let answers: ReadonlyArray<number> = []
    let open = 0
    let peak = 0
    const start = (index: number) => {
      startedAt.push(performance.now())
      executed.push(index)
      peak = Math.max(peak, ++open)
    }
    // The yield is the only wait in the work, so two units that may overlap do.
    const work = (index: number) =>
      Effect.gen(function*() {
        start(index)
        yield* Effect.yieldNow
        open--
        return { index }
      })
    const observe = (event: AgentEvent.AgentEvent) =>
      Effect.sync(() => {
        if (event._tag === "cell-call-started") calls.push(`started ${event.call.identity.ordinal}`)
        if (event._tag === "cell-call-settled") calls.push(`${event.result.outcome} ${event.identity.ordinal}`)
        if (event._tag === "transition-applied" && event.transition._tag === "complete") {
          answers = JSON.parse(event.transition.output)
        }
      })
    body = Effect.gen(function*() {
      const flows = yield* FlowRuntime.FlowRuntime
      const agent = yield* Agent.Agent
      const counted: typeof flows = {
        ...flows,
        actionExecute: (action, attempt) => {
          dispatches[action.name] = (dispatches[action.name] ?? 0) + 1
          return flows.actionExecute(action, attempt)
        }
      }
      yield* agent.run({
        session: executionId,
        seat: Seat.make({
          id: "scripted:fanout",
          modelId: "fanout",
          model: scriptedModel(cells[shape](width), start),
          route,
          contextWindowTokens: 0
        }),
        prompt: "Fan out.",
        registry,
        capabilityEnvelope: [],
        flows: [
          FlowBinding.source("probe", [
            FlowBinding.make({
              flow: {
                name: "probe/tool",
                description: "Does one unit of work.",
                capabilities: [],
                input: Schema.Struct({ index: Schema.Int }),
                output: Schema.Struct({ index: Schema.Int }),
                effects
              },
              handler: ({ index }) => work(index)
            }),
            FlowBinding.make({
              flow: {
                name: "probe/batch",
                description: "Does many units of work at once.",
                capabilities: [],
                input: Schema.Struct({ indexes: Schema.Array(Schema.Int) }),
                output: Schema.Struct({ indexes: Schema.Array(Schema.Int) }),
                effects
              },
              handler: ({ indexes }) =>
                Effect.forEach(indexes, work, { concurrency: "unbounded" }).pipe(
                  Effect.map((done) => ({ indexes: done.map(({ index }) => index) }))
                )
            })
          ])
        ],
        children: {
          flows: [],
          seats: SeatResolver.makeNoop(),
          // A child's unit of work runs from its model request to its answer.
          observe: (_, event) => Effect.sync(() => void (event._tag === "resolved" && open--))
        },
        ...(options.calls === undefined ? {} : { limits: { calls: options.calls } }),
        maxFrames: 1
      }).pipe(Stream.runForEach(observe), Effect.provideService(FlowRuntime.FlowRuntime, counted))
    }).pipe(Effect.orDie)
    await runtime.runPromise(Effect.gen(function*() {
      const flows = yield* FlowRuntime.FlowRuntime
      yield* flows.execute(Fanout, { executionId, payload: {} })
    }))
    return { answers, executed, peak, startedAt, calls, dispatches, executionId }
  }

  /** How many attempt rows the durable engine holds for a run, by state. The memory engine has none. */
  const attemptRows = (executionId: string) =>
    runtime.runPromise(Effect.gen(function*() {
      const client = yield* Effect.serviceOption(SqlClient.SqlClient)
      if (Option.isNone(client)) return undefined
      const sql = client.value
      const rows = yield* sql<{ readonly state: string; readonly n: number }>`
        SELECT state, COUNT(*) AS n FROM flows_attempts WHERE run_id = ${executionId} GROUP BY state`
      return Object.fromEntries(rows.map((row) => [row.state, row.n]))
    }))

  const dispose = async () => {
    await Effect.runPromise(Scope.close(registration, Exit.void))
    await runtime.dispose()
  }

  return { run, attemptRows, dispose }
}

export type Host = Awaited<ReturnType<typeof makeHost>>

/** `run`'s dispatches less those of a run whose cell made no call. */
export const callDispatches = (run: Observed, idle: Observed): Record<string, number> =>
  Object.fromEntries(
    Object.entries(run.dispatches)
      .map(([name, count]) => [name, count - (idle.dispatches[name] ?? 0)] as const)
      .filter(([, count]) => count !== 0)
  )

/** Engine dispatches one leaf call costs: a steering check, two ledger records and the call itself. */
export const dispatchesPerCall = 4

/**
 * What must hold of every run, timed or not.
 *
 * The host settles a cell's calls one at a time in the order the cell issued
 * them, whichever way the cell awaits them (`Sandbox.driveCell`), so
 * `Promise.all` changes neither the order nor the peak. Work fanned out inside
 * one call does overlap, which is also what proves `peak` can see an overlap.
 */
export const expectContract = (run: Observed, idle: Observed, shape: Shape, width: number) => {
  const issued = Array.from({ length: width }, (_, index) => index)
  const calls = shape === "batched" ? issued.slice(0, 1) : issued
  expect(run.answers).toEqual(issued)
  expect(run.executed).toEqual(issued)
  expect(run.peak).toBe(shape === "batched" ? width : Math.min(width, 1))
  expect(run.calls).toEqual(calls.flatMap((ordinal) => [`started ${ordinal}`, `success ${ordinal}`]))
  if (shape === "children") return
  expect(callDispatches(run, idle)).toEqual({
    "harness/boundary/steering-before-call": calls.length,
    "harness/boundary/cell-call": 2 * calls.length,
    [`harness/cell-call/probe/${shape === "batched" ? "batch" : "tool"}`]: calls.length
  })
}
