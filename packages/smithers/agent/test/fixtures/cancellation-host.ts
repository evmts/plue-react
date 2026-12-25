/**
 * One long-lived agent host, and what one cancelled run did to it.
 *
 * The host is the composition an operator cancels through: the live control
 * plane over `control.db`, the production executor (`AgentSession`) and the
 * SQLite-backed durable engine over `engine.db`, one process, many runs. Only
 * the model, the tool and the judge are scripted, so a trial needs no network
 * and answers the same way every time. The latency of a cancellation is the
 * runtime's own: nothing here says how fast a live provider stops.
 *
 * {@link trial} brings a run to one {@link Point}, cancels it through
 * `Control.cancel`, and times how long it takes to settle. It then checks what
 * the settlement left behind: both run rows, the terminal events, the
 * finalizers, the fibers still alive, what released work still did, and whether
 * the host completes another run. Whatever is wrong is a {@link Trial.faults}
 * line, so a fast answer from a host that skipped its cleanup never counts.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { Control, ControlLive, ControlRuntime, SqlControlRuntime } from "@smthrs/control"
import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as DatabaseMigrations from "@smthrs/database/Migrations"
import * as NodeDatabase from "@smthrs/database/node/NodeDatabase"
import * as StepBoundary from "@smthrs/engine-store/StepBoundary"
import * as WorkspaceSandbox from "@smthrs/engine-store/WorkspaceSandbox"
import * as FlowBinding from "@smthrs/harness/FlowBinding"
import * as Jj from "@smthrs/jj"
import { Migrations, SqlJournal } from "@smthrs/journal"
import * as Model from "@smthrs/model/Model"
import * as ModelEvent from "@smthrs/model/ModelEvent"
import type * as Route from "@smthrs/model/Route"
import { NotificationQueue } from "@smthrs/notifications"
import { NodeRuntime } from "@smthrs/platform-node"
import * as AtomicFileSystem from "@smthrs/platform-node/AtomicFileSystem"
import * as Descriptor from "@smthrs/registry/Descriptor"
import * as Registry from "@smthrs/registry/Registry"
import { Migrations as RunStoreMigrations, RunStore } from "@smthrs/run-store"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Metric from "effect/Metric"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import * as Agent from "../../src/Agent.ts"
import * as AgentSession from "../../src/AgentSession.ts"
import type * as FlowEngineLike from "../../src/FlowEngineLike.ts"
import { layer as scriptedCompletionJudge } from "../../src/ScriptedJudge.ts"
import * as Seat from "../../src/Seat.ts"
import * as SeatResolver from "../../src/SeatResolver.ts"
import * as Safety from "../Safety.ts"

/**
 * Where a run is when it is cancelled.
 *
 * - `model-stream`: the provider has streamed half a reply and stalled.
 * - `cell-call`: a cell's only tool call is executing.
 * - `fanout`: a cell awaits {@link fanoutCalls} calls at once. The harness runs
 *   a cell's calls one at a time, so some have settled, one is executing and
 *   the rest are still queued.
 * - `parked`: the run asked a person and parked, so no fiber is driving it.
 */
export type Point = "model-stream" | "cell-call" | "fanout" | "parked"

/** Every {@link Point}, in the order a run reaches them. */
export const points: ReadonlyArray<Point> = ["model-stream", "cell-call", "fanout", "parked"]

/** How many calls the `fanout` cell awaits together. */
export const fanoutCalls = 8

/** How many of them settle before the one the cancellation lands on. */
export const fanoutSettled = 3

const flowId = "agents/cancelled"

const cells: Readonly<Record<Exclude<Point, "model-stream">, string>> = {
  "cell-call": `await ctx.call("note/save", { text: "0" })
ctx.done("not cancelled")`,
  fanout:
    `await Promise.all(Array.from({ length: ${fanoutCalls} }, (_, i) => ctx.call("note/save", { text: String(i) })))
ctx.done("not cancelled")`,
  parked: `await ctx.call("ask", { question: "cancel me?", options: ["yes", "no"] })
await ctx.call("note/save", { text: "answered" })
ctx.done("not cancelled")`
}

/** The cell of the ordinary run that follows a cancellation. */
const followUpCell = `await ctx.call("note/save", { text: "follow-up" })
ctx.done("followed")`

/** What the scripted model and tool saw of the run in hand. */
interface Probe {
  /** Where the run stalls; absent for a run that is left to complete. */
  readonly point: Point | undefined
  /** Opens when the stalled work is in flight. */
  readonly entered: Deferred.Deferred<void>
  /** Opened once the run has settled: work that outlived it runs on. */
  readonly gate: Deferred.Deferred<void>
  modelCalls: number
  toolCalls: number
  /** Side effects, in order. One after the gate opened is late. */
  readonly effects: Array<string>
  /** When each stalled piece of work ran its finalizer. */
  readonly finalized: Array<number>
}

const makeProbe = (point: Point | undefined): Probe => ({
  point,
  entered: Deferred.makeUnsafe<void>(),
  gate: Deferred.makeUnsafe<void>(),
  modelCalls: 0,
  toolCalls: 0,
  effects: [],
  finalized: []
})

/** Announces itself, waits for the gate, and records when it was finalized. */
const stalled = (probe: Probe, effect: string): Effect.Effect<void> =>
  Effect.acquireUseRelease(
    Deferred.succeed(probe.entered, void 0),
    () => Effect.andThen(Deferred.await(probe.gate), Effect.sync(() => void probe.effects.push(effect))),
    () => Effect.sync(() => void probe.finalized.push(performance.now()))
  )

const reply = (cell: string): ReadonlyArray<ModelEvent.ModelEvent> => [
  ModelEvent.ModelEvent.TextStart({ type: "text-start", id: "reply" }),
  ModelEvent.ModelEvent.TextDelta({ type: "text-delta", id: "reply", text: "```cell\n" + cell + "\n```" }),
  ModelEvent.ModelEvent.TextEnd({ type: "text-end", id: "reply" }),
  ModelEvent.ModelEvent.Settle({ type: "settle", stopReason: "stop" })
]

/** The provider of the run in hand: its cell, or half of one and a stall. */
const scriptedModel = (current: () => Probe): Model.Model =>
  Model.make({
    stream: () =>
      Stream.suspend(() => {
        const probe = current()
        probe.modelCalls++
        if (probe.point !== "model-stream") {
          return Stream.fromIterable(reply(probe.point === undefined ? followUpCell : cells[probe.point]))
        }
        const [start, delta, end, settle] = reply(cells["cell-call"])
        return Stream.fromIterable([start!, delta!]).pipe(
          Stream.concat(Stream.fromEffectDrain(stalled(probe, "model"))),
          Stream.concat(Stream.fromIterable([end!, settle!]))
        )
      })
  })

const noteFlow = {
  capabilities: [],
  name: "note/save",
  description: "Save one line to the run's note log.",
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ saved: Schema.Number }),
  effects: { reads: [], writes: ["/notes/**"], mode: "expected", onConflict: "serialize", tier: "irreversible" }
} as const

/** The tool: saves a note, stalling on the call the run is cancelled in. */
const noteSource = (current: () => Probe) =>
  FlowBinding.source("test/notes", [
    FlowBinding.make({
      flow: noteFlow,
      handler: (input) =>
        Effect.suspend(() => {
          const probe = current()
          probe.toolCalls++
          const stalls = probe.point === "cell-call" || (probe.point === "fanout" && probe.toolCalls > fanoutSettled)
          return (stalls ? stalled(probe, input.text) : Effect.sync(() => void probe.effects.push(input.text))).pipe(
            Effect.map(() => ({ saved: probe.effects.length }))
          )
        })
    })
  ])

const prepared: Route.PreparedRequest = {
  routeId: "route-a",
  protocolId: "test-protocol",
  method: "POST",
  url: "https://example.invalid/v1/messages",
  publicHeaders: { "content-type": "application/json" },
  body: new TextEncoder().encode("{}"),
  bodyText: "{}"
}

const route: FlowEngineLike.RouteResolver = { prepare: () => Effect.succeed(prepared) }

const descriptor = new Descriptor.FlowDescriptor({
  name: flowId,
  description: "The agent that gets cancelled.",
  body: new Descriptor.BodyRefMarkdown({
    path: `/flows/${flowId}/flow.md`,
    baseDirectory: `/flows/${flowId}`,
    contentDigest: "a".repeat(64)
  }),
  input: new Descriptor.SchemaRefNone(),
  output: new Descriptor.SchemaRefNone(),
  model: Option.some("anthropic:test-model"),
  flows: [],
  capabilities: [],
  effects: { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "irreversible" },
  placement: Option.none(),
  modelInvocable: false,
  path: `/flows/${flowId}`,
  frontmatter: {},
  provenance: new Descriptor.Provenance({ source: "test", root: "/flows" })
})

const registry = Layer.succeed(Registry.Registry)(Registry.makeNoop({
  list: () => Effect.succeed([descriptor]),
  visible: () => Effect.succeed([]),
  get: () => Effect.succeed(descriptor),
  getOption: (name) => Effect.succeed(name === flowId ? Option.some(descriptor) : Option.none()),
  loadBody: () =>
    Effect.succeed(
      new Descriptor.FlowBodyPrompt({ text: "Work until you are stopped.", baseDirectory: `/flows/${flowId}` })
    )
}))

const jj = Jj.layerNoop({
  snapshot: () => Effect.succeed({ commitId: "cancellation", changeId: "cancellation" }),
  restore: () => Effect.void,
  diff: () => Effect.succeed("")
})

const hostLayer = (root: string, current: () => Probe) => {
  const executor = AgentSession.layer({
    quotaPolicy: Safety.quotaPolicy,
    budget: Safety.budget,
    flows: [noteSource(current)],
    limits: { memoryBytes: 64 * 1024 * 1024, steps: 5_000_000 },
    maxFrames: 4
  }).pipe(
    Layer.provide(
      Layer.mergeAll(
        Agent.layer,
        SeatResolver.layer({
          resolve: (id) =>
            Effect.succeed(Seat.make({
              id,
              modelId: "test-model",
              model: scriptedModel(current),
              route,
              contextWindowTokens: SeatResolver.contextWindowTokensFor("test-model")
            }))
        }),
        scriptedCompletionJudge
      ).pipe(Layer.provide(Safety.layer))
    )
  )
  // The engine is built before the control runtime its own wakes are recorded
  // against, so the runtime is captured the way `NativeControl` captures it.
  let resumes: ControlRuntime.Service | undefined
  const bindControl = Layer.effectDiscard(Effect.map(ControlRuntime.ControlRuntime, (service) => {
    resumes = service
  }))
  const engine = NodeRuntime.layer(
    {
      filename: join(root, "engine.db"),
      workspaceRoot: root,
      owner: { hostId: "cancellation-host" },
      isAlive: () => Effect.succeed(false),
      requestResume: (runId) =>
        Effect.suspend(() => resumes === undefined ? Effect.void : Effect.ignore(resumes.requestResume(runId)))
    },
    StepBoundary.layer,
    WorkspaceSandbox.layerFileSystem(),
    executor
  ).pipe(Layer.provide([AtomicFileSystem.layer, NodeCrypto.layer, jj]))
  const controlStores = Layer.mergeAll(SqlJournal.layer({ capacity: 1024, overflow: "reject" }), RunStore.layer).pipe(
    Layer.provideMerge(DatabaseMigrations.layer([Migrations.set, RunStoreMigrations.set])),
    Layer.provideMerge(DurableWriter.layer()),
    Layer.provideMerge(NodeDatabase.layer({ filename: join(root, "control.db") }))
  )
  return ControlLive.layer.pipe(
    Layer.provideMerge(engine),
    Layer.provideMerge(bindControl.pipe(Layer.provideMerge(Layer.mergeAll(
      SqlControlRuntime.layer({
        owner: { hostId: "cancellation-host", pid: process.pid, nonce: "control" },
        flows: [{
          flowId,
          executionDigest: Descriptor.executionDigest(descriptor),
          description: descriptor.description,
          deployClass: false,
          envelope: { capabilities: [], flows: [], budget: {} }
        }],
        principal: { id: "local", kind: "operator" }
      }).pipe(Layer.orDie),
      NotificationQueue.layer,
      registry
    )))),
    Layer.provideMerge(Layer.merge(controlStores, NodeCrypto.layer))
  )
}

/** A run's row as each database holds it. */
interface Statuses {
  readonly control: string | undefined
  readonly engine: string | undefined
}

/** A host's two databases, read on connections of their own: what is committed, not what the host remembers. */
interface Records {
  readonly statuses: (runId: string) => Statuses
  /** How often each of the run's lifecycle events was journaled, an engine interrupt under its outcome. */
  readonly events: (runId: string) => Readonly<Record<string, number>>
}

const openRecords = (root: string): Effect.Effect<Records, never, Scope.Scope> =>
  Effect.gen(function*() {
    const open = (name: string) =>
      Effect.acquireRelease(
        Effect.sync(() => new DatabaseSync(join(root, name), { readOnly: true })),
        (database) => Effect.sync(() => database.close())
      )
    const control = yield* open("control.db")
    const engine = yield* open("engine.db")
    const status = "SELECT status FROM flows_runs WHERE run_id = ?"
    const controlStatus = control.prepare(status)
    const engineStatus = engine.prepare(status)
    // The executor and the control plane share the engine's journal.
    const events = engine.prepare(
      `SELECT event_type || COALESCE(':' || json_extract(payload_json, '$.outcome'), '') AS name, count(*) AS count
       FROM flows_journal_events
       WHERE run_id = ? AND (event_type LIKE 'control.run.%' OR event_type = 'flows.engine.interrupted')
       GROUP BY name`
    )
    return {
      statuses: (runId) => ({
        control: controlStatus.get(runId)?.["status"] as string | undefined,
        engine: engineStatus.get(runId)?.["status"] as string | undefined
      }),
      events: (runId) => Object.fromEntries(events.all(runId).map((row) => [row["name"], Number(row["count"])]))
    }
  })

/** How long a run may take to reach or leave a state before the trial is called hung. */
const patienceMs = 10_000

/** Checks `done` every `everyMs`, or at every turn of the event loop, and answers whether it held in time. */
const until = (done: () => boolean, everyMs = 0, withinMs = patienceMs): Effect.Effect<boolean> => {
  const deadline = performance.now() + withinMs
  const check: Effect.Effect<boolean> = Effect.suspend(() => {
    if (done()) return Effect.succeed(true)
    if (performance.now() > deadline) return Effect.succeed(false)
    return Effect.andThen(everyMs === 0 ? Effect.yieldNow : Effect.sleep(everyMs), check)
  })
  return check
}

/** A running host. */
export interface Host {
  /** Runs an effect on the host, its fibers counted with the host's own. */
  readonly run: <A, E>(effect: Effect.Effect<A, E, Control.Control>) => Effect.Effect<A, E>
  readonly records: Records
  /** Fibers alive now, and with no run in hand. */
  readonly liveFibers: () => number
  readonly idleFibers: number
  /** Makes the next run launched stall at `point`, or complete. */
  readonly script: (point: Point | undefined) => Probe
}

/**
 * Starts a host over the empty directory `root`, for as long as the scope.
 *
 * Every fiber the host starts, at any depth, is counted through Effect's own
 * `Metric.FiberRuntimeMetrics` hook, so an orphan is a count that never comes
 * back down to {@link Host.idleFibers}.
 */
export const make = (root: string): Effect.Effect<Host, unknown, Scope.Scope> => {
  let live = 0
  let current = makeProbe(undefined)
  const counted = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.provideService(effect, Metric.FiberRuntimeMetrics, {
      recordFiberStart: () => void live++,
      recordFiberEnd: () => void live--
    })
  return counted(Effect.gen(function*() {
    const services = yield* Layer.build(hostLayer(root, () => current))
    const records = yield* openRecords(root)
    // The lowest of a few readings, so one of the engine's periodic sweeps is not taken for the idle host.
    let idleFibers = live
    for (let reading = 0; reading < 20; reading++) {
      yield* Effect.sleep("5 millis")
      idleFibers = Math.min(idleFibers, live)
    }
    return {
      run: (effect) => counted(Effect.provide(effect, services)),
      records,
      liveFibers: () => live,
      idleFibers,
      script: (point) => current = makeProbe(point)
    }
  }))
}

let launches = 0

/** Plans, approves and runs the agent, and answers its run id. */
const launch = Effect.gen(function*() {
  const control = yield* Control.Control
  const card = yield* control.plan({ flowId, input: {} })
  yield* control.approve(card.approval)
  const receipt = yield* control.run({
    _tag: "Plan",
    planId: card.planId,
    digest: card.digest,
    envelope: card.envelope,
    idempotencyKey: `run:${launches++}`
  })
  if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
    return yield* Effect.die(new Error(`the launch was not accepted: ${receipt._tag}`))
  }
  return receipt.runId
})

/** What one cancelled run measured. Every duration is in milliseconds. */
export interface Trial {
  readonly point: Point
  readonly runId: string
  /** From the call of `Control.cancel` to the stalled work's finalizer; absent for a parked run, which has none. */
  readonly finalizedMs: number | undefined
  /** From the call of `Control.cancel` to its receipt. */
  readonly receiptMs: number
  /** From the call of `Control.cancel` until both databases hold the run as cancelled. */
  readonly settledMs: number
  /** From the call of `Control.cancel` until no fiber of the run is alive, read every millisecond. */
  readonly drainedMs: number
  /** From launch to completion of the ordinary run that followed on the same host. */
  readonly followUpMs: number
  /**
   * Whether `control.run.cancelled` was journaled twice.
   *
   * It has two writers, the run's own driver and `Control.cancel`, and `cancel`
   * writes it even when it finds the row already settled by the driver. Which
   * one comes first is a race, so this is counted rather than called a fault.
   */
  readonly repeated: boolean
  /** What the cancellation got wrong; empty for a correct one. */
  readonly faults: ReadonlyArray<string>
}

/** What a run cancelled at each point did before it stalled, and so all it may ever do. */
const expected: Readonly<
  Record<Point, { readonly toolCalls: number; readonly effects: ReadonlyArray<string>; readonly finalizers: number }>
> = {
  "model-stream": { toolCalls: 0, effects: [], finalizers: 1 },
  "cell-call": { toolCalls: 1, effects: [], finalizers: 1 },
  fanout: {
    toolCalls: fanoutSettled + 1,
    effects: Array.from({ length: fanoutSettled }, (_, call) => String(call)),
    finalizers: 1
  },
  parked: { toolCalls: 0, effects: [], finalizers: 0 }
}

/** How long a settled run's fibers get to wind down before they count as orphans. */
const drainMs = 3_000

/** How long released work gets to show a side effect it should not have. */
const lateWindow = "10 millis"

/**
 * Cancels one run at `point` and reports how long it took to settle and what
 * it got wrong. Trials share a host, so they run one at a time.
 */
export const trial = (host: Host, point: Point): Effect.Effect<Trial, unknown> =>
  host.run(Effect.gen(function*() {
    const control = yield* Control.Control
    const faults: Array<string> = []
    const expect = (what: string, actual: unknown, wanted: unknown): void => {
      const [is, should] = [JSON.stringify(actual), JSON.stringify(wanted)]
      if (is !== should) faults.push(`${what}: ${is}, expected ${should}`)
    }
    const both = (runId: string, status: string) => () => {
      const now = host.records.statuses(runId)
      return now.control === status && now.engine === status
    }
    const drained = Effect.gen(function*() {
      yield* until(() => host.liveFibers() <= host.idleFibers, 1, drainMs)
      return Math.max(0, host.liveFibers() - host.idleFibers)
    })

    const probe = host.script(point)
    const runId = yield* launch
    const reached = point === "parked"
      ? yield* until(both(runId, "suspended"), 1)
      : Option.isSome(yield* Effect.timeoutOption(Deferred.await(probe.entered), patienceMs))
    if (!reached) return yield* Effect.die(new Error(`the run never reached ${point}`))

    const cancelledAt = performance.now()
    const receipt = yield* control.cancel({ runId, idempotencyKey: `cancel:${runId}` })
    const receiptMs = performance.now() - cancelledAt
    yield* until(both(runId, "cancelled"))
    const settledMs = performance.now() - cancelledAt
    const orphans = yield* drained
    const drainedMs = performance.now() - cancelledAt
    expect("fibers outliving the run", orphans, 0)

    // Anything still waiting is let go now, and must have nothing left to do.
    yield* Deferred.succeed(probe.gate, void 0)
    yield* Effect.sleep(lateWindow)

    const followed = host.script(undefined)
    const relaunchedAt = performance.now()
    const nextRunId = yield* launch
    yield* until(both(nextRunId, "completed"), 1)
    const followUpMs = performance.now() - relaunchedAt
    expect("the following run", { ...host.records.statuses(nextRunId), effects: followed.effects }, {
      control: "completed",
      engine: "completed",
      effects: ["follow-up"]
    })
    expect("fibers outliving the following run", yield* drained, 0)

    // Read last, so a second terminal event or a late side effect had all of the above to arrive in.
    expect("receipt", [receipt._tag, "status" in receipt ? receipt.status : undefined], ["Terminal", "cancelled"])
    expect("rows", host.records.statuses(runId), { control: "cancelled", engine: "cancelled" })
    const events = Object.entries(host.records.events(runId))
      .filter(([name]) => !/^control\.run\.(accepted|running|waiting-approval)$/.test(name))
      .sort()
    const repeated = events.some(([name, count]) => name === "control.run.cancelled" && count === 2)
    expect("terminal events", events, [
      ["control.run.cancel-requested", 1],
      ["control.run.cancelled", repeated ? 2 : 1],
      ["flows.engine.interrupted:cancelled", 1]
    ])
    expect("model calls", probe.modelCalls, 1)
    expect("tool calls", probe.toolCalls, expected[point].toolCalls)
    expect("side effects", probe.effects, expected[point].effects)
    expect("finalizers", probe.finalized.length, expected[point].finalizers)
    const finalizedMs = probe.finalized[0] === undefined ? undefined : probe.finalized[0] - cancelledAt
    if (finalizedMs !== undefined && finalizedMs > settledMs) {
      faults.push(`the run settled after ${settledMs} ms, before its work was finalized after ${finalizedMs} ms`)
    }
    return { point, runId, finalizedMs, receiptMs, settledMs, drainedMs, followUpMs, repeated, faults }
  }))
