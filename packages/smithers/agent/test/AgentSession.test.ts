import { expectTypeOf } from "vitest"
/**
 * The composition root, end to end: control → executor → durable engine.
 *
 * One scenario carries the definition of done. A planned agent flow is
 * approved and run through the real `Control` service; the production
 * executor accepts the launch and executes the cell loop on the real durable
 * engine; frame zero makes a tool call through the real QuickJS sandbox; an
 * operator steer admitted through `Control.steer` is delivered at the frame
 * boundary; frame one's `ask` parks the run as `waiting-approval`, is
 * approved through `Control.approve` with the exact payload the executor
 * journaled, and the resumed run replays its settled prefix and completes.
 *
 * The scenario runs twice: once against a scripted model that records every
 * provider request, and once against `RecordedModel` replaying that fixture —
 * which proves the composition is deterministic enough to be driven entirely
 * from a recording, and that the recording is consumed in full.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as Capability from "@smthrs/capability/Capability"
import { Control, ControlError, ControlExecutor, ControlLive, ControlRuntime, ControlSchema } from "@smthrs/control"
import { DurableEngineState, type Service as EngineStateService } from "@smthrs/engine-store/DurableEngineState"
import * as RunInspection from "@smthrs/engine-store/RunInspection"
import * as StepBoundary from "@smthrs/engine-store/StepBoundary"
import * as WorkspaceSandbox from "@smthrs/engine-store/WorkspaceSandbox"
import { Action, Flow, FlowRuntime, HumanTask, Interpreter, Sleep } from "@smthrs/flow"
import * as Cell from "@smthrs/harness/Cell"
import type * as CellCalls from "@smthrs/harness/CellCalls"
import * as FlowBinding from "@smthrs/harness/FlowBinding"
import * as Jj from "@smthrs/jj"
import { Journal, JournalEvent } from "@smthrs/journal"
import * as TestJournal from "@smthrs/journal/test/TestJournal"
import * as CapabilitySet from "@smthrs/kernel/CapabilitySet"
import * as Evaluator from "@smthrs/model/Evaluator"
import * as Model from "@smthrs/model/Model"
import * as ModelError from "@smthrs/model/ModelError"
import * as ModelEvent from "@smthrs/model/ModelEvent"
import type * as ModelRequest from "@smthrs/model/ModelRequest"
import type * as Route from "@smthrs/model/Route"
import { NotificationQueue } from "@smthrs/notifications"
import { Node } from "@smthrs/plan"
import { NodeRuntime } from "@smthrs/platform-node"
import * as AtomicFileSystem from "@smthrs/platform-node/AtomicFileSystem"
import * as Descriptor from "@smthrs/registry/Descriptor"
import * as Executable from "@smthrs/registry/Executable"
import * as Registry from "@smthrs/registry/Registry"
import { RunStore } from "@smthrs/run-store"
import type * as Fixture from "@smthrs/testing/Fixture"
import type * as ModelLike from "@smthrs/testing/ModelLike"
import * as RecordedModel from "@smthrs/testing/RecordedModel"
import {
  Cause,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Layer,
  Logger,
  Option,
  Schedule,
  Schema,
  Stream,
  Tracer
} from "effect"
import * as SqlClient from "effect/sql/SqlClient"
import { mkdtempSync } from "node:fs"
import { rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, expect, it } from "vitest"
import * as Agent from "../src/Agent.ts"
import * as AgentSession from "../src/AgentSession.ts"
import type * as FlowEngineLike from "../src/FlowEngineLike.ts"
import { layer as scriptedCompletionJudge } from "../src/ScriptedJudge.ts"
import * as Seat from "../src/Seat.ts"
import * as SeatResolver from "../src/SeatResolver.ts"
import * as SeatRouter from "../src/SeatRouter.ts"
import legacyCompaction from "./fixtures/legacyCompaction.json" with { type: "json" }
import * as Safety from "./Safety.ts"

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

const agentDescriptor = new Descriptor.FlowDescriptor({
  name: "agents/notes",
  description: "The notes agent.",
  body: new Descriptor.BodyRefMarkdown({
    path: "/flows/agents/notes/flow.md",
    baseDirectory: "/flows/agents/notes",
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
  path: "/flows/agents/notes",
  frontmatter: {},
  provenance: new Descriptor.Provenance({ source: "test", root: "/flows" })
})

/** A flow that declares its own reasoning effort, overriding the host default. */
const effortDescriptor = new Descriptor.FlowDescriptor({
  ...agentDescriptor,
  name: "agents/effort",
  model: Option.some(["anthropic:test-model", "anthropic:backup"]),
  path: "/flows/agents/effort",
  frontmatter: { effort: "low" }
})

const moduleDescriptor = new Descriptor.FlowDescriptor({
  ...agentDescriptor,
  name: "agents/module",
  body: new Descriptor.BodyRefModule({ path: "/flows/agents/module/flow.ts", contentDigest: "b".repeat(64) }),
  path: "/flows/agents/module",
  model: Option.none(),
  flows: ["test/Module"]
})

/** A `flow.ts` whose `Flow.make` declares a typed prompt instead of a body. */
const typedDescriptor = new Descriptor.FlowDescriptor({
  ...agentDescriptor,
  name: "agents/typed",
  body: new Descriptor.BodyRefModule({ path: "/flows/agents/typed/flow.ts", contentDigest: "d".repeat(64) }),
  path: "/flows/agents/typed"
})

/** The unchanged unknown schema at the executable catalog's codec boundary. */
const moduleResult: Schema.Codec<unknown, unknown> = Schema.Unknown

/**
 * A prompt flow that declares no seat.
 *
 * This is the `smithers init` scaffold as rc.0 first shipped it: a markdown
 * body with no `model:` line. No agent host can ever run it, so the launch
 * refuses rather than answering `pending` and leaving the run accepted.
 */
const seatlessDescriptor = new Descriptor.FlowDescriptor({
  ...agentDescriptor,
  name: "agents/seatless",
  model: Option.none(),
  path: "/flows/agents/seatless"
})

/** A prompt flow that leaves its seat to Jev. */
const autoDescriptor = new Descriptor.FlowDescriptor({
  ...agentDescriptor,
  name: "agents/auto",
  model: Option.some(Seat.auto),
  path: "/flows/agents/auto"
})

/** A prompt flow that declares a role its host routes by the graph. */
const roleDescriptor = new Descriptor.FlowDescriptor({
  ...agentDescriptor,
  name: "agents/role",
  model: Option.some("coding/plan"),
  path: "/flows/agents/role"
})

/** A prompt flow with an ordered seat list: a primary and two fallbacks. */
const chainDescriptor = new Descriptor.FlowDescriptor({
  ...agentDescriptor,
  name: "agents/chain",
  model: Option.some(["anthropic:first", "anthropic:second", "anthropic:third"]),
  path: "/flows/agents/chain"
})

const descriptors = new Map([
  [agentDescriptor.name, agentDescriptor],
  [effortDescriptor.name, effortDescriptor],
  [moduleDescriptor.name, moduleDescriptor],
  [typedDescriptor.name, typedDescriptor],
  [seatlessDescriptor.name, seatlessDescriptor],
  [autoDescriptor.name, autoDescriptor],
  [roleDescriptor.name, roleDescriptor],
  [chainDescriptor.name, chainDescriptor]
])

const registryService = Registry.makeNoop({
  list: () =>
    Effect.succeed([
      agentDescriptor,
      effortDescriptor,
      moduleDescriptor,
      typedDescriptor,
      seatlessDescriptor,
      autoDescriptor,
      roleDescriptor,
      chainDescriptor
    ]),
  visible: () => Effect.succeed([]),
  get: (name) =>
    descriptors.has(name)
      ? Effect.succeed(descriptors.get(name)!)
      : Effect.flatMap(Registry.makeNoop().get(name), () => Effect.die("unreachable")),
  getOption: (name) => Effect.succeed(Option.fromNullishOr(descriptors.get(name))),
  loadBody: (name) =>
    Effect.succeed(
      name === moduleDescriptor.name || name === typedDescriptor.name
        ? new Descriptor.FlowBodyModule({ path: `/flows/${name}/flow.ts` })
        : new Descriptor.FlowBodyPrompt({ text: "Keep the note log tidy.", baseDirectory: "/flows/agents/notes" })
    )
})

const memoryFlows: ReadonlyArray<ControlRuntime.MemoryFlow> = [
  {
    flowId: "agents/notes",
    executionDigest: Descriptor.executionDigest(agentDescriptor),
    description: "The notes agent.",
    deployClass: false,
    // One valid read pattern and three malformed entries the composition
    // must drop rather than widen: no resource, a pattern-less name, and an
    // action outside the vocabulary. Nothing here grants `fs:write`, which
    // the envelope cases below rely on.
    envelope: {
      capabilities: ["fs:read:**", "fs:read", "single", "zz:yy:**"],
      flows: [],
      budget: {}
    }
  },
  {
    flowId: "agents/effort",
    executionDigest: Descriptor.executionDigest(effortDescriptor),
    description: "The notes agent, with its own declared reasoning effort.",
    deployClass: false,
    envelope: { capabilities: [], flows: [], budget: {} }
  },
  {
    flowId: "agents/module",
    executionDigest: Descriptor.executionDigest(moduleDescriptor),
    description: "An agent seat over a module body, which the harness refuses.",
    deployClass: false,
    envelope: { capabilities: ["fs:read:**"], flows: ["test/Module"], budget: {} }
  },
  {
    flowId: "agents/typed",
    executionDigest: Descriptor.executionDigest(typedDescriptor),
    description: "A flow.ts whose typed prompt the agent runs.",
    deployClass: false,
    envelope: { capabilities: [], flows: [], budget: {} }
  },
  {
    flowId: "agents/seatless",
    executionDigest: Descriptor.executionDigest(seatlessDescriptor),
    description: "A prompt flow with no model seat.",
    deployClass: false,
    envelope: { capabilities: [], flows: [], budget: {} }
  },
  {
    flowId: "agents/auto",
    executionDigest: Descriptor.executionDigest(autoDescriptor),
    description: "A prompt flow whose seat Jev picks.",
    deployClass: false,
    envelope: { capabilities: [], flows: [], budget: {} }
  },
  {
    flowId: "agents/role",
    executionDigest: Descriptor.executionDigest(roleDescriptor),
    description: "A prompt flow whose role its host routes.",
    deployClass: false,
    envelope: { capabilities: [], flows: [], budget: {} }
  },
  {
    flowId: "agents/chain",
    executionDigest: Descriptor.executionDigest(chainDescriptor),
    description: "A prompt flow with fallback seats.",
    deployClass: false,
    envelope: { capabilities: [], flows: [], budget: {} }
  },
  {
    flowId: "system/idle",
    description: "A flow no executor composition can run.",
    deployClass: false,
    envelope: { capabilities: [], flows: [], budget: {} }
  }
]

const noteFlow = {
  capabilities: [],
  name: "note/save",
  description: "Save one line to the run's note log.",
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ saved: Schema.Number }),
  effects: { reads: [], writes: ["/notes/**"], mode: "expected", onConflict: "serialize", tier: "irreversible" }
} as const

const checkFlow = {
  capabilities: [],
  name: "project/check",
  description: "Run the project's own check and report its exit code.",
  input: Schema.Struct({ command: Schema.String }),
  output: Schema.Struct({ exitCode: Schema.Number }),
  effects: { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "irreversible" }
} as const

const frameZero = `await ctx.call("project/check", { command: "npm test" })
const saved = await ctx.call("note/save", { text: "frame zero note" })
console.log("note saved")`

const frameOne = `const decision = await ctx.call("ask", { question: "publish the log?", options: ["yes", "no"] })
ctx.done("approved=" + decision.approved)`

const cellEvents = (source: string, id: string): ReadonlyArray<ModelEvent.ModelEvent> => [
  ModelEvent.ModelEvent.TextStart({ type: "text-start", id }),
  ModelEvent.ModelEvent.TextDelta({ type: "text-delta", id, text: "```cell\n" + source + "\n```" }),
  ModelEvent.ModelEvent.TextEnd({ type: "text-end", id }),
  ModelEvent.ModelEvent.Settle({ type: "settle", stopReason: "stop" })
]

interface Captured {
  readonly request: ModelRequest.ModelRequest
  readonly events: ReadonlyArray<ModelEvent.ModelEvent>
}

/** A scripted model that records the exact provider request of every frame. */
const capturing = (captured: Array<Captured>): Model.Model =>
  Model.make({
    stream: (request) =>
      Stream.suspend(() => {
        const source = captured.length === 0 ? frameZero : frameOne
        const events = cellEvents(source, `cell-${captured.length}`)
        captured.push({ request, events })
        return Stream.fromIterable(events)
      })
  })

const principal: ControlSchema.Principal = { id: "operator", kind: "test", stampedAt: 1 }

const steerBody = "steer: mention the weather"

interface StackOptions {
  readonly codeModeEngine?: AgentSession.Options["codeModeEngine"]
  readonly wrapEngineState?: ((state: EngineStateService) => EngineStateService) | undefined
  readonly reenterModules?: ReadonlyArray<string>
  readonly reentryCheckpoint?: AgentSession.Options["reentryCheckpoint"]

  readonly modules?: {
    readonly catalog: Executable.Catalog
    readonly layer: Layer.Layer<
      never,
      never,
      | Executable.Registration
      | NotificationQueue.NotificationQueue
      | import("effect/crypto/Digest").Digest
      | import("effect/crypto/SecureRandom").SecureRandom
      | FlowRuntime.FlowRuntime
      | import("@smthrs/flow").Action.Implementations
    >
  } | undefined
  /** The scripted resolver installed as the composition's `SeatResolver`. */
  readonly resolve: SeatResolver.Service["resolve"]
  readonly notes: Array<string>
  /** Commands the project-check flow was actually asked to run. */
  readonly checks?: Array<string> | undefined
  readonly gate: Deferred.Deferred<void>
  /** Completes when the test tool enters its gate, before its side effect. */
  readonly toolStarted?: Deferred.Deferred<void> | undefined
  /** Host flow sources bound beside the note and check flows. */
  readonly hostFlows?: ReadonlyArray<FlowBinding.Source> | undefined
  /** Omit the host flow sources entirely, exercising the executor's default. */
  readonly maxFrames?: number | undefined
  readonly promptRunner?: CellCalls.PromptRunner | undefined
  /** Whether the run's markdown calls run as nested children. */
  readonly markdownChildren?: boolean | undefined
  readonly registry?: Registry.Registry | undefined
  readonly bare?: boolean | undefined
  /** The host's reasoning-effort default, beneath a flow's own `effort:`. */
  readonly reasoningEffort?: ModelRequest.ReasoningEffort | undefined
  /** Whether the host's evaluator is a real judge. */
  readonly judged?: boolean | undefined
  /** The host's judge, in place of the scripted completion judge. */
  readonly judge?: Layer.Layer<Evaluator.Evaluator> | undefined
  /** The seat catalog an undeclared or `auto` seat is routed over. */
  readonly catalog?: SeatRouter.Service | undefined
  /** The roles the host routes by the graph. */
  readonly routedAs?: SeatResolver.Service["routedAs"]
  /** The host's own system text. */
  readonly system?: ReadonlyArray<string> | undefined
  readonly instructions?: AgentSession.Options["instructions"]
  /** Replaces methods of the control runtime the stack builds. */
  readonly wrapRuntime?: ((runtime: ControlRuntime.Service) => ControlRuntime.Service) | undefined
  /** What an in-run ask does on this host. */
  readonly asks?: "park" | "refuse" | undefined
  /** The host's opening-memory selection. */
  readonly memory?: AgentSession.Options["memory"]
  /** The engine's run reads, which let the executor retry a run from a step. */
  readonly inspection?: Layer.Layer<RunInspection.RunInspection, never, SqlClient.SqlClient> | undefined
}

/**
 * The full production stack: the live control plane, the real executor, and
 * the SQLite-backed durable engine composed by `flows/NodeRuntime`. The
 * control test journal remains deterministic, while the executor-facing flow
 * runtime uses the same production storage and startup ordering as NodeControl.
 */
const stack = (options: StackOptions) => {
  const root = mkdtempSync(join(tmpdir(), "flows-agent-session-"))
  engineRoots.add(root)
  const journal = TestJournal.layer()
  const notifications = NotificationQueue.layer.pipe(Layer.provide(journal))
  const memory = ControlRuntime.layerMemory({ flows: memoryFlows }).pipe(Layer.provide(NodeCrypto.layer))
  const wrap = options.wrapRuntime
  const runtime = wrap === undefined ? memory : Layer.effect(ControlRuntime.ControlRuntime)(
    Effect.map(ControlRuntime.ControlRuntime, (service) => ControlRuntime.make(wrap(service)))
  ).pipe(Layer.provide(memory))
  const registry = Layer.succeed(Registry.Registry)(options.registry ?? registryService)
  const noteSource = FlowBinding.source("test/notes", [
    FlowBinding.make({
      flow: noteFlow,
      handler: (input) =>
        (options.toolStarted === undefined ? Effect.void : Deferred.succeed(options.toolStarted, void 0)).pipe(
          Effect.andThen(Deferred.await(options.gate)),
          Effect.andThen(Effect.sync(() => {
            options.notes.push(input.text)
            return { saved: options.notes.length }
          }))
        )
    })
  ])
  const checkSource = FlowBinding.source("test/check", [
    FlowBinding.make({
      flow: checkFlow,
      handler: (input) =>
        Effect.sync(() => {
          options.checks?.push(input.command)
          return { exitCode: 0 }
        })
    })
  ])
  const registration = AgentSession.layer({
    codeModeEngine: options.codeModeEngine,
    reenterModules: options.reenterModules,
    reentryCheckpoint: options.reentryCheckpoint,
    quotaPolicy: Safety.quotaPolicy,
    budget: Safety.budget,
    flows: options.bare === true ? undefined : [noteSource, checkSource, ...(options.hostFlows ?? [])],
    limits: { memoryBytes: 64 * 1024 * 1024, steps: 5_000_000 },
    maxFrames: options.maxFrames ?? 4,
    promptRunner: options.promptRunner,
    markdownChildren: options.markdownChildren,
    reasoningEffort: options.reasoningEffort,
    judged: options.judged,
    system: options.system,
    instructions: options.instructions,
    asks: options.asks,
    memory: options.memory
  }).pipe(
    Layer.provide(
      options.wrapEngineState === undefined
        ? Layer.empty
        : Layer.effect(DurableEngineState)(Effect.map(DurableEngineState, options.wrapEngineState))
    ),
    Layer.provideMerge(Action.layerImplementations),
    Layer.provide(options.inspection ?? Layer.empty),
    Layer.provide(
      options.modules === undefined ? Layer.empty : Layer.merge(
        Layer.succeed(Executable.Catalog, options.modules.catalog),
        options.modules.layer
      )
    ),
    // The agent and the seat resolver are the executor's own dependencies;
    // everything else in its `Services` union comes from the engine stack.
    Layer.provide(
      Layer.mergeAll(
        Agent.layer,
        SeatResolver.layer({ resolve: options.resolve, routedAs: options.routedAs }),
        options.judge ?? scriptedCompletionJudge,
        options.catalog === undefined ? Layer.empty : SeatRouter.layer(options.catalog)
      ).pipe(
        Layer.provide(Safety.layer)
      )
    )
  )
  let snapshot = 0
  const jj = Jj.layerNoop({
    snapshot: () =>
      Effect.sync(() => {
        const id = `snapshot-${snapshot++}`
        return { commitId: id, changeId: id }
      }),
    restore: () => Effect.void,
    diff: () => Effect.succeed("")
  })
  // The control plane this engine reports its own wakes to, captured the way
  // `NativeControl` captures it: the engine layer is built before the control
  // runtime it will record against exists, and the record is what tells the
  // executor's park guard a clock fire or a settled child from its own sweep.
  let resumes: ControlRuntime.Service | undefined
  const bindControl = Layer.effectDiscard(
    Effect.map(ControlRuntime.ControlRuntime, (service) => {
      resumes = service
    })
  )
  const engine = NodeRuntime.layer(
    {
      filename: join(root, "engine.db"),
      workspaceRoot: root,
      owner: { hostId: "agent-session-test" },
      isAlive: () => Effect.succeed(false),
      requestResume: (runId) =>
        Effect.suspend(() => resumes === undefined ? Effect.void : Effect.ignore(resumes.requestResume(runId)))
    },
    StepBoundary.layer,
    WorkspaceSandbox.layerFileSystem(),
    registration
  ).pipe(Layer.provide([AtomicFileSystem.layer, NodeCrypto.layer, jj]))
  return ControlLive.layer.pipe(
    Layer.provideMerge(engine),
    Layer.provideMerge(
      bindControl.pipe(Layer.provideMerge(Layer.mergeAll(runtime, journal, notifications, registry)))
    ),
    Layer.provide(Action.layerImplementations)
  )
}

const engineRoots = new Set<string>()

afterEach(async () => {
  await Promise.all([...engineRoots].map((root) => rm(root, { recursive: true, force: true })))
  engineRoots.clear()
})

const seat = (model: Model.Model): SeatResolver.Service["resolve"] => (id) =>
  Effect.succeed(
    Seat.make({
      id,
      modelId: "test-model",
      model,
      route,
      contextWindowTokens: SeatResolver.contextWindowTokensFor("test-model")
    })
  )

/**
 * Waits for a run to reach a status by yielding, bounded by a count of turns.
 *
 * The bound is a hang detector, not a schedule: every attempt is one in-memory
 * read plus a microtask, so a generous count still fails a genuinely stuck run
 * in milliseconds. Five hundred was not generous enough — the two-run failure
 * case below needs roughly four times that on an unloaded machine and had been
 * failing outright — and a poll budget that a correct run can exhaust reports a
 * red the code did not earn.
 */
const awaitStatus = (
  runtime: ControlRuntime.Service,
  runId: string,
  status: ControlSchema.RunStatus,
  attempts = 20_000
): Effect.Effect<void, unknown> =>
  Effect.gen(function*() {
    const run = yield* runtime.getRun(runId)
    if (run.status === status) return
    if (attempts <= 0) {
      return yield* Effect.die(`run ${runId} never reached ${status} (still ${run.status})`)
    }
    yield* Effect.yieldNow
    return yield* awaitStatus(runtime, runId, status, attempts - 1)
  })

/** The catalog that registers `flow` as the `agents/module` body. */
const moduleCatalog = (flow: Executable.Executable["flow"]): Executable.Catalog => ({
  executables: [{
    descriptor: moduleDescriptor,
    input: undefined,
    delegate: "test/Module",
    lowered: { cache: undefined, placement: undefined, priority: undefined },
    invocation: (input) => ({
      flow: moduleDescriptor.name,
      input,
      prompt: "",
      model: null,
      placement: null,
      placementOptions: null,
      capabilities: [],
      flows: ["test/Module"]
    } as const),
    flow: flow,
    layer: Interpreter.layer(flow)
  }],
  refused: []
})

/**
 * Runs one registered module flow on the full stack and counts its claims.
 *
 * The agent run parks on the module's own execution, so every park this
 * exercises is one the executor refuses to re-enter unasked, and `claims` is
 * how many incarnations re-entered the agent body after that park: one per
 * legitimate wake, and none for a wake nobody asked for.
 */
const moduleRun = (options: {
  readonly flow: Executable.Executable["flow"]
  readonly registration: Layer.Layer<
    never,
    never,
    | Executable.Registration
    | import("effect/crypto/Digest").Digest
    | import("effect/crypto/SecureRandom").SecureRandom
    | FlowRuntime.FlowRuntime
    | Action.Implementations
  >
  readonly idempotencyKey: string
}): Effect.Effect<{ readonly claims: number }, unknown> =>
  Effect.gen(function*() {
    const catalog = moduleCatalog(options.flow)
    const gate = yield* Deferred.make<void>()
    return yield* Effect.gen(function*() {
      const control = yield* Control.Control
      const runtime = yield* ControlRuntime.ControlRuntime
      const journal = yield* Journal.Journal
      const card = yield* control.plan({ flowId: "agents/module", input: { plan: { changes: ["native"] } } })
      yield* control.approve(card.approval)
      const receipt = yield* control.run({
        _tag: "Plan",
        planId: card.planId,
        digest: card.digest,
        envelope: card.envelope,
        idempotencyKey: options.idempotencyKey
      })
      if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
        return yield* Effect.die("expected admission")
      }
      const runId = receipt.runId
      yield* awaitStatus(runtime, runId, "completed")
      const page = yield* journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 1_000 })
      return { claims: page.entries.filter((entry) => entry.eventType === "control.run.claimed").length }
    }).pipe(Effect.provide(stack({
      gate,
      notes: [],
      resolve: () => Effect.die("a module must not resolve a model seat"),
      modules: { catalog, layer: options.registration }
    })))
  }).pipe(Effect.scoped)

/**
 * Runs every other in-process fiber to a standstill, `times` over.
 *
 * The bound is a turn count, not a duration: a negative claim about a parked
 * run must not be a claim about how long a poll takes.
 */
const yieldTimes = (times: number): Effect.Effect<void> =>
  Effect.gen(function*() {
    if (times <= 0) return
    yield* Effect.yieldNow
    return yield* yieldTimes(times - 1)
  })

interface Outcome {
  readonly runId: string
  readonly requestedQuestion: string
  readonly approvals: number
  readonly agentTrail: ReadonlyArray<JournalEvent.Entry>
  /**
   * How many times the run was claimed for resume, which is how many
   * incarnations re-entered the agent body after a park.
   */
  readonly claims: number
  readonly resumeEvents: ReadonlyArray<
    { readonly eventType: string; readonly sequence: number; readonly sourceId: string }
  >
}

/**
 * Drives one complete run: plan → approve → run → steer → park on the ask →
 * approve the in-run request → resume → completed.
 *
 * The gate releases the frame-zero tool call only after the steer is
 * admitted, so the frame-boundary drain deterministically sees it.
 */
const drive = (
  gate: Deferred.Deferred<void>,
  decision: "approve" | "deny" = "approve",
  legacy = false,
  changedOnResume?: Descriptor.FlowDescriptor
): Effect.Effect<Outcome, unknown, Control.Control | ControlRuntime.ControlRuntime | Journal.Journal> =>
  Effect.gen(function*() {
    const control = yield* Control.Control
    const runtime = yield* ControlRuntime.ControlRuntime
    const journal = yield* Journal.Journal

    const card = yield* control.plan({ flowId: "agents/notes", input: { topic: "standups" } })
    yield* control.approve(card.approval)
    const receipt = yield* control.run({
      _tag: "Plan",
      planId: card.planId,
      digest: card.digest,
      envelope: card.envelope,
      idempotencyKey: "run:notes"
    })
    if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
      return yield* Effect.die("expected an accepted run")
    }
    const runId = receipt.runId

    yield* control.steer({
      runId,
      message: { messageId: "steer-1", runId, body: steerBody, principal, createdAt: 1 },
      idempotencyKey: "steer:1"
    })
    yield* Deferred.succeed(gate, void 0)

    // Frame one's ask parks the run and journals the exact approval payload
    // an operator replays through `smithers approve`.
    const requested = yield* control.watch({ runId }).pipe(
      Stream.filter((event) => event.kind === "control.approval.requested"),
      Stream.take(1),
      Stream.runCollect
    )
    const requestedPayload = requested[0]?.payload as {
      readonly question: string
      readonly payload: unknown
    }
    yield* awaitStatus(runtime, runId, "waiting-approval")

    const approval = Schema.decodeUnknownSync(ControlSchema.ApprovalPayload)(requestedPayload.payload)
    if (legacy) {
      // Put the incompatible record beyond the first page of session history.
      for (let index = 0; index < 1_000; index++) {
        yield* journal.emitDurableUnfenced(
          new JournalEvent.Input({
            runId: JournalEvent.RunId.make(runId),
            sourceId: JournalEvent.SourceId.make("legacy-fixture"),
            eventType: "telemetry",
            payload: { index }
          })
        )
      }
      yield* journal.emitDurableUnfenced(
        new JournalEvent.Input({
          runId: JournalEvent.RunId.make(runId),
          sourceId: JournalEvent.SourceId.make("legacy-fixture"),
          ...legacyCompaction
        })
      )
    }
    if (changedOnResume !== undefined) descriptors.set(agentDescriptor.name, changedOnResume)
    yield* decision === "approve" ? control.approve(approval) : control.deny(approval)
    // The legacy-journal regression measures the approval's own resume. A
    // second explicit operator request would test a second wake as well.
    if (!legacy) yield* control.resume({ runId, idempotencyKey: "resume:1" })
    yield* awaitStatus(runtime, runId, legacy || changedOnResume !== undefined ? "failed" : "completed")
    if (legacy || changedOnResume !== undefined) {
      // Status settles before the executor journals the failure. Wait for the
      // durable receipt rather than racing the body's finalizer with flush.
      yield* journal.stream({ runId: JournalEvent.RunId.make(runId) }).pipe(
        Stream.filter((entry) => entry.eventType === "control.run.failed"),
        Stream.take(1),
        Stream.runDrain
      )
    }

    yield* journal.flush
    const page = yield* journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 10_000 })
    return {
      runId,
      requestedQuestion: requestedPayload.question,
      approvals: page.entries.filter((entry) => entry.eventType === "control.approval.approved").length,
      agentTrail: page.entries.filter((entry) =>
        entry.eventType.startsWith("control.agent.") || entry.eventType === "control.run.failed"
      ),
      claims: page.entries.filter((entry) => entry.eventType === "control.run.claimed").length,
      resumeEvents: page.entries.filter((entry) =>
        entry.eventType.startsWith("control.run.") || entry.eventType.startsWith("control.approval.") ||
        entry.eventType === "control.steer.woke"
      ).map((entry) => ({ eventType: entry.eventType, sequence: entry.seq, sourceId: entry.sourceId }))
    }
  })

/**
 * Two frames that each stop on an `ask`, so one run parks twice and every
 * resume replays a longer prefix than the one before it.
 */
const askFrames = [
  `const first = await ctx.call("ask", { question: "publish the log?" })
console.log("first=" + first.approved)`,
  `const second = await ctx.call("ask", { question: "publish the report?" })
ctx.done("second=" + second.approved)`
]

/**
 * A scripted model that answers each frame the provider is actually asked for.
 *
 * A replayed frame never reaches the provider, so the number of recorded calls
 * is the frame index: the model hands back frame zero's cell once, frame one's
 * cell once, and the run's third incarnation asks it for nothing at all.
 */
const scripted = (sources: ReadonlyArray<string>, captured: Array<Captured>): Model.Model =>
  Model.make({
    stream: (request) =>
      Stream.suspend(() => {
        const events = cellEvents(sources[captured.length] ?? sources.at(-1)!, `cell-${captured.length}`)
        captured.push({ request, events })
        return Stream.fromIterable(events)
      })
  })

/**
 * Approves the nth in-run request of a run and resumes it.
 *
 * `watch` replays the run's committed history before it follows, so taking
 * `index` requests and reading the last is what names the request this park is
 * waiting on rather than the one the previous park already answered.
 */
const approvePark = (
  control: Control.Service,
  runtime: ControlRuntime.Service,
  runId: string,
  index: number
): Effect.Effect<string, unknown> =>
  Effect.gen(function*() {
    const requested = yield* control.watch({ runId }).pipe(
      Stream.filter((event) => event.kind === "control.approval.requested"),
      Stream.take(index),
      Stream.runCollect
    )
    const requestedPayload = requested[index - 1]?.payload as {
      readonly question: string
      readonly payload: unknown
    }
    yield* awaitStatus(runtime, runId, "waiting-approval")
    yield* control.approve(Schema.decodeUnknownSync(ControlSchema.ApprovalPayload)(requestedPayload.payload))
    yield* control.resume({ runId, idempotencyKey: `resume:${index}` })
    return requestedPayload.question
  })

/** Drives one run through two parks and two resumes, then reads its trail. */
const driveTwoParks: Effect.Effect<
  { readonly questions: ReadonlyArray<string>; readonly agentTrail: ReadonlyArray<JournalEvent.Entry> },
  unknown,
  Control.Control | ControlRuntime.ControlRuntime | Journal.Journal
> = Effect.gen(function*() {
  const control = yield* Control.Control
  const runtime = yield* ControlRuntime.ControlRuntime
  const journal = yield* Journal.Journal

  const card = yield* control.plan({ flowId: "agents/notes", input: {} })
  yield* control.approve(card.approval)
  const receipt = yield* control.run({
    _tag: "Plan",
    planId: card.planId,
    digest: card.digest,
    envelope: card.envelope,
    idempotencyKey: "run:two-parks"
  })
  if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
    return yield* Effect.die("expected an accepted run")
  }
  const runId = receipt.runId
  const first = yield* approvePark(control, runtime, runId, 1)
  const second = yield* approvePark(control, runtime, runId, 2)
  yield* awaitStatus(runtime, runId, "completed")

  yield* journal.flush
  const page = yield* journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 1_000 })
  return {
    questions: [first, second],
    agentTrail: page.entries.filter((entry) => entry.eventType.startsWith("control.agent."))
  }
})

const textOf = (request: ModelRequest.ModelRequest): string =>
  request.messages.flatMap((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])))
    .join("\n")

/**
 * A module that parks on a human ask and journals the answer it resumes with.
 *
 * Nothing in these tests answers it, so any entry past the ask is a re-drive
 * nobody requested.
 */
const unansweredAsk = () => {
  const answers: Array<unknown> = []
  const Answered = Action.make("test/UnansweredAsk", {
    payload: { answer: Schema.Json },
    success: Schema.Json,
    error: Schema.Never
  })
  const flow = Flow.make("agents/module", {
    payload: Executable.Payload,
    success: moduleResult,
    error: moduleResult,
    body: () =>
      HumanTask.action.call({ name: "ship-it", kind: "confirm", prompt: "Ship the change?", maxAttempts: 1 }).pipe(
        Node.bindPlanned(Node.capture({}, (answer) => Answered.call({ answer })))
      )
  })
  const catalog: Executable.Catalog = {
    executables: [{
      descriptor: moduleDescriptor,
      input: undefined,
      delegate: "test/Module",
      lowered: { cache: undefined, placement: undefined, priority: undefined },
      invocation: (input) => ({
        flow: moduleDescriptor.name,
        input,
        prompt: "",
        model: null,
        placement: null,
        placementOptions: null,
        capabilities: [],
        flows: ["test/Module"]
      } as const),
      flow,
      layer: Interpreter.layer(flow)
    }],
    refused: []
  }
  const registration = Layer.mergeAll(
    Interpreter.layer(flow),
    HumanTask.layer,
    Answered.toLayer(({ answer }) =>
      Effect.sync(() => {
        answers.push(answer)
        return answer
      })
    )
  )
  return { answers, catalog, registration }
}

describe("AgentSession", () => {
  it("preserves refusal scope and leaves live seat selection out of durable ordinals", () => {
    expect(AgentSession.trace(
      {
        _tag: "model-selected",
        eventType: "flows.harness.model-selected.v1",
        seat: "backup"
      } as Parameters<typeof AgentSession.trace>[0]
    )).toBeUndefined()
    const event = {
      _tag: "seat-failed-over",
      eventType: "flows.harness.seat-failed-over.v1",
      from: "primary",
      to: "backup",
      code: "quota_exceeded",
      retryAfterMillis: 10,
      quotaScope: "model",
      httpStatus: 429
    } as Parameters<typeof AgentSession.trace>[0]
    expect(AgentSession.trace(event)).toMatchObject({
      eventType: "control.agent.seat-failed-over",
      payload: { from: "primary", to: "backup", retryAfterMillis: 10, quotaScope: "model", httpStatus: 429 }
    })
  })

  it.each([false, true])("claim-demanded journal row carries usage and refused=%s", (refused) => {
    const usage = { inputTokens: 321, outputTokens: 17 }
    const event = {
      _tag: "claim-demanded",
      complete: 0.8,
      overclaims: 0.1,
      invented: 0.2,
      latencyMs: 12,
      usage,
      demanded: !refused,
      refused,
      currentDigest: "digest",
      nextFrame: 2
    } as Parameters<typeof AgentSession.trace>[0]
    expect(AgentSession.trace(event)).toMatchObject({
      eventType: "control.agent.claim-demanded",
      payload: { usage, demanded: !refused, refused }
    })
  })

  it.each(
    [
      [false, "zembed"],
      [true, "zembed"],
      [true, "quickjs"]
    ] as const
  )("settles a bounded run with markdown child=%s on %s", async (child, codeModeEngine) => {
    const rendered: Array<string> = []
    const childDescriptor = new Descriptor.FlowDescriptor({
      ...agentDescriptor,
      name: "review",
      modelInvocable: true
    })
    const childRegistry = Registry.makeNoop({
      ...registryService,
      visible: () => Effect.succeed([childDescriptor]),
      getOption: (name) =>
        name === "review"
          ? Effect.succeed(Option.some(childDescriptor))
          : registryService.getOption(name),
      runPrompt: (_name, input) => Effect.succeed(`Review ${input.args}`)
    })
    const model = Model.make({
      stream: () =>
        Stream.fromIterable(cellEvents(
          child
            ? `const answer = await ctx.call("review", { args: "notes" }); ctx.done(String(answer))`
            : `console.log("continue")`,
          "bounded"
        ))
    })
    const result = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const journal = yield* Journal.Journal
          const card = yield* control.plan({ flowId: "agents/notes", input: {} })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:bounded"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          // Wait for either terminal state so the pre-fix regression reports
          // the incorrect status directly instead of timing out.
          const terminal = (): Effect.Effect<ControlSchema.RunStatus, unknown> =>
            Effect.gen(function*() {
              const run = yield* runtime.getRun(receipt.runId!)
              if (run.status === "completed" || run.status === "failed") return run.status
              yield* Effect.sleep(Duration.millis(10))
              return yield* terminal()
            })
          const status = yield* terminal().pipe(Effect.timeout(Duration.seconds(20)))
          yield* journal.flush
          const page = yield* journal.entries({ runId: JournalEvent.RunId.make(receipt.runId), limit: 100 })
          return { runId: receipt.runId, status, entries: page.entries }
        }).pipe(Effect.provide(stack({
          resolve: seat(model),
          notes: [],
          gate,
          bare: true,
          maxFrames: 1,
          codeModeEngine,
          registry: childRegistry,
          promptRunner: ({ text }) =>
            Effect.sync(() => {
              rendered.push(text)
              return Cell.CallResult.new({ outcome: "success", value: "reviewed" })
            })
        })))
      }).pipe(Effect.scoped)
    )
    expect(rendered).toEqual(child ? ["Review notes"] : [])
    expect(result.status).toBe(child ? "completed" : "failed")
    if (!child) {
      const failure = result.entries.find((entry) => entry.eventType === "control.run.failed")
      expect(JSON.stringify(failure)).toContain("ended without a completed answer")
      expect(JSON.stringify(failure)).toContain("FramesExhausted")
      // Frames spent without an answer is the plan not converging: a replan, not a retry.
      expect(failure?.payload).toMatchObject({ fault: { class: "factory", tag: "FramesExhausted" } })
      // Read the durable settlement after scope closure, not just the control status.
      const database = new DatabaseSync(join([...engineRoots][0]!, "engine.db"), { readOnly: true })
      try {
        const row = database.prepare("SELECT state_json FROM flows_runs WHERE run_id = ?").get(result.runId)
        const state = JSON.parse(String(row?.state_json))
        expect(state.result).toMatchObject({ _tag: "Complete", exit: { _tag: "Failure" } })
        expect(JSON.stringify(state.result)).toContain("\"_tag\":\"FramesExhausted\"")
        expect(JSON.stringify(state.result)).toContain("\"frames\":1")
      } finally {
        database.close()
      }
    }
  })

  for (
    const [change, descriptor] of [
      [
        "prompt",
        new Descriptor.FlowDescriptor({
          ...agentDescriptor,
          body: new Descriptor.BodyRefMarkdown({
            path: agentDescriptor.body.path,
            baseDirectory: agentDescriptor.path,
            contentDigest: "b".repeat(64)
          })
        })
      ],
      ["model", new Descriptor.FlowDescriptor({ ...agentDescriptor, model: Option.some("openai:another-model") })],
      ["parameters", new Descriptor.FlowDescriptor({ ...agentDescriptor, frontmatter: { effort: "high" } })]
    ] as const
  ) {
    it(`refuses changed ${change} on resume before another model call or side effect`, async () => {
      const captured: Array<Captured> = []
      const notes: Array<string> = []
      try {
        const outcome = await Effect.runPromise(
          Effect.gen(function*() {
            const gate = yield* Deferred.make<void>()
            return yield* drive(gate, "approve", false, descriptor).pipe(
              Effect.provide(stack({ resolve: seat(capturing(captured)), notes, gate }))
            )
          }).pipe(Effect.scoped)
        )
        expect(captured).toHaveLength(2)
        expect(notes).toEqual(["frame zero note"])
        const failed = outcome.agentTrail.find((entry) => entry.eventType === "control.run.failed")
        expect(JSON.stringify(failed?.payload)).toContain("create and approve a new plan")
      } finally {
        descriptors.set(agentDescriptor.name, agentDescriptor)
      }
    })
  }

  it("refuses a pre-user-summary journal on resume before another live model call", { timeout: 30_000 }, async () => {
    const captured: Array<Captured> = []
    const notes: Array<string> = []
    const outcome = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* drive(gate, "approve", true).pipe(
          Effect.provide(stack({
            resolve: seat(capturing(captured)),
            notes,
            gate,
            // Give every notification seam a turn before the control claim
            // commits, as a real SQL round trip does. This exposes duplicate
            // admission without depending on machine load or a fixed sleep.
            wrapRuntime: (runtime) => ({
              ...runtime,
              resume: (runId, options) => yieldTimes(1_000).pipe(Effect.andThen(runtime.resume(runId, options)))
            })
          }))
        )
      }).pipe(Effect.scoped)
    )
    expect(captured).toHaveLength(2)
    expect(notes).toEqual(["frame zero note"])
    const failed = outcome.agentTrail.find((entry) => entry.eventType === "control.run.failed")
    expect(JSON.stringify(failed?.payload)).toContain("/harness/HarnessError")
    expect(JSON.stringify(failed?.payload)).toContain("predates harness journal format 2")
    expect(failed?.payload).toMatchObject({
      fault: { class: "bug", tag: "/harness/HarnessError/incompatible_journal" }
    })
    // The refusal is the operator's resume reading the history this test
    // wrote, and nothing else: one claim means the run sat on its ask until
    // the approval arrived, so no earlier incarnation was still inside the
    // body holding a copy of the journal from before the incompatible record
    // landed. When unrequested heartbeat rounds re-drove the park, this run
    // was claimed four times and whichever claim happened to consume the
    // approval decided whether the run failed or completed.
    expect(outcome.claims, JSON.stringify(outcome.resumeEvents)).toBe(1)
  })

  it("does not let a consumed approval delegation resume a later unanswered park", async () => {
    const captured: Array<Captured> = []
    let delegationSequence: number | undefined
    await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const executor = yield* ControlExecutor.ControlExecutor
          const journal = yield* Journal.Journal
          const card = yield* control.plan({ flowId: "agents/notes", input: {} })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:stale-approval"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) return yield* Effect.die("expected admission")
          const runId = receipt.runId
          const questions = () =>
            control.watch({ runId }).pipe(
              Stream.filter((event) => event.kind === "control.approval.requested")
            )
          const first = yield* questions().pipe(Stream.take(1), Stream.runCollect)
          yield* awaitStatus(runtime, runId, "waiting-approval")
          yield* control.approve(
            Schema.decodeUnknownSync(ControlSchema.ApprovalPayload)(
              (first[0]!.payload as { payload: unknown }).payload
            )
          )
          yield* questions().pipe(Stream.take(2), Stream.runDrain)
          yield* awaitStatus(runtime, runId, "waiting-approval")
          const claims = () =>
            journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 1_000 }).pipe(
              Effect.map((page) => page.entries.filter((entry) => entry.eventType === "control.run.claimed").length)
            )
          expect(delegationSequence).toBeDefined()
          expect(yield* claims()).toBe(1)
          expect(yield* executor.resumeRun({ runId, delegationSequence })).toBe("unknown")
          expect(yield* claims()).toBe(1)
          expect((yield* runtime.getRun(runId)).status).toBe("waiting-approval")
          expect(captured).toHaveLength(2)
        }).pipe(Effect.provide(stack({
          gate,
          notes: [],
          resolve: seat(scripted(askFrames, captured)),
          wrapRuntime: (runtime) => ({
            ...runtime,
            requestResume: (runId, options) =>
              runtime.requestResume(runId, options).pipe(
                Effect.tap((sequence) =>
                  Effect.sync(() => {
                    delegationSequence = sequence
                  })
                )
              )
          })
        })))
      }).pipe(Effect.scoped)
    )
  })

  it.each(["offers", "revalidation"] as const)("retains resume intent when reading %s fails", async (stage) => {
    const captured: Array<Captured> = []
    let fault = false
    let delegationSequence: number | undefined
    let underlying: ControlRuntime.Service | undefined
    await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const executor = yield* ControlExecutor.ControlExecutor
          const journal = yield* Journal.Journal
          const card = yield* control.plan({ flowId: "agents/notes", input: {} })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:resume-read-fault"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) return yield* Effect.die("expected admission")
          const runId = receipt.runId
          const questions = yield* control.watch({ runId }).pipe(
            Stream.filter((event) => event.kind === "control.approval.requested"),
            Stream.take(1),
            Stream.runCollect
          )
          yield* awaitStatus(runtime, runId, "waiting-approval")
          yield* control.approve(
            Schema.decodeUnknownSync(ControlSchema.ApprovalPayload)(
              (questions[0]!.payload as { payload: unknown }).payload
            )
          )
          const pending = yield* underlying!.pendingResumes
          expect(pending).toHaveLength(1)
          expect(pending[0]?.sequence).toBe(delegationSequence)
          expect((yield* underlying!.getRun(runId)).status).toBe("waiting-approval")
          const claims = () =>
            journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 1_000 }).pipe(
              Effect.map((page) => page.entries.filter((entry) => entry.eventType === "control.run.claimed").length)
            )
          expect(yield* claims()).toBe(0)
          fault = false
          expect(yield* executor.resumeRun({ runId: `${runId}-other`, delegationSequence })).toBe("unknown")
          expect(yield* executor.resumeRun({ runId, delegationSequence: delegationSequence! + 1 })).toBe("unknown")
          yield* executor.resumeRun({ runId, delegationSequence })
          yield* awaitStatus(runtime, runId, "completed")
          expect(yield* claims()).toBe(1)
          expect(yield* runtime.pendingResumes).toEqual([])
          expect(captured).toHaveLength(1)
        }).pipe(Effect.provide(stack({
          gate,
          notes: [],
          resolve: seat(scripted([
            "const answer = await ctx.call(\"ask\", { question: \"Ship?\" }); ctx.done(String(answer.approved))"
          ], captured)),
          wrapRuntime: (runtime) => {
            underlying = runtime
            const failure = () =>
              Effect.fail(
                new ControlError.PersistenceError({
                  operation: "resume-read",
                  message: "resume read failed"
                })
              )
            return {
              ...runtime,
              pendingResumes: Effect.suspend(() => fault && stage === "offers" ? failure() : runtime.pendingResumes),
              getRun: (runId) =>
                Effect.suspend(() => fault && stage === "revalidation" ? failure() : runtime.getRun(runId)),
              requestResume: (runId, options) =>
                runtime.requestResume(runId, options).pipe(
                  Effect.tap((sequence) =>
                    Effect.sync(() => {
                      delegationSequence = sequence
                      fault = true
                    })
                  )
                )
            }
          }
        })))
      }).pipe(Effect.scoped)
    )
  })

  it("resumes a newly forked execution under the child's identity even when the copied parent is terminal", async () => {
    let modelCalls = 0
    const model = Model.make({
      stream: () => {
        modelCalls++
        return Stream.fromIterable(cellEvents("ctx.done(\"child complete\")", "fork-cell"))
      }
    })
    const outcome = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const runs = yield* RunStore.RunStore
          const executor = yield* ControlExecutor.ControlExecutor
          const card = yield* control.plan({ flowId: "agents/notes", input: {} })
          yield* control.approve(card.approval)
          const parent = yield* runtime.launch(card.planId, card.digest, card.envelope)
          const child = yield* runtime.launch(card.planId, card.digest, card.envelope)
          if (parent._tag !== "Started" || child._tag !== "Started") return yield* Effect.die("expected approved runs")
          yield* runtime.writeStatus(parent.run.runId, yield* runtime.claimFence(parent.run.runId), "completed")
          yield* runtime.writeStatus(child.run.runId, yield* runtime.claimFence(child.run.runId), "parked")
          yield* runs.create(
            child.run.runId,
            JSON.stringify({
              version: 1,
              flowName: "agent/run",
              // A persisted execution without its capability ceilings cannot be
              // resumed safely, so the fork records the unrestricted group.
              capabilityCeilings: [[]],
              payload: { runId: parent.run.runId, planId: card.planId }
            })
          )
          // An operator resume claims its control row before delegating to the
          // executor; a fresh fork itself has no parkedBy process identity.
          yield* runtime.resume(child.run.runId)
          expect(yield* executor.resumeRun({ runId: child.run.runId })).toBe("resuming")
          yield* awaitStatus(runtime, child.run.runId, "completed")
          return { parent: yield* runtime.getRun(parent.run.runId), child: yield* runtime.getRun(child.run.runId) }
        }).pipe(Effect.provide(stack({ resolve: seat(model), notes: [], gate })))
      }).pipe(Effect.scoped)
    )
    expect(modelCalls).toBe(1)
    expect(outcome.parent.status).toBe("completed")
    expect(outcome.child.status).toBe("completed")
    expect(outcome.child.runId).not.toBe(outcome.parent.runId)
  })
  it("claims a running run it re-drives for a host that died, before executing it", async () => {
    const order: Array<string> = []
    const model = Model.make({
      stream: () =>
        Stream.suspend(() => {
          order.push("model")
          return Stream.fromIterable(cellEvents("ctx.done(\"taken over\")", "takeover"))
        })
    })
    const fences: Array<string> = []
    const outcome = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const card = yield* control.plan({ flowId: "agents/notes", input: {} })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:taken-over"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          yield* awaitStatus(runtime, receipt.runId, "completed")
          return yield* runtime.getRun(receipt.runId)
        }).pipe(Effect.provide(stack({
          resolve: seat(model),
          notes: [],
          gate,
          // The fence the executor asks for before it executes (the second;
          // the launch takes the first) names a dead host's claim, the way a
          // restarted host finds the run it took over.
          wrapRuntime: (runtime) => ({
            ...runtime,
            claimFence: (runId) =>
              Effect.suspend(() => {
                fences.push(runId)
                return fences.length === 2
                  ? Effect.fail(new ControlError.ClaimLost({ runId }))
                  : runtime.claimFence(runId)
              }),
            resume: (runId, options) =>
              runtime.resume(runId, options).pipe(
                Effect.tap(() => Effect.sync(() => order.push(`resume:${runId}`)))
              )
          })
        })))
      }).pipe(Effect.scoped)
    )
    expect(outcome.status).toBe("completed")
    expect(order).toEqual([`resume:${outcome.runId}`, "model"])
  })

  it("waits for a parked execution publication before resuming it", async () => {
    let polls = 0
    const parked = await Effect.runPromise(
      AgentSession.waitForParked(
        () => Effect.sync(() => (++polls === 1 ? Option.none() : Option.some({ _tag: "Suspended" }))),
        1
      )
    )
    expect(parked).toBe(true)
    expect(polls).toBe(2)
    await expect(Effect.runPromise(AgentSession.waitForParked(() => Effect.succeed(Option.none()), 0)))
      .resolves.toBe(false)
  })

  it("keeps cancellation and registration failures contained at the executor boundary", async () => {
    await expect(Effect.runPromise(AgentSession.preserveDriverInterrupt(() => Effect.fail("interrupted"))))
      .resolves.toBeUndefined()
    const interruptExit = await Effect.runPromiseExit(
      AgentSession.preserveDriverInterrupt(() => Effect.interrupt)
    )
    expect(Exit.isFailure(interruptExit) && Cause.hasInterruptsOnly(interruptExit.cause)).toBe(true)
    const failure = await Effect.runPromise(
      Effect.flip(AgentSession.registerDriver(() => Effect.fail("missing run"), "run-registration"))
    )
    expect(failure).toMatchObject({
      runId: "run-registration",
      message: "The run driver could not be registered for cancellation",
      cause: "missing run"
    })
    let failedDetail = ""
    await expect(Effect.runPromise(AgentSession.settleDriverFailure(
      Cause.fail("engine failed"),
      "run-failed",
      (detail) => Effect.sync(() => void (failedDetail = detail))
    )))
      .resolves.toBeUndefined()
    expect(failedDetail).toContain("engine failed")
    const statusFailure = await Effect.runPromiseExit(
      AgentSession.settleDriverFailure(
        Cause.fail("engine failed"),
        "run-failed",
        () => Effect.fail("status unavailable")
      )
    )
    expect(statusFailure).toMatchObject({ _tag: "Failure" })
    const interrupted = await Effect.runPromiseExit(
      AgentSession.settleDriverFailure(Cause.interrupt(1), "run-interrupted", () => Effect.void)
    )
    expect(interrupted._tag).toBe("Failure")
  })

  it("exports OpenTelemetry GenAI spans under the run's derived trace", { timeout: 30_000 }, async () => {
    const spans: Array<Tracer.NativeSpan> = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      }
    })
    const captured: Array<Captured> = []
    const outcome = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* drive(gate).pipe(
          Effect.provide(stack({ resolve: seat(capturing(captured)), notes: [], checks: [], gate, judged: true }))
        )
      }).pipe(Effect.scoped, Effect.provideService(Tracer.Tracer, tracer))
    )
    const traceId = AgentSession.traceId(outcome.runId)
    expect(traceId).toMatch(/^[0-9a-f]{32}$/)
    expect(AgentSession.traceId("another-run")).not.toBe(traceId)
    // The park and the resume are two attempts, each opening its own root
    // span, and both land in the one trace the run id names.
    const roots = spans.filter((span) => span.name === "smithers.run")
    expect(roots).toHaveLength(2)
    for (const root of roots) {
      expect(root.traceId).toBe(traceId)
      expect(Object.fromEntries(root.attributes)).toMatchObject({
        "smithers.run_id": outcome.runId,
        "smithers.flow": "agents/notes",
        "gen_ai.conversation.id": outcome.runId
      })
    }
    const agents = spans.filter((span) => span.name === "invoke_agent")
    expect(agents).toHaveLength(2)
    expect(Object.fromEntries(agents[0]!.attributes)).toEqual({
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.request.model": "test-model",
      "gen_ai.conversation.id": outcome.runId
    })
    const chats = spans.filter((span) => span.name === "chat test-model")
    expect(chats.length).toBeGreaterThanOrEqual(captured.length)
    expect(Object.fromEntries(chats[0]!.attributes)).toMatchObject({
      "gen_ai.operation.name": "chat",
      "gen_ai.request.model": "test-model",
      "gen_ai.response.finish_reasons": ["stop"]
    })
    const tool = spans.find((span) => span.name === "execute_tool project/check")!
    expect(Object.fromEntries(tool.attributes)).toMatchObject({
      "gen_ai.operation.name": "execute_tool",
      "gen_ai.tool.name": "project/check"
    })
    expect(tool.attributes.get("gen_ai.tool.call.id")).toMatch(/^cell-call-v1:/)
    for (const span of [...agents, ...chats, tool]) expect(span.traceId).toBe(traceId)
  })

  it("drives a 2-frame run through control → executor → engine, then replays it from the recorded fixture", {
    timeout: 30_000
  }, async () => {
    // Pass one: a scripted model records the exact request of every frame.
    const captured: Array<Captured> = []
    const notes: Array<string> = []
    const checks: Array<string> = []
    const outcome = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* drive(gate).pipe(
          Effect.provide(stack({ resolve: seat(capturing(captured)), notes, checks, gate, judged: true }))
        )
      }).pipe(Effect.scoped)
    )

    // Two provider calls, one per frame, and the resumed attempt replayed
    // both as sealed steps instead of asking the provider again.
    expect(captured).toHaveLength(2)
    // The host's judge arms the run it launches.
    expect(outcome.agentTrail.find((entry) => entry.eventType === "control.agent.discipline-armed")?.payload)
      .toMatchObject({ judged: true })
    // The host check flow ran exactly once, from the cell that called it: the
    // controller has no private way to run commands of its own.
    expect(checks).toEqual(["npm test"])
    // Per-call latency is journaled next to usage, so a benchmark can measure
    // seconds per call and not only per run.
    //
    // TWO calls, TWO rows. The park's resumed attempt re-executes both frames
    // and republishes every event in the replayed prefix, so this used to
    // journal four `model-settled` rows and a projection summing `usage`
    // over-counted a run's tokens once per park. Each trail event now carries
    // the identity `AgentSession.traceIdentity` derives from where it sits and
    // what it says: the frame, its ordinal within that frame, the frame's
    // cell, the event type, and the payload minus the observation metadata a
    // replay restamps. `UNIQUE (run_id, source_id, source_seq)` then refuses
    // the republished row. The divergent half of the same resume is asserted
    // below and is the property the fix turns on.
    //
    // The three routes recorded here before it stay closed:
    //
    // - Suppressing a replayed frame's events needs the harness to know a frame
    //   is replaying. `EngineLike.record` returns only the value, so the marker
    //   would need a port change, a probe boundary per frame, and a field on a
    //   published `AgentEvent`. It would still be wrong on the frame a
    //   resume lands in, which replays its model step and then produces genuinely
    //   new events after the steering drain that answered its park.
    // - A deterministic identity WITH a preflight read deadlocks. An explicit
    //   `sourceSeq` used to send `emitLossy` through `SqlJournal`'s
    //   `preflightExplicit`, which issued a SELECT before admission; the
    //   executor's exit flush runs inside the engine's write transaction, so
    //   that read waited on the writer that was waiting on it. Measured: 410 ms
    //   without the explicit sequence, no completion in 120 s with it. The
    //   identity was right and the plumbing was wrong: admission now reads
    //   nothing and the unique index answers at the insert, which is why this
    //   case runs in roughly the time it always did.
    // - A per-incarnation high-water count can read at the start of `body`,
    //   after activation commits and before `agent.run` opens a step
    //   transaction, so it does not reproduce that SELECT deadlock. Its
    //   ordinal premise is false, though. Emission is serial and deterministic
    //   only through the branch frontier. This parked attempt writes 21
    //   projected rows, while the resume shares only its first 18. Approval
    //   makes row 19 a new `cell-call-settled` instead of the old
    //   `permission-required`. The prototype skipped all 21: settlements fell
    //   from four to two, but the trail held 25 rows instead of the required
    //   28 and lost the new `cell-call-settled`, `cell-printed`, and
    //   `cell-settled`, including the only settled evidence for `ask`.
    // One record of what the launch input was rendered into, across a park and
    // a resume: the resumed attempt derives the same identity from the same
    // arguments, so the unique index refuses the second copy rather than the
    // trail growing a row per incarnation.
    const renderedArguments = outcome.agentTrail.filter((entry) => entry.eventType === "control.agent.prompt-rendered")
    expect(renderedArguments).toHaveLength(1)
    expect(renderedArguments[0]!.payload).toMatchObject({
      fields: ["topic"],
      arguments: "## topic\n\nstandups"
    })
    const settled = outcome.agentTrail.filter((entry) => entry.eventType === "control.agent.model-settled")
    expect(settled).toHaveLength(2)
    expect(
      settled.every((entry) =>
        typeof (entry.payload as { readonly durationMillis?: unknown }).durationMillis === "number"
      )
    ).toBe(true)
    // The resumed attempt's DIVERGENCE is journaled in full. The parked
    // attempt's frame one ended at `permission-required`; the approved attempt
    // answers the same `ask`, at the same ordinal of the same frame, with a
    // `cell-call-settled` and then runs the frame to its end. Both rows stand,
    // including the print and settlement the resumed frame produces.
    expect(outcome.agentTrail.map((entry) => entry.eventType)).toContain("control.agent.permission-required")
    const asks = outcome.agentTrail.filter((entry) =>
      entry.eventType === "control.agent.cell-call-settled" &&
      (entry.payload as { readonly flowName?: unknown }).flowName === "ask"
    )
    expect(asks).toHaveLength(1)
    // The live producer carries its durable dispatch identity through start,
    // permission park, replay and settlement; the control adapter must retain
    // it rather than correlating repeated flow names by timing.
    const callStarts = outcome.agentTrail.filter((entry) => entry.eventType === "control.agent.cell-call-started")
    const callSettlements = outcome.agentTrail.filter((entry) => entry.eventType === "control.agent.cell-call-settled")
    const ids = callStarts.map((entry) => (entry.payload as { readonly callId: string }).callId)
    expect(ids.every((id) => /^cell-call-v1:[0-9a-f]{64}$/.test(id))).toBe(true)
    expect(new Set(ids).size).toBe(ids.length)
    expect(callSettlements).toHaveLength(callStarts.length)
    for (const entry of callSettlements) {
      const settled = entry.payload as { readonly callId: string; readonly flowName: string }
      const matching = callStarts.filter((start) =>
        (start.payload as { readonly callId: string }).callId === settled.callId
      )
      expect(matching).toHaveLength(1)
      expect((matching[0]!.payload as { readonly flowName: string }).flowName).toBe(settled.flowName)
    }
    expect((asks[0]!.payload as { readonly value: { readonly approved: boolean } }).value.approved).toBe(true)
    for (const eventType of ["cell-printed", "cell-settled", "transition-applied"]) {
      expect(outcome.agentTrail.filter((entry) => entry.eventType === `control.agent.${eventType}`)).toHaveLength(2)
    }
    expect(outcome.agentTrail.filter((entry) => entry.eventType === "control.agent.permission-required")).toHaveLength(
      1
    )
    expect(outcome.agentTrail.filter((entry) => entry.eventType === "control.agent.steering-drained")).toHaveLength(2)
    // One row per identity: nothing was journaled twice, and nothing that the
    // resume produced was refused as a duplicate of something else.
    expect(new Set(outcome.agentTrail.map((entry) => entry.sourceSeq)).size)
      .toBe(outcome.agentTrail.length)
    // The steer admitted through Control.steer reached frame one's context at
    // the frame boundary, alongside the cell's own continuation insert.
    const frameOneText = textOf(captured[1]!.request)
    expect(frameOneText).toContain("note saved")
    expect(frameOneText).toContain(steerBody)
    // The QuickJS-sandboxed tool call executed exactly once across the park
    // and its resumed attempt.
    expect(notes).toEqual(["frame zero note"])
    // The in-run approval was requested with the question the cell asked, and
    // approving it resolved the token the resumed ask read.
    expect(outcome.requestedQuestion).toBe("publish the log?")
    expect(outcome.approvals).toBe(1)
    expect(outcome.agentTrail.length).toBeGreaterThan(0)
    expect(outcome.agentTrail.every((entry) => typeof (entry.payload as { readonly at?: unknown }).at === "number"))
      .toBe(true)

    // Pass two: the same scenario, driven entirely from the recording.
    const fixture: Fixture.Fixture = {
      calls: captured.map((call) => ({
        request: call.request as unknown as ModelLike.ModelRequestLike,
        model: "test-model",
        events: call.events as unknown as ReadonlyArray<ModelLike.ModelEventLike>
      }))
    }
    const replayNotes: Array<string> = []
    const replayed = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const replay = yield* RecordedModel.make(fixture)
        const model = Model.make({ stream: replay.model.stream as Model.Model["stream"] })
        const driven = yield* drive(gate).pipe(
          // Armed as the recording was, so the replayed requests teach its stance.
          Effect.provide(stack({ resolve: seat(model), notes: replayNotes, gate, judged: true }))
        )
        const unconsumed = yield* replay.controller.unconsumed()
        return { driven, unconsumed }
      }).pipe(Effect.scoped)
    )

    expect(replayNotes).toEqual(["frame zero note"])
    expect(replayed.driven.requestedQuestion).toBe("publish the log?")
    expect(replayed.driven.agentTrail.length).toBeGreaterThan(0)
    expect(
      replayed.driven.agentTrail.every((entry) => typeof (entry.payload as { readonly at?: unknown }).at === "number")
    ).toBe(true)
    // Every recorded call was matched and consumed: the recording drove the
    // whole loop, nothing was unscripted and nothing was left over.
    expect(replayed.unconsumed).toEqual([])
  })

  it("keeps one row per event across a second park, and journals what diverges", {
    timeout: 30_000
  }, async () => {
    const captured: Array<Captured> = []
    const outcome = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        // Nothing in these frames touches the gated tool, so the gate is open
        // from the start.
        yield* Deferred.succeed(gate, void 0)
        return yield* driveTwoParks.pipe(
          Effect.provide(stack({ resolve: seat(scripted(askFrames, captured)), notes: [], gate }))
        )
      }).pipe(Effect.scoped)
    )

    expect(outcome.questions).toEqual(["publish the log?", "publish the report?"])
    // Three incarnations, two provider calls: the second resume replays both
    // frames from their sealed steps and asks the provider for neither.
    expect(captured).toHaveLength(2)
    // The count a projection sums. Without a per-event identity this run
    // journals one `model-settled` for the first attempt, two more for the
    // attempt that answers the first ask, and two more again for the attempt
    // that answers the second: five rows for two calls, growing with every
    // park. A second resume is where a fix that only handles the first one
    // comes apart, so it is asserted separately from the single-park case.
    const settled = outcome.agentTrail.filter((entry) => entry.eventType === "control.agent.model-settled")
    expect(settled).toHaveLength(2)
    expect(new Set(outcome.agentTrail.map((entry) => entry.sourceSeq)).size)
      .toBe(outcome.agentTrail.length)
    // Both asks were answered after their park, and both answers survived:
    // dedup by identity refuses a republished row without touching the rows a
    // divergent resume adds.
    const asks = outcome.agentTrail.filter((entry) =>
      entry.eventType === "control.agent.cell-call-settled" &&
      (entry.payload as { readonly flowName?: unknown }).flowName === "ask"
    )
    expect(asks).toHaveLength(2)
    expect(
      outcome.agentTrail.filter((entry) => entry.eventType === "control.agent.permission-required")
    ).toHaveLength(2)
    expect(outcome.agentTrail.filter((entry) => entry.eventType === "control.agent.resolved")).toHaveLength(1)
  })

  it("journals each model request and each decision once across two parks, without moving any other row's identity", {
    timeout: 30_000
  }, async () => {
    const captured: Array<Captured> = []
    const outcome = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        yield* Deferred.succeed(gate, void 0)
        return yield* driveTwoParks.pipe(
          Effect.provide(stack({ resolve: seat(scripted(askFrames, captured)), notes: [], gate }))
        )
      }).pipe(Effect.scoped)
    )
    const trail = [...outcome.agentTrail].sort((left, right) => left.seq - right.seq)
    const typed = (eventType: string) => trail.filter((entry) => entry.eventType === eventType)

    // Three incarnations, two provider calls, two request records: the second
    // and third attempts republish the requests of every frame they replay, and
    // the unique index refuses each of them.
    expect(captured).toHaveLength(2)
    const requested = typed("control.agent.model-requested").map((entry) => entry.payload as Record<string, unknown>)
    expect(requested.map((payload) => [payload.frame, payload.attempt, payload.purpose])).toEqual([
      [0, 1, "frame"],
      [1, 1, "frame"]
    ])
    // Joined to its turn by what it says, not by where it sits.
    const runId = trail[0]!.runId
    expect(requested.every((payload) => payload.scope === runId)).toBe(true)
    // What the provider was actually asked, readable back: the request record
    // and the captured request agree on the conversation.
    // Each record holds what its call added, so counting what it shares with
    // the record before it and what it wrote gives the conversation back.
    expect(
      requested.map((payload) => (payload.prefixCount as number) + (payload.messages as ReadonlyArray<unknown>).length)
    ).toEqual(captured.map((call) => call.request.messages.length))
    // The second call keeps everything the first sent, its realm note
    // included, and the teaching did not change: what the two share and the
    // system text are written once. A replayed incarnation folds from the
    // first frame again, which is why the two records above are still two
    // after three of them.
    expect(requested[1]!.prefixCount).toBe(captured[0]!.request.messages.length)
    expect(requested.map((payload) => Object.hasOwn(payload, "system"))).toEqual([true, false])
    expect(requested[1]!.systemDigest).toBe(requested[0]!.systemDigest)
    expect(requested[0]).toMatchObject({
      seat: "anthropic:test-model",
      modelId: "test-model",
      routeId: "route-a",
      protocolId: "test-protocol",
      toolCount: 0
    })
    const traceRequest = (protocolId: string, changes: Record<string, unknown>) =>
      AgentSession.trace(
        {
          _tag: "model-requested",
          scope: runId,
          frame: 0,
          attempt: 1,
          purpose: "frame",
          seat: "test-model",
          binding: { ...prepared, protocolId },
          request: { ...captured[0]!.request, ...changes }
        } as unknown as Parameters<typeof AgentSession.trace>[0]
      )!.payload as Record<string, unknown>
    const chatgpt = traceRequest("openai-responses-chatgpt", { cacheKey: "frame-0" })
    expect(chatgpt).toMatchObject({ scope: runId, frame: 0, attempt: 1, cacheKey: "frame-0" })
    expect(traceRequest("openai-responses", { cacheKey: "response-key" }).cacheKey).toBe("response-key")
    const anthropic = traceRequest("anthropic-messages", { cacheKey: "not-sent", cacheBoundary: 1 })
    expect(anthropic).toMatchObject({ scope: runId, frame: 0, attempt: 1, cacheBoundary: 1 })
    expect(anthropic).not.toHaveProperty("cacheKey")
    expect(traceRequest("test-protocol", { cacheKey: "not-sent" })).not.toHaveProperty("cacheKey")

    // No model reads the completion: a session arms no claim judge (#3993),
    // so no attempt journals a reading or a decision to replay.
    expect(typed("control.agent.claim-demanded")).toEqual([])
    expect(typed("control.agent.decision-settled")).toEqual([])
    expect(new Set(trail.map((entry) => entry.sourceSeq)).size).toBe(trail.length)

    // The two records take no ordinal. Every other row of the first frame
    // carries the identity a producer that never wrote them derives for it, so
    // a run journaled before these records existed and resumed after still
    // deduplicates its whole recorded prefix. Walked up to the park, which is
    // as far as the first attempt's rows run unbroken.
    const material = (entry: JournalEvent.Entry): Record<string, unknown> => {
      const { at: _at, journalVersion: _version, ...rest } = entry.payload as Record<string, unknown>
      return rest
    }
    const additions = new Set(["control.agent.model-requested", "control.agent.decision-settled"])
    const opened = trail.findIndex((entry) => entry.eventType === "control.agent.turn-opened")
    const parked = trail.findIndex((entry) => entry.eventType === "control.agent.permission-required")
    let ordinal = 0
    let cell = ""
    const walked: Array<string> = []
    for (const entry of trail.slice(opened, parked + 1)) {
      if (additions.has(entry.eventType)) continue
      if (entry.eventType === "control.agent.cell-produced") cell = String(material(entry).digest)
      expect([entry.eventType, entry.sourceSeq]).toEqual([
        entry.eventType,
        AgentSession.traceIdentity(0, ordinal, cell, entry.eventType, material(entry))
      ])
      walked.push(entry.eventType)
      ordinal += 1
    }
    expect(walked.slice(0, 2)).toEqual(["control.agent.turn-opened", "control.agent.model-settled"])
    expect(walked.at(-1)).toBe("control.agent.permission-required")
  })

  it("settles resume events for runs it never launched without holding the bridge", { timeout: 30_000 }, async () => {
    const notes: Array<string> = []
    const outcome = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const journal = yield* Journal.Journal
          // Three resume events for runs no executor in this process launched
          // — a paused system flow, another process's run in a shared control
          // database. Without the not-found fast path each would hold the
          // single-concurrency resume bridge for its whole retry budget,
          // starving the genuine resume below past its completion wait.
          for (const foreign of ["foreign-1", "foreign-2", "foreign-3"]) {
            yield* journal.emitDurableUnfenced(
              new JournalEvent.Input({
                runId: JournalEvent.RunId.make(foreign),
                sourceId: JournalEvent.SourceId.make("/test/foreign-control"),
                eventType: "control.run.resume",
                payload: { runId: foreign, status: "accepted" }
              })
            )
          }
          return yield* drive(gate)
        }).pipe(Effect.provide(stack({ resolve: seat(capturing([])), notes, gate })))
      }).pipe(Effect.scoped)
    )

    expect(outcome.requestedQuestion).toBe("publish the log?")
    expect(notes).toEqual(["frame zero note"])
  })

  it("accepts nothing it cannot execute: a flow without an agent body stays pending", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const notes: Array<string> = []
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const card = yield* control.plan({ flowId: "system/idle", input: {} })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:idle"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          const events = yield* control.watch({ runId: receipt.runId }).pipe(
            Stream.take(2),
            Stream.runCollect
          )
          const run = yield* runtime.getRun(receipt.runId)
          return { kinds: events.map((event) => event.kind), status: run.status }
        }).pipe(Effect.provide(stack({ resolve: seat(capturing([])), notes, gate })))
      }).pipe(Effect.scoped)
    )

    expect(result.kinds).toEqual(["control.run.accepted", "control.run.pending"])
    expect(result.status).toBe("accepted")
  })

  it("delivers a denial to the resumed ask instead of parking forever", async () => {
    const notes: Array<string> = []
    const outcome = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* drive(gate, "deny").pipe(
          Effect.provide(stack({ resolve: seat(capturing([])), notes, gate }))
        )
      }).pipe(Effect.scoped)
    )

    // The denial resolved the token without approving it, so the resumed ask
    // answered `denied` and the run still completed.
    expect(outcome.approvals).toBe(0)
    expect(notes).toEqual(["frame zero note"])
    const asks = outcome.agentTrail.filter((entry) =>
      entry.eventType === "control.agent.cell-call-settled" &&
      (entry.payload as { readonly flowName?: unknown }).flowName === "ask"
    )
    expect(asks).toHaveLength(1)
    expect(asks[0]!.payload).toMatchObject({ value: { approved: false } })
    const resolved = outcome.agentTrail.filter((entry) => entry.eventType === "control.agent.resolved")
    expect(resolved.map((entry) => entry.payload)).toMatchObject([{ text: "approved=false" }])
  })

  /**
   * Runs one frame holding a single `ask`, approving the request it parks on
   * when `approve` is set, and reports how the run settled and what the cell
   * finished with.
   */
  const settleAsk = (input: string, approve: boolean) => {
    const frame = `const decision = await ctx.call("ask", ${input})
ctx.done(JSON.stringify(decision))`
    return Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        yield* Deferred.succeed(gate, void 0)
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const card = yield* control.plan({ flowId: "agents/notes", input: {} })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:decoded-ask"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          const runId = receipt.runId
          const questions = approve ? [yield* approvePark(control, runtime, runId, 1)] : []
          const settled = (attempts: number): Effect.Effect<ControlSchema.RunStatus, unknown> =>
            Effect.gen(function*() {
              const run = yield* runtime.getRun(runId)
              if (run.status === "completed" || run.status === "failed" || attempts <= 0) return run.status
              yield* Effect.yieldNow
              return yield* settled(attempts - 1)
            })
          const status = yield* settled(20_000)
          const requests = yield* control.watch({ runId }).pipe(
            Stream.takeUntil((event) => event.kind === "control.run.completed" || event.kind === "control.run.failed"),
            Stream.filter((event) => event.kind === "control.approval.requested"),
            Stream.runCollect
          )
          return { questions, requests: requests.length, status }
        }).pipe(Effect.provide(stack({ resolve: seat(scripted([frame], [])), notes: [], gate })))
      }).pipe(Effect.scoped)
    )
  }

  // The approval gate and the ask flow must name one request. The gate saw the
  // cell's raw input while the flow saw it decoded, so an input that decoding
  // changes (a JSON null for an omitted option, a key the schema drops) parked
  // on one request and read another, failing the run after the operator
  // answered (#4956).
  for (
    const [label, input] of [
      ["a null option", `{ question: "deploy?", options: null }`],
      ["an undeclared key", `{ question: "deploy?", context: "prod is red" }`]
    ] as const
  ) {
    it(`completes an approved ask whose input carries ${label}`, { timeout: 30_000 }, async () => {
      expect(await settleAsk(input, true)).toEqual({ questions: ["deploy?"], requests: 1, status: "completed" })
    })
  }

  it(
    "parks nothing on an ask the ask flow refuses, and lets the cell read the refusal",
    { timeout: 30_000 },
    async () => {
      expect(await settleAsk(`{ question: 5 }`, false)).toEqual({ questions: [], requests: 0, status: "completed" })
    }
  )

  it("durably cancels a driver blocked in a tool before its side effect runs", async () => {
    const notes: Array<string> = []
    const status = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const toolStarted = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const card = yield* control.plan({ flowId: "agents/notes", input: {} })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:cancelled-tool"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          // Wait until the first cell has entered `note/save`'s gate. This
          // makes the driver interruption deterministic rather than racing
          // the executor's asynchronous launch.
          yield* Deferred.await(toolStarted)
          // Cancelling must reach the durable engine, not merely change the
          // control row.
          yield* control.cancel({ runId: receipt.runId, idempotencyKey: "cancel:blocked-tool" })
          yield* Effect.yieldNow
          yield* Deferred.succeed(gate, void 0)
          yield* awaitStatus(runtime, receipt.runId, "cancelled")
          return (yield* runtime.getRun(receipt.runId)).status
        }).pipe(Effect.provide(stack({ resolve: seat(capturing([])), notes, gate, toolStarted })))
      }).pipe(Effect.scoped)
    )

    expect(status).toBe("cancelled")
    expect(notes).toEqual([])
  })

  it("parks a driver blocked in a tool on pause, records no cancellation, and resumes it", async () => {
    const notes: Array<string> = []
    const observed = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const toolStarted = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const runs = yield* RunStore.RunStore
          const card = yield* control.plan({ flowId: "agents/notes", input: {} })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:paused-tool"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          const runId = receipt.runId
          yield* Deferred.await(toolStarted)
          const paused = yield* control.pause({ runId, idempotencyKey: "pause:blocked-tool", reason: "lunch" })
          const afterPause = yield* runtime.getRun(runId)
          // Released after the pause: the interrupted round never reaches the
          // tool's side effect, so nothing is saved until the resume.
          yield* Deferred.succeed(gate, void 0)
          // The engine releases the interrupted round for reclaim, as it
          // releases one at shutdown: suspended, unowned, no cancel request.
          let engineRow = yield* runs.get(runId)
          for (let attempt = 0; attempt < 2_000 && engineRow.owner !== null; attempt++) {
            yield* Effect.sleep("1 millis")
            engineRow = yield* runs.get(runId)
          }
          const notesWhileParked = [...notes]
          yield* control.resume({ runId, idempotencyKey: "resume:blocked-tool" })
          // The resumed round re-runs frame zero's tool and reaches frame
          // one's ask: the execution moved on from where the pause stopped it.
          yield* awaitStatus(runtime, runId, "waiting-approval")
          return {
            paused: paused._tag,
            afterPause: afterPause.status,
            engine: { status: engineRow.status, owner: engineRow.owner },
            cancelRequested: engineRow.cancelRequestedAtMs,
            notesWhileParked,
            final: (yield* runtime.getRun(runId)).status
          }
        }).pipe(Effect.provide(stack({ resolve: seat(capturing([])), notes, gate, toolStarted })))
      }).pipe(Effect.scoped)
    )

    expect(observed.paused).toBe("Accepted")
    expect(observed.afterPause).toBe("parked")
    expect(observed.engine).toEqual({ status: "suspended", owner: null })
    expect(observed.cancelRequested).toBeNull()
    expect(observed.notesWhileParked).toEqual([])
    expect(observed.final).toBe("waiting-approval")
    expect(notes).toEqual(["frame zero note"])
  })

  it("refuses a prompt flow that declares no seat, instead of leaving the run accepted", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const notes: Array<string> = []
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const card = yield* control.plan({ flowId: "agents/seatless", input: {} })
          yield* control.approve(card.approval)
          const outcome = yield* Effect.exit(control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:seatless"
          }))
          const listed = yield* control.list({ _tag: "runs" })
          const runId = listed._tag === "runs" ? listed.items[0]?.runId : undefined
          return {
            refusal: Exit.isFailure(outcome)
              ? String(Cause.squash(outcome.cause))
              : "the launch was accepted",
            status: runId === undefined ? "no run" : (yield* runtime.getRun(runId)).status
          }
        }).pipe(Effect.provide(stack({ resolve: seat(capturing([])), notes, gate })))
      }).pipe(Effect.scoped)
    )

    // A flow with no seat can never run on any agent host, so the refusal
    // names the line to add rather than parking the run at `accepted` under an
    // owner nobody is running (release rehearsal, D1).
    expect(result.refusal).toContain("agents/seatless declares no model seat")
    expect(result.refusal).toContain("model:")
    expect(result.status).toBe("failed")
  })

  it.each(
    [
      "after settlement",
      "before settlement",
      "live parked host",
      "concurrent park",
      "code drift",
      "transient wait",
      "wait clears during completion"
    ] as const
  )(
    "re-enters settled module launches on the same control run: %s",
    async (timing) => {
      const seen: Array<unknown> = []
      const checkpoints: Array<{ runId: string; flowId: string; completed: number }> = []
      let retainedRunId = ""
      let completing = false
      let completionReads = 0
      const gate = Deferred.makeUnsafe<void>()
      const Read = Action.make("test/Reentry", { payload: {}, success: Schema.Json, error: Schema.Never })
      const flow = Flow.make("agents/module", {
        payload: Executable.Payload,
        success: moduleResult,
        error: moduleResult,
        body: () => Read.call({}).pipe(Node.map((value) => ({ value })))
      })
      const registration = Interpreter.layer(flow).pipe(Layer.provideMerge(
        Read.toLayer(() =>
          Effect.gen(function*() {
            const queue = yield* NotificationQueue.NotificationQueue
            const instance = yield* FlowRuntime.FlowInstance
            const runId = retainedRunId || "run-1"
            const drained = yield* queue.drain({
              runId,
              targetLineageId: runId,
              boundary: instance.executionId,
              wouldIdle: false
            })
            seen.push(drained)
            if (seen.length === 1 && timing === "before settlement") yield* Deferred.await(gate)
            return seen.length
          }).pipe(Effect.orDie)
        )
      ))
      const executable: Executable.Executable = {
        descriptor: moduleDescriptor,
        input: undefined,
        delegate: "test/Module",
        lowered: { cache: undefined, placement: undefined, priority: undefined },
        invocation: (
          input
        ) => ({
          flow: moduleDescriptor.name,
          input,
          prompt: "",
          model: null,
          placement: null,
          placementOptions: null,
          capabilities: [],
          flows: ["test/Module"]
        } as const),
        flow,
        layer: Interpreter.layer(flow)
      }
      const outcome = await Effect.runPromise(
        Effect.gen(function*() {
          return yield* Effect.gen(function*() {
            const control = yield* Control.Control
            const runtime = yield* ControlRuntime.ControlRuntime
            const journal = yield* Journal.Journal
            const card = yield* control.plan({ flowId: "agents/module", input: {} })
            yield* control.approve(card.approval)
            const receipt = yield* control.run({
              _tag: "Plan",
              planId: card.planId,
              digest: card.digest,
              envelope: card.envelope,
              idempotencyKey: "run:reentry"
            })
            if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
              return yield* Effect.die("expected admission")
            }
            const runId = receipt.runId
            retainedRunId = runId
            const engineState = yield* DurableEngineState
            const readWait = (): Effect.Effect<unknown, unknown> =>
              Effect.gen(function*() {
                const row = yield* engineState.waiting(runId)
                if (Option.isSome(row) && row.value.request !== undefined) return row.value.request
                yield* Effect.sleep("10 millis")
                return yield* readWait()
              })
            if (timing !== "before settlement") {
              yield* awaitStatus(runtime, runId, "parked")
              expect(yield* readWait().pipe(Effect.timeout("5 seconds"))).toEqual({ kind: "stack" })
            } else {
              const began = (): Effect.Effect<void> =>
                seen.length === 1 ? Effect.void : Effect.sleep("10 millis").pipe(Effect.andThen(Effect.suspend(began)))
              yield* began().pipe(Effect.timeout("20 seconds"))
              const executor = yield* ControlExecutor.ControlExecutor
              const refusal = yield* Effect.flip(executor.requestComplete!({ runId, receiptId: "too-early" }))
              expect(refusal.operation).toBe("AgentSession.requestComplete")
              const page = yield* journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 1000 })
              expect(page.entries.some((e) => e.eventType === "control.module.completion-requested")).toBe(false)
            }
            expect(seen).toHaveLength(1)
            const input = {
              runId,
              message: { messageId: "review-steer", runId, body: "Use backoff", principal, createdAt: 1 },
              idempotencyKey: "review-steer"
            }
            yield* control.steer(input)
            yield* control.steer(input)
            yield* Deferred.succeed(gate, void 0)
            const wait = (): Effect.Effect<void, unknown> =>
              Effect.gen(function*() {
                if (
                  seen.length === (timing === "code drift" ? 1 : 2) &&
                  (yield* runtime.getRun(runId)).status === "parked"
                ) return
                yield* Effect.sleep("10 millis")
                return yield* wait()
              })
            yield* wait().pipe(Effect.timeout("20 seconds"))
            expect(yield* readWait().pipe(Effect.timeout("5 seconds"))).toEqual({ kind: "stack" })
            yield* control.steer(input)
            yield* awaitStatus(runtime, runId, "parked")
            expect(yield* readWait().pipe(Effect.timeout("5 seconds"))).toEqual({ kind: "stack" })
            const executor = yield* ControlExecutor.ControlExecutor
            expect(executor.requestComplete).toBeDefined()
            completing = true
            yield* executor.requestComplete!({ runId, receiptId: "owner-merged" })
            yield* awaitStatus(runtime, runId, "completed")
            const terminal = yield* executor.requestComplete!({ runId, receiptId: "owner-merged" })
            expect(terminal._tag).toBe("Terminal")
            const page = yield* journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 1000 })
            return {
              run: yield* runtime.getRun(runId),
              launches: page.entries.filter((e) => e.eventType === "control.module.launched")
            }
          }).pipe(Effect.provide(stack({
            gate,
            notes: [],
            reenterModules: ["agents/module"],
            wrapEngineState: timing === "transient wait" || timing === "wait clears during completion"
              ? (state) => ({
                ...state,
                waiting: (id) => {
                  if (!completing) return state.waiting(id)
                  // First observe the real wait, then lose it at the atomic close check.
                  const read = ++completionReads
                  const missing = timing === "transient wait" ? read <= 5 : read === 2
                  return missing ? Effect.succeed(Option.none()) : state.waiting(id)
                }
              })
              : undefined,
            wrapRuntime: timing === "code drift" ?
              (runtime) => ({
                ...runtime,
                codeDrift: (runId) =>
                  seen.length > 0
                    ? Effect.succeed(
                      new ControlError.CodeDrift({ runId, flowId: "agents/module", recorded: "old", current: "new" })
                    )
                    : runtime.codeDrift(runId)
              }) :
              timing === "live parked host" || timing === "concurrent park" ?
              (runtime) => ({
                ...runtime,
                resume: (runId, options) =>
                  options?.scope === "launched"
                    ? Effect.fail(
                      new ControlError.ClaimLost({
                        runId,
                        reason: "The parked host is still alive",
                        ...(timing === "live parked host"
                          ? { parkedBy: { hostId: "agent-session-test", pid: 123 } }
                          : {})
                      })
                    )
                    : runtime.resume(runId, options)
              }) :
              undefined,
            reentryCheckpoint: (runId, flowId) =>
              Effect.sync(() => {
                checkpoints.push({ runId, flowId, completed: seen.length })
              }),
            resolve: () => Effect.die("module must not resolve a seat"),
            modules: {
              catalog: { executables: [executable], refused: [] },
              layer: registration
            }
          })))
        }).pipe(Effect.scoped)
      )
      if (timing === "transient wait") expect(completionReads).toBeGreaterThanOrEqual(6)
      if (timing === "wait clears during completion") expect(completionReads).toBeGreaterThanOrEqual(3)
      expect(outcome.run.status).toBe("completed")
      expect(checkpoints[0]).toEqual({ runId: retainedRunId, flowId: "agents/module", completed: 0 })
      if (timing === "code drift") expect(checkpoints).toHaveLength(1)
      else expect(checkpoints.some((entry) => entry.completed === 1)).toBe(true)
      expect(
        checkpoints.every((entry) =>
          entry.runId === retainedRunId && entry.flowId === "agents/module" && entry.completed >= 0
        )
      ).toBe(true)
      expect(outcome.launches.map((e) => e.payload)).toEqual(
        timing === "code drift" ? [expect.objectContaining({ ordinal: 0 })] : [
          expect.objectContaining({ ordinal: 0 }),
          expect.objectContaining({ ordinal: 1 })
        ]
      )
      expect(seen).toHaveLength(timing === "code drift" ? 1 : 2)
      if (timing !== "code drift") expect(JSON.stringify(seen[1])).toContain("Use backoff")
    },
    30_000
  )

  it("leaves a module pending when the host has no executable catalog", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const notes: Array<string> = []
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const card = yield* control.plan({ flowId: "agents/module", input: {} })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:module"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          const run = yield* runtime.getRun(receipt.runId)
          return run.status
        }).pipe(Effect.provide(stack({ resolve: seat(capturing([])), notes, gate })))
      }).pipe(Effect.scoped)
    )

    expect(result).toBe("accepted")
  })

  it.each<{
    delegate: string
    timedOut: boolean
    permanent?: boolean
    changed?: boolean
    sibling?: "before" | "after"
  }>([
    { delegate: "test/Module", timedOut: false },
    { delegate: "test/OutsideEnvelope", timedOut: false },
    { delegate: "test/Module", timedOut: true },
    { delegate: "test/OutsideEnvelope", timedOut: true },
    { delegate: "test/Module", timedOut: true, changed: true },
    { delegate: "test/Module", timedOut: false, permanent: true },
    { delegate: "test/Module", timedOut: false, sibling: "before" },
    { delegate: "test/Module", timedOut: false, sibling: "after" }
  ])(
    "checks module delegation to $delegate after catalog timeout: $timedOut (sibling: $sibling)",
    async ({ delegate, timedOut, permanent = false, changed = false, sibling }) => {
      const runnable = delegate === "test/Module" && !changed && !permanent
      const seen: Array<unknown> = []
      const Read = Action.make("test/ModuleRead", {
        payload: { input: Schema.Json },
        success: Schema.Json,
        error: Schema.Never
      })
      const flow = Flow.make("agents/module", {
        payload: Executable.Payload,
        success: moduleResult,
        error: moduleResult,
        body: ({ input }) => Read.call({ input: input ?? null }).pipe(Node.map((value) => ({ value })))
      })
      const executable: Executable.Executable = {
        descriptor: changed ?
          new Descriptor.FlowDescriptor({
            ...moduleDescriptor,
            body: new Descriptor.BodyRefModule({ path: "/flows/agents/module/flow.ts", contentDigest: "c".repeat(64) })
          }) :
          moduleDescriptor,
        input: undefined,
        delegate,
        lowered: { cache: undefined, placement: undefined, priority: undefined },
        invocation: (input) => ({
          flow: moduleDescriptor.name,
          input,
          prompt: "",
          model: null,
          placement: null,
          placementOptions: null,
          capabilities: [],
          flows: ["test/Module"]
        } as const),
        flow,
        layer: Interpreter.layer(flow)
      }
      let loads = 0
      const entries = timedOut || permanent ? [] : [executable]
      if (sibling !== undefined) {
        const other = {
          ...executable,
          descriptor: new Descriptor.FlowDescriptor({
            ...moduleDescriptor,
            body: new Descriptor.BodyRefModule({ path: "/flows/agents/module/flow.ts", contentDigest: "d".repeat(64) })
          })
        }
        if (sibling === "before") entries.unshift(other)
        else entries.push(other)
      }
      const refusals = timedOut || permanent ?
        [
          new Executable.ExecutableError({
            code: permanent ? "body_unavailable" : "load_timeout",
            flow: moduleDescriptor.name,
            delegate: "",
            available: [],
            message: permanent ? "Broken module body" : "Catalog load timed out"
          })
        ] :
        []
      const catalog: Executable.Catalog = {
        executables: entries,
        refused: refusals,
        load: () =>
          Effect.sync(() => {
            loads++
            entries.push(executable)
            refusals.splice(0)
            return executable
          })
      }
      const registration = Layer.merge(
        Interpreter.layer(flow),
        Read.toLayer(({ input }) =>
          Effect.gen(function*() {
            seen.push(input)
            return input
          })
        )
      )
      const result = await Effect.runPromise(
        Effect.gen(function*() {
          const gate = yield* Deferred.make<void>()
          return yield* Effect.gen(function*() {
            const control = yield* Control.Control
            const runtime = yield* ControlRuntime.ControlRuntime
            const card = yield* control.plan({ flowId: "agents/module", input: { plan: { changes: ["native"] } } })
            yield* control.approve(card.approval)
            const receipt = yield* control.run({
              _tag: "Plan",
              planId: card.planId,
              digest: card.digest,
              envelope: card.envelope,
              idempotencyKey: "run:native-module"
            })
            if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
              return yield* Effect.die("expected admission")
            }
            const terminal = (): Effect.Effect<ControlSchema.RunStatus, unknown> =>
              Effect.gen(function*() {
                const run = yield* runtime.getRun(receipt.runId!)
                if (run.status === "completed" || run.status === "failed") return run.status
                yield* Effect.sleep("10 millis")
                return yield* terminal()
              })
            return yield* terminal().pipe(Effect.timeout("20 seconds"))
          }).pipe(Effect.provide(stack({
            gate,
            notes: [],
            resolve: () => Effect.die("a module must not resolve a model seat"),
            modules: { catalog, layer: registration }
          })))
        }).pipe(
          Effect.scoped,
          Effect.catch((error) => {
            if (runnable) return Effect.fail(error)
            expect(error).toMatchObject({
              message: expect.stringContaining(
                permanent
                  ? "Broken module body"
                  : changed
                  ? "matching its approved identity"
                  : "outside the approved flow envelope"
              )
            })
            return Effect.succeed("refused")
          })
        )
      )
      expect(result).toBe(runnable ? "completed" : "refused")
      expect(seen).toEqual(runnable ? [{ plan: { changes: ["native"] } }] : [])
      expect(loads).toBe(timedOut ? 1 : 0)
    },
    30_000
  )

  /**
   * A human wait answered through `Control.signal`.
   *
   * That is the only way a `HumanTask` ask is ever answered: the gateway's
   * `Approval.Submit` routes a human-wait target to `Control.signal`
   * (`ControlExecutor.answerableWait`), `smithers signal` calls it directly,
   * and every flow-authored ask in `.smithers/flows/repository` parks on one. The answer
   * completes the engine's durable wait point; no approval token is decided,
   * so `ControlLive.decide` — the one caller of `ControlRuntime.requestResume`
   * — never runs.
   *
   * The run still has to be re-driven, exactly once. The executor refuses to
   * re-enter a `waiting-approval` run nobody asked for, so an answered ask has
   * to be the asking: one claim, the answer read by the resumed body, and the
   * run settled. Before the answer requested its own resume the run stayed
   * `waiting-approval` forever, which is a job that never resumes when the
   * person approves it.
   */
  it.each([false, true])("re-drives an answered module once after catalog timeout on resume: %s", async (timedOut) => {
    const answers: Array<unknown> = []
    const Answered = Action.make("test/SignalAnswered", {
      payload: { answer: Schema.Json },
      success: Schema.Json,
      error: Schema.Never
    })
    const flow = Flow.make("agents/module", {
      payload: Executable.Payload,
      success: moduleResult,
      error: moduleResult,
      body: () =>
        HumanTask.action.call({ name: "ship-it", kind: "confirm", prompt: "Ship the change?", maxAttempts: 1 }).pipe(
          Node.bindPlanned(Node.capture({}, (answer) => Answered.call({ answer })))
        )
    })
    const executable: Executable.Executable = {
      descriptor: moduleDescriptor,
      input: undefined,
      delegate: "test/Module",
      lowered: { cache: undefined, placement: undefined, priority: undefined },
      invocation: (input) => ({
        flow: moduleDescriptor.name,
        input,
        prompt: "",
        model: null,
        placement: null,
        placementOptions: null,
        capabilities: [],
        flows: ["test/Module"]
      } as const),
      flow,
      layer: Interpreter.layer(flow)
    }
    const entries = [executable]
    const refusals: Array<Executable.ExecutableError> = []
    let loads = 0
    const catalog: Executable.Catalog = {
      executables: entries,
      refused: refusals,
      load: () =>
        Effect.sync(() => {
          loads++
          entries.push(executable)
          refusals.splice(0)
          return executable
        })
    }
    const registration = Layer.mergeAll(
      Interpreter.layer(flow),
      HumanTask.layer,
      Answered.toLayer(({ answer }) =>
        Effect.sync(() => {
          answers.push(answer)
          return answer
        })
      )
    )
    const observed = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const journal = yield* Journal.Journal
          const card = yield* control.plan({ flowId: "agents/module", input: { plan: { changes: ["native"] } } })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:signal-resume"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected admission")
          }
          const runId = receipt.runId
          // The ask parks the module's own execution, so the run this control
          // plane holds is `parked` on that child rather than `waiting-approval`
          // in its own right. Both are parks the executor refuses to re-enter
          // unasked, which is the whole of the defect.
          yield* awaitStatus(runtime, runId, "parked")
          if (timedOut) {
            // Model a refreshed host catalog whose startup deadline expired
            // while the durable run was waiting for its answer.
            entries.splice(0)
            refusals.push(
              new Executable.ExecutableError({
                code: "load_timeout",
                flow: moduleDescriptor.name,
                available: [],
                message: "Catalog load timed out"
              })
            )
          }
          // The park is published before the wait point is readable, so the
          // answer is retried on the refusal that says so — by yielding, never
          // by sleeping, so nothing here can be satisfied by a poll.
          const answer = (attempts: number): Effect.Effect<void, unknown> =>
            control.signal({
              runId,
              signal: { name: "ship-it", payload: true },
              idempotencyKey: `answer:${attempts}`
            }).pipe(
              Effect.asVoid,
              Effect.catchTag("/control/NoMatchingWait", (failure) =>
                attempts <= 0 ? Effect.fail(failure) : Effect.andThen(Effect.yieldNow, answer(attempts - 1)))
            )
          yield* answer(20_000)
          yield* awaitStatus(runtime, runId, "completed")
          const page = yield* journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 1_000 })
          return { claims: page.entries.filter((entry) => entry.eventType === "control.run.claimed").length }
        }).pipe(Effect.provide(stack({
          gate,
          notes: [],
          resolve: () => Effect.die("a module must not resolve a model seat"),
          modules: { catalog, layer: registration }
        })))
      }).pipe(Effect.scoped)
    )

    // The resumed body read the answer the person gave, and the park cost one
    // claim: an answer requests one re-drive, and an unanswered round still
    // requests none.
    expect(answers).toEqual([true])
    expect(observed.claims).toBe(1)
    expect(loads).toBe(timedOut ? 1 : 0)
  }, 30_000)

  /**
   * A park the ENGINE itself ends: a durable clock fires, the module execution
   * the agent run is waiting on wakes, runs its next action, and settles.
   *
   * No person answers anything here, so nothing on the answering path can
   * record the resume: the wake is the engine's own. The run still has to be
   * re-driven, exactly once, or a run that sleeps never settles — which is
   * every `.smithers/flows/repository` job, because `AwaitReply` sleeps its remaining
   * budget on `DurableClock` while it waits for an author.
   */
  it("re-drives a run whose durable clock fired, exactly once", async () => {
    const woke: Array<unknown> = []
    const Woke = Action.make("test/SleepWoke", {
      payload: { at: Schema.Json },
      success: Schema.Json,
      error: Schema.Never
    })
    const flow = Flow.make("agents/module", {
      payload: Executable.Payload,
      success: moduleResult,
      error: moduleResult,
      body: () =>
        Sleep.action.call({ millis: 60 }).pipe(Node.bindPlanned(Node.capture({}, () => Woke.call({ at: true }))))
    })
    const observed = await Effect.runPromise(
      moduleRun({
        flow,
        idempotencyKey: "run:clock-resume",
        registration: Layer.mergeAll(
          Interpreter.layer(flow),
          Sleep.layer,
          Woke.toLayer(({ at }) =>
            Effect.sync(() => {
              woke.push(at)
              return at
            })
          )
        )
      })
    )

    // The clock fired, the body past the sleep ran, and the park cost one
    // claim: an engine wake requests one re-drive, and an unanswered round
    // still requests none.
    expect(woke).toEqual([true])
    expect(observed.claims).toBe(1)
  }, 30_000)

  /**
   * The same park, one execution deeper: the module flow calls a CHILD flow,
   * and it is the child's settlement that has to carry the run on.
   *
   * A child settlement never passes through `scheduleResume` — the driver
   * wakes the parent coordinator directly — so this is the wake with no
   * scheduler at all behind it, and it is the shape every `.smithers/flows/repository`
   * job has: `Investigate.child`, `PublishReply.child`, `AwaitReply.child`.
   */
  it("re-drives a run whose child execution settled, exactly once", async () => {
    const woke: Array<unknown> = []
    const Woke = Action.make("test/ChildWoke", {
      payload: { at: Schema.Json },
      success: Schema.Json,
      error: Schema.Never
    })
    const sleeper = Flow.make("test/Sleeper", {
      payload: Schema.Struct({}),
      success: Schema.Void,
      error: Schema.Unknown,
      body: () => Sleep.action.call({ millis: 60 })
    })
    const flow = Flow.make("agents/module", {
      payload: Executable.Payload,
      success: moduleResult,
      error: moduleResult,
      body: () => sleeper.child({}).pipe(Node.bindPlanned(Node.capture({}, () => Woke.call({ at: true }))))
    })
    const observed = await Effect.runPromise(
      moduleRun({
        flow,
        idempotencyKey: "run:child-resume",
        registration: Layer.mergeAll(
          Interpreter.layer(flow),
          Interpreter.layer(sleeper),
          Sleep.layer,
          Woke.toLayer(({ at }) =>
            Effect.sync(() => {
              woke.push(at)
              return at
            })
          )
        )
      })
    )

    expect(woke).toEqual([true])
    expect(observed.claims).toBe(1)
  }, 30_000)

  /**
   * The other half of the same rule: a park nobody has answered is not a
   * resume, however many rounds the engine offers.
   *
   * Asserted on state rather than on elapsed time. A delegation is what makes
   * a round a resume, so "nothing asked for this" is exactly "no delegation
   * stands", and the claim count is what an unrequested re-drive would move.
   * The yields run every in-process fiber this composition has — the engine's
   * coordinator, the recorded-signal replay, the delegation poll's first pass
   * — so nothing here is waiting for a clock to prove a negative.
   */
  it("never re-drives a run parked on a human ask nobody has answered", async () => {
    const { answers, catalog, registration } = unansweredAsk()
    const observed = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const journal = yield* Journal.Journal
          const card = yield* control.plan({ flowId: "agents/module", input: { plan: { changes: ["native"] } } })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:unanswered-ask"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected admission")
          }
          const runId = receipt.runId
          yield* awaitStatus(runtime, runId, "parked")
          yield* yieldTimes(20_000)
          const page = yield* journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 1_000 })
          return {
            status: (yield* runtime.getRun(runId)).status,
            delegations: (yield* runtime.pendingResumes).map((entry) => entry.runId),
            claims: page.entries.filter((entry) => entry.eventType === "control.run.claimed").length
          }
        }).pipe(Effect.provide(stack({
          gate,
          notes: [],
          resolve: () => Effect.die("a module must not resolve a model seat"),
          modules: { catalog, layer: registration }
        })))
      }).pipe(Effect.scoped)
    )

    // Nothing asked, nothing ran: no delegation stands, the body past the ask
    // never entered, and the run was never re-claimed.
    expect(observed).toEqual({ status: "parked", delegations: [], claims: 0 })
    expect(answers).toEqual([])
    // Every wait above is a bounded count of scheduler turns, not a clock, so
    // the result does not depend on speed. The budget covers a loaded machine:
    // measured there, admission took 7 s and reaching the park 26 s.
  }, 120_000)

  /**
   * Waits in real time, as a durable clock does, for a run to reach one of
   * `statuses`, and says which.
   *
   * The deadlines below are wall-clock deadlines, so the wait is one too. Its
   * bound is the case's own timeout, not a guess at the host's speed: the
   * loaded host measured above took 26 s to reach a park, and a run that the
   * deadline ends first still has to settle before the case can read it.
   */
  const awaitStatusFor = (
    runtime: ControlRuntime.Service,
    runId: string,
    statuses: ReadonlyArray<ControlSchema.RunStatus>
  ) =>
    Effect.gen(function*() {
      for (let attempt = 0; attempt < 2_500; attempt++) {
        const status = (yield* runtime.getRun(runId)).status
        if (statuses.includes(status)) return status
        yield* Effect.sleep("20 millis")
      }
      return yield* Effect.die(
        `run ${runId} never reached ${statuses.join(" or ")} (still ${(yield* runtime.getRun(runId)).status})`
      )
    })

  /** Launches `flowId` under an approved deadline of `deadline` milliseconds. */
  const launchWithDeadline = (flowId: string, input: unknown, deadline: number, key: string) =>
    Effect.gen(function*() {
      const control = yield* Control.Control
      const card = yield* control.plan({ flowId, input, budget: { deadline } })
      yield* control.approve(card.approval)
      const receipt = yield* control.run({
        _tag: "Plan",
        planId: card.planId,
        digest: card.digest,
        envelope: card.envelope,
        idempotencyKey: key
      })
      if (receipt._tag !== "Accepted" || receipt.runId === undefined) return yield* Effect.die("expected admission")
      return receipt.runId
    })

  /** The cause the run's failure was journaled with. */
  const failedCause = (runId: string) =>
    Effect.gen(function*() {
      const journal = yield* Journal.Journal
      const page = yield* journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 1_000 })
      const failed = page.entries.find((entry) => entry.eventType === "control.run.failed")
      return String((failed?.payload as { readonly cause?: unknown } | undefined)?.cause ?? "")
    })

  it("fails a running run at its approved deadline, counted from its acceptance", async () => {
    const notes: Array<string> = []
    const observed = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const toolStarted = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const runtime = yield* ControlRuntime.ControlRuntime
          const runId = yield* launchWithDeadline("agents/notes", {}, 2_000, "run:deadline-running")
          // The first cell blocks in `note/save`, whose gate never opens. On a
          // loaded host the deadline can end the run before the cell starts,
          // and then `toolStarted` is never set: the run fails at its deadline
          // either way, so the wait ends on whichever comes first.
          yield* Effect.raceFirst(Deferred.await(toolStarted), awaitStatusFor(runtime, runId, ["failed"]))
          yield* awaitStatusFor(runtime, runId, ["failed"])
          const run = yield* runtime.getRun(runId)
          return { deadline: run.deadlineAt! - run.createdAt, cause: yield* failedCause(runId) }
        }).pipe(Effect.provide(stack({ resolve: seat(capturing([])), notes, gate, toolStarted })))
      }).pipe(Effect.scoped)
    )

    expect(observed.deadline).toBe(2_000)
    expect(observed.cause).toContain("deadline")
    expect(notes).toEqual([])
  }, 60_000)

  it("wakes a run parked on an unanswered ask at its deadline and fails it", async () => {
    const { answers, catalog, registration } = unansweredAsk()
    const observed = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const runtime = yield* ControlRuntime.ControlRuntime
          const runId = yield* launchWithDeadline(
            "agents/module",
            { plan: { changes: ["native"] } },
            1_500,
            "run:deadline-parked"
          )
          // The deadline is a wall-clock bound counted from acceptance. On a
          // loaded host the run can still be on its way to the park when it
          // falls due, and then the run fails as `running`, never `parked`.
          // The case is about the deadline ending an unanswered run with
          // nothing answered, which holds on both paths.
          yield* awaitStatusFor(runtime, runId, ["parked", "failed"])
          yield* awaitStatusFor(runtime, runId, ["failed"])
          return { cause: yield* failedCause(runId) }
        }).pipe(Effect.provide(stack({
          gate,
          notes: [],
          resolve: () => Effect.die("a module must not resolve a model seat"),
          modules: { catalog, layer: registration }
        })))
      }).pipe(Effect.scoped)
    )

    expect(observed.cause).toContain("deadline")
    expect(answers).toEqual([])
  }, 60_000)

  /**
   * A parked run's drive fiber is still following the engine's trampoline when
   * the host shuts down. It must be released while `agent/run` is registered:
   * a poll that fired after the registration closed re-executed the flow into
   * "Flow agent/run is not registered", which the driver reported as a launch
   * failure and tried to record as `failed` (#3210).
   */
  it("releases a parked drive at shutdown without writing a failure", async () => {
    const { answers, catalog, registration } = unansweredAsk()
    const written: Array<ControlSchema.RunStatus> = []
    const errors: Array<string> = []
    let parkedAtMs = 0
    await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const card = yield* control.plan({ flowId: "agents/module", input: { plan: { changes: ["native"] } } })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:parked-shutdown"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected admission")
          }
          yield* awaitStatus(runtime, receipt.runId, "parked")
          parkedAtMs = Date.now()
        }).pipe(Effect.provide(stack({
          gate,
          notes: [],
          resolve: () => Effect.die("a module must not resolve a model seat"),
          modules: { catalog, layer: registration },
          wrapRuntime: (runtime) => ({
            ...runtime,
            writeStatus: (id, fence, status) => {
              written.push(status)
              return runtime.writeStatus(id, fence, status)
            }
          })
        })))
      }).pipe(
        Effect.scoped,
        Effect.provide(Logger.layer([Logger.make((entry) => {
          if (entry.logLevel === "Error") errors.push(String(entry.message))
        })], { mergeWithExisting: false }))
      )
    )
    const closeMs = Date.now() - parkedAtMs

    // Shutdown neither re-entered the flow nor reported a launch failure, and
    // the park is the last status this host wrote.
    expect(errors).toEqual([])
    expect(written).toEqual(["running", "parked"])
    expect(answers).toEqual([])
    // Released at once: a parked drive never ends on its own, so waiting the
    // settled-drive grace for it only held the window open.
    expect(closeMs).toBeLessThan(5_000)
  }, 120_000)

  it("journals a bounded cause when the model fails, for an empty and an absent input", async () => {
    const results = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const notes: Array<string> = []
        const failing = Model.make({
          stream: () =>
            Stream.fail(
              new ModelError.ModelError({ code: "authentication", message: "invalid credential ".repeat(400) })
            )
        })
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const journal = yield* Journal.Journal
          const results: Array<{ readonly status: string; readonly failed: JournalEvent.Entry }> = []
          // One empty-object input and one null input: both render the bare
          // prompt, and both runs settle as failed when the provider errors.
          for (const input of [{}, null]) {
            const card = yield* control.plan({ flowId: "agents/notes", input })
            yield* control.approve(card.approval)
            const receipt = yield* control.run({
              _tag: "Plan",
              planId: card.planId,
              digest: card.digest,
              envelope: card.envelope,
              idempotencyKey: `run:failing:${card.planId}`
            })
            if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
              return yield* Effect.die("expected an accepted run")
            }
            yield* awaitStatus(runtime, receipt.runId, "failed")
            const page = yield* journal.entries({
              runId: JournalEvent.RunId.make(receipt.runId),
              limit: 100
            })
            const failed = page.entries.find((entry) => entry.eventType === "control.run.failed")
            if (failed === undefined) return yield* Effect.die("the failed run was not journaled")
            results.push({ status: (yield* runtime.getRun(receipt.runId)).status, failed })
          }
          return results
        }).pipe(Effect.provide(stack({ resolve: seat(failing), notes, gate, bare: true })))
      }).pipe(Effect.scoped)
    )

    expect(results.map((result) => result.status)).toEqual(["failed", "failed"])
    for (const result of results) {
      const payload = result.failed.payload as { readonly cause?: unknown }
      expect(typeof payload.cause).toBe("string")
      expect((payload.cause as string).length).toBe(4_096)
    }
  })

  it("requests the flow's declared effort, and the host default where a flow declares none", async () => {
    const requests: Array<ModelRequest.ModelRequest> = []
    // A model that records its request and then refuses: the effort travels
    // in the first frame's request, so the run never has to complete.
    const recording = Model.make({
      stream: (request) =>
        Stream.suspend(() => {
          requests.push(request)
          return Stream.fail(new ModelError.ModelError({ code: "authentication", message: "no credential" }))
        })
    })

    await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const notes: Array<string> = []
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          for (const flowId of ["agents/notes", "agents/effort"]) {
            const card = yield* control.plan({ flowId, input: {} })
            yield* control.approve(card.approval)
            const receipt = yield* control.run({
              _tag: "Plan",
              planId: card.planId,
              digest: card.digest,
              envelope: card.envelope,
              idempotencyKey: `run:effort:${flowId}`
            })
            if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
              return yield* Effect.die("expected an accepted run")
            }
            // The durable event is the synchronization point. A bounded
            // `yieldNow` polling loop can exhaust while the run fiber is still
            // publishing its terminal projection on a busy test worker.
            yield* control.watch({ runId: receipt.runId }).pipe(
              Stream.filter((event) => event.kind === "control.run.failed"),
              Stream.take(1),
              Stream.runDrain
            )
            expect((yield* runtime.getRun(receipt.runId)).status).toBe("failed")
          }
        }).pipe(
          Effect.provide(
            stack({ resolve: seat(recording), notes, gate, bare: true, reasoningEffort: "medium" })
          )
        )
      }).pipe(Effect.scoped)
    )

    expect(requests.map((request) => request.params.reasoningEffort)).toEqual(["medium", "low"])
  })

  it("hands a prompt flow its launch arguments as named arguments, and journals what it rendered", async () => {
    // Production run `plan:28e015f8` launched a `{ args: string }` prompt flow
    // whose body cited its arguments, received them only as a trailing
    // `Input:` JSON block, invented `unknown-marker` instead, and reported
    // success. Both halves of the remedy are asserted here: what the model is
    // handed, and the durable record that makes an ignored argument readable
    // after the run has settled.
    const requests: Array<ModelRequest.ModelRequest> = []
    const recording = Model.make({
      stream: (request) =>
        Stream.suspend(() => {
          requests.push(request)
          return Stream.fail(new ModelError.ModelError({ code: "authentication", message: "no credential" }))
        })
    })

    const entries = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const notes: Array<string> = []
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const journal = yield* Journal.Journal
          const card = yield* control.plan({ flowId: "agents/notes", input: { args: "s16-marker" } })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: `run:arguments:${card.planId}`
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          yield* control.watch({ runId: receipt.runId }).pipe(
            Stream.filter((event) => event.kind === "control.run.failed"),
            Stream.take(1),
            Stream.runDrain
          )
          yield* journal.flush
          const page = yield* journal.entries({ runId: JournalEvent.RunId.make(receipt.runId), limit: 200 })
          return page.entries.filter((entry) => entry.eventType === "control.agent.prompt-rendered")
        }).pipe(Effect.provide(stack({ resolve: seat(recording), notes, gate, bare: true })))
      }).pipe(Effect.scoped)
    )

    const prose = requests.flatMap((request) => [
      ...request.system.map((part) => part.text),
      ...request.messages.flatMap((message) =>
        message.content.flatMap((part) => part.type === "text" ? [part.text] : [])
      )
    ]).join("\n")
    expect(prose).toContain("# Arguments")
    expect(prose).toContain("## args\n\ns16-marker")
    expect(prose).not.toContain("Input:")

    expect(entries.length).toBe(1)
    expect(entries[0]!.payload).toMatchObject({ fields: ["args"], arguments: "## args\n\ns16-marker" })
  })

  it.each(
    [
      ["typed", { name: "Ada" }, ["name"]],
      ["untyped", { name: "Ada" }, ["name"]],
      ["null", null, []],
      ["scalar", "Ada", []],
      ["array", ["Ada"], []],
      ["refused", { name: "Ada" }, []]
    ] as const
  )("runs a prompt-backed flow.ts through the agent (%s)", async (mode, input, fields) => {
    const requests: Array<ModelRequest.ModelRequest> = []
    const instructionInputs: Array<Parameters<NonNullable<AgentSession.Options["instructions"]>>[0]> = []
    const recording = Model.make({
      stream: (request) =>
        Stream.suspend(() => {
          requests.push(request)
          return Stream.fail(new ModelError.ModelError({ code: "authentication", message: "no credential" }))
        })
    })
    const flow = Flow.make("agents/typed", {
      payload: { name: Schema.String },
      prompt: (props) => `# Greet\n\nGreet ${props.name} by name.`
    })
    const executable: Executable.Executable = {
      descriptor: typedDescriptor,
      input: mode === "typed" ? flow.payloadSchema : undefined,
      prompt: (props) => {
        if (mode === "refused") throw new Error("renderer refused")
        return mode === "typed" ? flow.prompt!(props as { name: string }) : "# Greet\n\nGreet Ada by name."
      },
      delegate: undefined,
      lowered: { cache: undefined, placement: undefined, priority: undefined },
      invocation: (input) => ({
        flow: typedDescriptor.name,
        input,
        prompt: "",
        model: null,
        placement: null,
        placementOptions: null,
        capabilities: [],
        flows: []
      } as const),
      // The declaration itself: its body dispatches `agents/typed/prompt`,
      // which nothing implements, so running it instead of the agent fails.
      flow: flow as unknown as Executable.Executable["flow"],
      layer: Layer.empty
    }

    const entries = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const notes: Array<string> = []
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const journal = yield* Journal.Journal
          const card = yield* control.plan({ flowId: "agents/typed", input })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: `run:typed:${card.planId}`
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          yield* control.watch({ runId: receipt.runId }).pipe(
            Stream.filter((event) => event.kind === "control.run.failed"),
            Stream.take(1),
            Stream.runDrain
          )
          yield* journal.flush
          const page = yield* journal.entries({ runId: JournalEvent.RunId.make(receipt.runId), limit: 200 })
          return page.entries
        }).pipe(Effect.provide(stack({
          resolve: seat(recording),
          notes,
          gate,
          bare: true,
          instructions: (input) =>
            Effect.sync(() => {
              instructionInputs.push(input)
              return ["Typed host rule"]
            }),
          modules: { catalog: { executables: [executable], refused: [] }, layer: Layer.empty }
        })))
      }).pipe(Effect.scoped)
    )

    const rendered = entries.filter((entry) => entry.eventType === "control.agent.prompt-rendered")
    if (mode === "refused") {
      expect(requests).toEqual([])
      expect(instructionInputs).toEqual([])
      expect(rendered).toEqual([])
      expect(JSON.stringify(entries)).toContain("could not be rendered from its launch input")
      return
    }
    const prose = requests.flatMap((request) => [
      ...request.system.map((part) => part.text),
      ...request.messages.flatMap((message) =>
        message.content.flatMap((part) => part.type === "text" ? [part.text] : [])
      )
    ]).join("\n")
    expect(prose).toContain("# Greet\n\nGreet Ada by name.")
    expect(prose).not.toContain("# Arguments")
    expect(prose).toContain("Typed host rule")
    expect(instructionInputs).toMatchObject([{ text: "# Greet\n\nGreet Ada by name." }])
    expect(rendered.map((entry) => entry.payload)).toMatchObject([{ fields, arguments: "" }])
  })

  it("seals the host's opening memory into the run before the first model call", async () => {
    const requests: Array<ModelRequest.ModelRequest> = []
    const recording = Model.make({
      stream: (request) =>
        Stream.suspend(() => {
          requests.push(request)
          return Stream.fail(new ModelError.ModelError({ code: "authentication", message: "no credential" }))
        })
    })
    const launches: Array<Parameters<NonNullable<AgentSession.Options["memory"]>>[0]> = []
    const rows = [{ origin: "primer" as const, bank: "global-team", key: "tooling", text: "use pnpm for installs" }]

    const card = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const card = yield* control.plan({ flowId: "agents/notes", input: { args: "memory" } })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: `run:memory:${card.planId}`
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          yield* control.watch({ runId: receipt.runId }).pipe(
            Stream.filter((event) => event.kind === "control.run.failed"),
            Stream.take(1),
            Stream.runDrain
          )
          return { runId: receipt.runId, capabilities: card.envelope.capabilities }
        }).pipe(Effect.provide(stack({
          resolve: seat(recording),
          notes: [],
          gate,
          bare: true,
          memory: (launch) =>
            Effect.sync(() => {
              launches.push(launch)
              return { rows, digest: "opening-digest" }
            })
        })))
      }).pipe(Effect.scoped)
    )

    expect(launches).toHaveLength(1)
    expect(launches[0]).toMatchObject({ runId: card.runId, history: [], capabilities: card.capabilities })
    expect(launches[0]!.prompt).toContain("## args\n\nmemory")
    expect(requests.length).toBeGreaterThan(0)
    const prose = requests.flatMap((request) => [...request.system.map((part) => part.text), textOf(request)])
    expect(prose.join("\n")).toContain("use pnpm for installs")
  })

  it("refuses a launch whose seat cannot be resolved", async () => {
    const error = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const notes: Array<string> = []
        const resolve: SeatResolver.Service["resolve"] = (seatId) =>
          Effect.fail(new Seat.SeatUnresolved({ seat: seatId, message: "No API key is configured" }))
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const card = yield* control.plan({ flowId: "agents/notes", input: {} })
          yield* control.approve(card.approval)
          return yield* Effect.flip(control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:unresolved"
          }))
        }).pipe(Effect.provide(stack({ resolve, notes, gate })))
      }).pipe(Effect.scoped)
    )

    expect(error).toBeInstanceOf(ControlError.LaunchFailed)
    expect((error as ControlError.LaunchFailed).message).toBe("No API key is configured")
  })
})

// The graph's Opus is not here, so its backup Sol runs.
const twoSeats: ReadonlyArray<string> = ["sol", "luna"]

const catalogOf = (candidates: ReadonlyArray<string>): SeatRouter.Service => ({
  candidates: Effect.succeed(candidates),
  variants: SeatRouter.defaultVariants
})

const investigate = SeatRouter.defaultVariants.find((variant) => variant.id === "investigate")!.system

/**
 * A judge that routes every run to Opus, so `sol` here, for investigation, once `answered`
 * completes, and passes every completion claim. Nothing else is scripted.
 */
const routingJudge = (
  calls: { routed: number },
  answered: Effect.Effect<void, Evaluator.EvaluatorError> = Effect.void,
  edges: { readonly phase: string; readonly size: string } = { phase: "implement", size: "simple" }
): Layer.Layer<Evaluator.Evaluator> =>
  Evaluator.layerScripted((request) => {
    if ("size" in request.questions) {
      calls.routed += 1
      return Effect.as(answered, {
        phase: { choice: edges.phase },
        size: { choice: edges.size },
        clarity: { choice: "unknowns" },
        binary: { probability: 0.1 },
        system: { choice: "investigate" }
      })
    }
    return { complete: { probability: 0.95 }, overclaims: { probability: 0.05 }, invented: { probability: 0.02 } }
  })

interface Routed {
  /** The launch's refusal, when it was refused. */
  readonly refusal?: unknown
  readonly status?: ControlSchema.RunStatus
  /** Every seat id the host was asked to resolve, in order. */
  readonly resolved: ReadonlyArray<string>
  /** Every seat id whose model was called, in order. */
  readonly called: ReadonlyArray<string>
  readonly requests: ReadonlyArray<ModelRequest.ModelRequest>
  readonly trail: ReadonlyArray<JournalEvent.Entry>
}

const askThenDone = [
  `const decision = await ctx.call("ask", { question: "go on?" })
console.log("asked=" + decision.approved)`,
  `ctx.done("routed")`
]

/** Launches one run of `flowId` on the full stack and reads it once it settles at `status`. */
const routedRun = (options: {
  readonly flowId: string
  readonly judge: Layer.Layer<Evaluator.Evaluator>
  readonly catalog?: SeatRouter.Service | undefined
  readonly routedAs?: SeatResolver.Service["routedAs"]
  readonly status: ControlSchema.RunStatus
  /** The host's own system text. */
  readonly system?: ReadonlyArray<string> | undefined
  readonly instructions?: AgentSession.Options["instructions"]
  /** Parks once on an ask, and runs `beforeResume` before approving it. */
  readonly park?: { readonly beforeResume: () => void } | undefined
  /** Runs as soon as the launch is accepted, with the seats resolved so far. */
  readonly accepted?: ((resolved: ReadonlyArray<string>) => Effect.Effect<void>) | undefined
  /** A host that refuses asks, whose run asks once and must not park. */
  readonly refusing?: boolean | undefined
  /** The seats the host has no credential for. Read at each resolve. */
  readonly missing?: ReadonlySet<string> | undefined
  /** The provider's refusal of a seat's nth call, or none to answer it. */
  readonly refuses?: ((id: string, call: number) => ModelError.ModelError | undefined) | undefined
  /** The cells the model answers with, in place of `ctx.done` alone. */
  readonly cells?: ReadonlyArray<string> | undefined
}): Promise<Routed> =>
  Effect.runPromise(
    Effect.gen(function*() {
      const gate = yield* Deferred.make<void>()
      const resolved: Array<string> = []
      const captured: Array<Captured> = []
      const called: Array<string> = []
      const model = scripted(
        options.cells ??
          (options.park === undefined && options.refusing !== true ? [`ctx.done("routed")`] : askThenDone),
        captured
      )
      const modelOf = (id: string) =>
        Model.make({
          stream: (request) =>
            Stream.suspend(() => {
              called.push(id)
              const refusal = options.refuses?.(id, called.filter((seatId) => seatId === id).length)
              return refusal === undefined ? model.stream(request) : Stream.fail(refusal)
            })
        })
      const resolve: SeatResolver.Service["resolve"] = (id) =>
        Effect.suspend(() => {
          resolved.push(id)
          if (options.missing?.has(id) === true) {
            return Effect.fail(new Seat.SeatUnresolved({ seat: id, message: `${id} has no credential` }))
          }
          return Effect.map(seat(modelOf(id))(id), (made) =>
            // Seats that share a model share its refusals, so a chain names its own.
            options.refuses === undefined ? made : Seat.make({ ...made, modelId: Seat.modelIdOf(id) }))
        })
      return yield* Effect.gen(function*() {
        const control = yield* Control.Control
        const runtime = yield* ControlRuntime.ControlRuntime
        const journal = yield* Journal.Journal
        const card = yield* control.plan({ flowId: options.flowId, input: {} })
        yield* control.approve(card.approval)
        const launched = yield* Effect.exit(control.run({
          _tag: "Plan",
          planId: card.planId,
          digest: card.digest,
          envelope: card.envelope,
          idempotencyKey: `run:${options.flowId}`
        }))
        if (Exit.isFailure(launched)) {
          return { refusal: Cause.squash(launched.cause), resolved, called, requests: [], trail: [] }
        }
        const receipt = launched.value
        if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
          return yield* Effect.die("expected an accepted run")
        }
        const runId = receipt.runId
        if (options.accepted !== undefined) yield* options.accepted([...resolved])
        if (options.park !== undefined) {
          yield* awaitStatus(runtime, runId, "waiting-approval")
          options.park.beforeResume()
          yield* approvePark(control, runtime, runId, 1)
        }
        yield* awaitStatus(runtime, runId, options.status)
        yield* journal.flush
        const page = yield* journal.entries({ runId: JournalEvent.RunId.make(runId), limit: 1_000 })
        return {
          status: options.status,
          resolved,
          called,
          requests: captured.map((entry) => entry.request),
          trail: page.entries
        }
      }).pipe(Effect.provide(stack({
        resolve,
        notes: [],
        gate,
        bare: true,
        judge: options.judge,
        catalog: options.catalog,
        routedAs: options.routedAs,
        system: options.system,
        instructions: options.instructions,
        ...(options.refusing === true ? { asks: "refuse" as const } : {})
      })))
    }).pipe(Effect.scoped)
  )

/** A refusal that spends one model and nothing else, so the run goes to its next seat. */
const outOfCredit = new ModelError.ModelError({
  code: "out_of_credit",
  message: "the account is empty",
  httpStatus: 402,
  quotaScope: "model"
})

/** The settled failure of a run, as an operator reads it. */
const failureOf = (trail: ReadonlyArray<JournalEvent.Entry>): string =>
  JSON.stringify(trail.find((entry) => entry.eventType === "control.run.failed")?.payload)

const seatRouted = (trail: ReadonlyArray<JournalEvent.Entry>) =>
  trail.filter((entry) => entry.eventType === "control.agent.seat-routed")

const routeSettled = (trail: ReadonlyArray<JournalEvent.Entry>) =>
  trail.filter((entry) =>
    entry.eventType === "control.agent.decision-settled" &&
    (entry.payload as { readonly classifier?: unknown }).classifier === "seat/route"
  )

describe("AgentSession ordered fallback seats", () => {
  const chain = (
    options: Omit<Parameters<typeof routedRun>[0], "flowId" | "judge">
  ) => routedRun({ flowId: "agents/chain", judge: scriptedCompletionJudge, ...options })

  it("launches and answers on its primary when no fallback can be resolved", async () => {
    const run = await chain({
      status: "completed",
      missing: new Set(["anthropic:second", "anthropic:third"]),
      refuses: () => undefined
    })

    expect(run.refusal).toBeUndefined()
    // The launch checks the primary, and the run resolves it once more.
    expect(run.resolved).toEqual(["anthropic:first", "anthropic:first"])
    expect(run.called).toEqual(["anthropic:first"])
  })

  it("still refuses the launch when its primary cannot be resolved", async () => {
    const run = await chain({ status: "failed", missing: new Set(["anthropic:first"]) })

    expect(run.refusal).toBeInstanceOf(ControlError.LaunchFailed)
    expect(run.refusal).toMatchObject({
      message: "anthropic:first has no credential",
      cause: { seat: "anthropic:first" }
    })
    expect(run.called).toEqual([])
  })

  it("skips a fallback it cannot resolve for the next one", async () => {
    const run = await chain({
      status: "completed",
      missing: new Set(["anthropic:second"]),
      refuses: (id) => id === "anthropic:first" ? outOfCredit : undefined
    })

    expect(run.called).toEqual(["anthropic:first", "anthropic:third"])
    expect(run.resolved.slice(2)).toEqual(["anthropic:second", "anthropic:third"])
  })

  it("fails with the provider's refusal and names every fallback it could not resolve", async () => {
    const run = await chain({
      status: "failed",
      missing: new Set(["anthropic:second", "anthropic:third"]),
      refuses: () => outOfCredit
    })

    expect(run.called).toEqual(["anthropic:first"])
    const failure = failureOf(run.trail)
    expect(failure).toContain("the account is empty")
    expect(failure).toContain("anthropic:second has no credential")
    expect(failure).toContain("anthropic:third has no credential")
  })

  it("does not blame a fallback an earlier, answered call skipped", async () => {
    const run = await chain({
      status: "failed",
      missing: new Set(["anthropic:second"]),
      cells: [`console.log("frame one")`],
      // The first frame overflows the primary and is answered by the third
      // seat. The second frame's refusal is one no other seat could answer.
      refuses: (id, call) =>
        id !== "anthropic:first" ? undefined : new ModelError.ModelError(
          call === 1
            ? { code: "context_overflow", message: "too long", httpStatus: 400 }
            : { code: "invalid_request", message: "the request is malformed", httpStatus: 400 }
        )
    })

    expect(run.called).toEqual(["anthropic:first", "anthropic:third", "anthropic:first"])
    expect(failureOf(run.trail)).toContain("the request is malformed")
    expect(failureOf(run.trail)).not.toContain("unavailable fallback seats")
  })

  it("fails a resumed run whose answering fallback is gone, and buys no second answer", async () => {
    const missing = new Set<string>()
    const run = await chain({
      status: "failed",
      missing,
      refuses: (id) => id === "anthropic:first" ? outOfCredit : undefined,
      park: { beforeResume: () => void missing.add("anthropic:second") }
    })

    expect(run.called).toEqual(["anthropic:first", "anthropic:second"])
    expect(failureOf(run.trail)).toContain("SeatUnresolved")
    expect(failureOf(run.trail)).toContain("anthropic:second has no credential")
  })

  it("replays a skipped fallback as skipped, though it resolves by the resume", async () => {
    const missing = new Set(["anthropic:second"])
    const run = await chain({
      status: "completed",
      missing,
      refuses: (id) => id === "anthropic:first" ? outOfCredit : undefined,
      park: { beforeResume: () => void missing.clear() }
    })

    // The first frame is the third seat's on both passes; only the second
    // frame, which nothing recorded yet, may ask the seat that came back.
    expect(run.called).toEqual(["anthropic:first", "anthropic:third", "anthropic:second"])
  })
})

describe("AgentSession on a host nobody answers", () => {
  it("refuses an ask in-frame with a typed failure, registers no approval, and never parks", async () => {
    // A benchmark trial called `ask` at frame 46 and spent the rest of its
    // hour at `waiting-approval`. A refusing host answers the cell at once,
    // and approves nothing on anyone's behalf.
    const run = await routedRun({
      flowId: "agents/notes",
      judge: scriptedCompletionJudge,
      status: "completed",
      refusing: true
    })

    expect(run.trail.some((entry) => entry.eventType.includes("approval.requested"))).toBe(false)
    expect(run.trail.some((entry) => entry.eventType.includes("waiting-approval"))).toBe(false)
    const settled = run.trail.filter((entry) => entry.eventType === "control.agent.cell-call-settled")
    expect(settled.map((entry) => (entry.payload as { readonly outcome?: unknown }).outcome)).toContain("failure")
    expect(JSON.stringify(run.requests[1]?.messages)).toContain("nobody to ask")
  })

  it("still parks the same ask on a host an operator answers", async () => {
    let parked = false
    const run = await routedRun({
      flowId: "agents/notes",
      judge: scriptedCompletionJudge,
      status: "completed",
      park: { beforeResume: () => parked = true }
    })

    expect(parked).toBe(true)
    expect(run.trail.some((entry) => entry.eventType.includes("approval.requested"))).toBe(true)
  })
})

/**
 * A host flow that declares one capability and records that its handler ran.
 *
 * The envelope cases need a flow the approved envelope covers and one it does
 * not; the note and check flows declare nothing, so any envelope admits them.
 */
const declaring = (name: string, capability: string, ran: Array<string>) =>
  FlowBinding.make({
    flow: {
      capabilities: [capability],
      name,
      description: `Needs ${capability}.`,
      input: Schema.Struct({}),
      output: Schema.Struct({ ran: Schema.Boolean }),
      effects: { reads: [], writes: [], mode: "expected", onConflict: "serialize", tier: "irreversible" }
    },
    handler: () =>
      Effect.sync(() => {
        ran.push(name)
        return { ran: true }
      })
  })

const readAndWrite = `const results = []
for (const flow of ["probe/read", "probe/write"]) {
  const result = await ctx.call(flow, {})
  results.push(flow + ": " + (result.ok === false ? result.error.message : "ran"))
}
ctx.done(results.join(" | "))`

describe("AgentSession capability envelope", () => {
  it("confines a launched agent run's host flows to the plan card's envelope", async () => {
    // `agents/notes` is approved with `fs:read:**` and three malformed
    // entries. A malformed entry that widened, or a launch that ran under
    // anything but the card's envelope, would let `probe/write` run.
    const ran: Array<string> = []
    const run = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        const captured: Array<Captured> = []
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const journal = yield* Journal.Journal
          const card = yield* control.plan({ flowId: "agents/notes", input: {} })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:envelope"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          yield* awaitStatus(runtime, receipt.runId, "completed")
          yield* journal.flush
          const page = yield* journal.entries({ runId: JournalEvent.RunId.make(receipt.runId), limit: 1_000 })
          return { envelope: card.envelope.capabilities, trail: page.entries }
        }).pipe(Effect.provide(stack({
          resolve: seat(scripted([readAndWrite], captured)),
          notes: [],
          gate,
          hostFlows: [
            FlowBinding.source("test/envelope", [
              declaring("probe/read", "fs:read:**", ran),
              declaring("probe/write", "fs:write:**", ran)
            ])
          ]
        })))
      }).pipe(Effect.scoped)
    )

    expect(run.envelope).not.toContain("*:**")
    expect(ran).toEqual(["probe/read"])
    // The refusal is decided before the call's durable boundary opens, so it
    // reaches the cell as the call's failure and journals no settled call.
    const resolved = run.trail.filter((entry) => entry.eventType === "control.agent.resolved")
      .map((entry) => (entry.payload as { readonly text: string }).text)
    expect(resolved).toEqual([
      "probe/read: ran | probe/write: Flow probe/write needs fs:write:**, which is outside this run's capability envelope."
    ])
    const settled = run.trail.filter((entry) => entry.eventType === "control.agent.cell-call-settled")
      .map((entry) => (entry.payload as { readonly flowName: string }).flowName)
    expect(settled).not.toContain("probe/write")
  }, 30_000)

  it("runs a module body under the plan card's envelope", async () => {
    // `agents/module` is approved with `fs:read:**` alone. An action inside
    // its body reads the ambient authority the launch left it.
    const seen: Array<{ readonly read: boolean; readonly write: boolean }> = []
    const Probe = Action.make("test/EnvelopeProbe", {
      payload: { input: Schema.Json },
      success: Schema.Json,
      error: Schema.Never
    })
    const flow = Flow.make("agents/module", {
      payload: Executable.Payload,
      success: moduleResult,
      error: moduleResult,
      body: ({ input }) => Probe.call({ input: input ?? null })
    })
    await Effect.runPromise(
      moduleRun({
        flow,
        idempotencyKey: "run:module-envelope",
        registration: Layer.mergeAll(
          Interpreter.layer(flow),
          Probe.toLayer(() =>
            Effect.map(CapabilitySet.current, (granted) => {
              const allowed = {
                read: CapabilitySet.allows(granted, Capability.make("fs:read", "/notes/a.txt")),
                write: CapabilitySet.allows(granted, Capability.make("fs:write", "/notes/a.txt"))
              }
              seen.push(allowed)
              return allowed
            })
          )
        )
      })
    )

    expect(seen).toEqual([{ read: true, write: false }])
  }, 30_000)
})

describe("AgentSession markdown children", () => {
  const worker = new Descriptor.FlowDescriptor({
    ...agentDescriptor,
    name: "worker",
    description: "Counts what it is asked to count.",
    model: Option.none(),
    modelInvocable: true,
    path: "/flows/worker"
  })
  /** The worker's rendered body: the one text that tells a child's request from its caller's. */
  const childTask = "CHILD-TASK: count the notes."
  const registry = Registry.makeNoop({
    ...registryService,
    visible: () => Effect.succeed([worker]),
    getOption: (name) => name === worker.name ? Effect.succeed(Option.some(worker)) : registryService.getOption(name),
    runPrompt: (_name, input) => Effect.succeed(`${childTask} ${input.args}`)
  })
  const usage = { inputTokens: 37, outputTokens: 5 }

  /** One model for a run and its child, each answered from its own script and each reporting `usage`. */
  const twoRuns = (
    scripts: { readonly parent: ReadonlyArray<string>; readonly child: ReadonlyArray<string> },
    asked: { readonly parent: Array<ModelRequest.ModelRequest>; readonly child: Array<ModelRequest.ModelRequest> }
  ): Model.Model =>
    Model.make({
      stream: (request) =>
        Stream.suspend(() => {
          const child = request.system.some((part) => part.text.includes(childTask))
          const requests = child ? asked.child : asked.parent
          const script = child ? scripts.child : scripts.parent
          const events = cellEvents(
            script[requests.length] ?? script.at(-1)!,
            `${child ? "child" : "run"}-${requests.length}`
          )
          requests.push(request)
          return Stream.fromIterable([...events.slice(0, -1), ModelEvent.ModelEvent.Usage(usage), events.at(-1)!])
        })
    })

  it("journals the child under control.child.*, filed under the call, and replays it from its record after a park", {
    timeout: 60_000
  }, async () => {
    const asked = { parent: [] as Array<ModelRequest.ModelRequest>, child: [] as Array<ModelRequest.ModelRequest> }
    const scripts = {
      parent: [
        `const answer = await ctx.call("worker", { args: "in the log" })
console.log("child said " + answer)`,
        `const decision = await ctx.call("ask", { question: "publish the count?" })
ctx.done("approved=" + decision.approved)`
      ],
      child: ["ctx.done(\"seven notes\")"]
    }
    const trail = await Effect.runPromise(
      Effect.gen(function*() {
        const gate = yield* Deferred.make<void>()
        return yield* Effect.gen(function*() {
          const control = yield* Control.Control
          const runtime = yield* ControlRuntime.ControlRuntime
          const journal = yield* Journal.Journal
          const card = yield* control.plan({ flowId: "agents/notes", input: {} })
          yield* control.approve(card.approval)
          const receipt = yield* control.run({
            _tag: "Plan",
            planId: card.planId,
            digest: card.digest,
            envelope: card.envelope,
            idempotencyKey: "run:children"
          })
          if (receipt._tag !== "Accepted" || receipt.runId === undefined) {
            return yield* Effect.die("expected an accepted run")
          }
          // The ask parks the run after the child settled; the resumed
          // attempt replays the frame that called it.
          yield* approvePark(control, runtime, receipt.runId, 1)
          yield* awaitStatus(runtime, receipt.runId, "completed")
          yield* journal.flush
          return (yield* journal.entries({ runId: JournalEvent.RunId.make(receipt.runId), limit: 10_000 })).entries
        }).pipe(Effect.provide(stack({
          resolve: seat(twoRuns(scripts, asked)),
          notes: [],
          gate,
          bare: true,
          registry,
          markdownChildren: true
        })))
      }).pipe(Effect.scoped)
    )

    // The child ran once: the resumed attempt was served the call's record.
    expect(asked.child).toHaveLength(1)
    expect(asked.parent).toHaveLength(2)
    expect(asked.child[0]!.system.map((part) => part.text).join("\n")).toContain(`${childTask} in the log`)
    const typed = (eventType: string) => trail.filter((entry) => entry.eventType === eventType)
    const resolved = typed("control.agent.resolved")
    expect(resolved).toHaveLength(1)
    expect(JSON.stringify(resolved[0]!.payload)).toContain("approved=true")
    const printed = typed("control.agent.cell-printed").map((entry) => JSON.stringify(entry.payload))
    expect(printed.join("\n")).toContain("child said seven notes")

    // The call the child answers, as the caller's own trail records it.
    const started = typed("control.agent.cell-call-started").filter((entry) =>
      (entry.payload as { readonly flowName: string }).flowName === "worker"
    )
    expect(started).toHaveLength(1)
    const { callId } = started[0]!.payload as { readonly callId: string }
    const children = trail.filter((entry) => entry.eventType.startsWith(AgentSession.childEventPrefix))
    expect(children.length).toBeGreaterThan(0)
    for (const entry of children) {
      expect((entry.payload as { readonly child: unknown }).child).toEqual({
        callId,
        flow: "worker",
        scope: `${started[0]!.runId}/child/${callId}`
      })
    }
    // Its one model call, journaled once across the park, with its tokens.
    const childModel = typed("control.child.model-settled")
    expect(childModel).toHaveLength(1)
    expect(childModel[0]!.payload).toMatchObject({ usage })
    expect(typed("control.child.turn-opened")).toHaveLength(1)
    expect(typed("control.child.resolved")).toHaveLength(1)
    // The caller's frames are its own: two turns, two model calls.
    expect(typed("control.agent.turn-opened").length).toBeGreaterThanOrEqual(2)
    expect(typed("control.agent.model-settled")).toHaveLength(2)
    expect(new Set(trail.map((entry) => `${entry.sourceId}/${entry.sourceSeq}`)).size).toBe(trail.length)
  })
})

describe("AgentSession seat routing", () => {
  it.each(["agents/auto", "agents/seatless"])("routes %s once, onto the seat Jev picked", async (flowId) => {
    const calls = { routed: 0 }
    const run = await routedRun({
      flowId,
      judge: routingJudge(calls),
      catalog: catalogOf(twoSeats),
      status: "completed",
      system: ["Host rule."]
    })

    expect(calls.routed).toBe(1)
    expect(run.resolved).toEqual(["sol"])
    expect(seatRouted(run.trail)).toHaveLength(1)
    expect(seatRouted(run.trail)[0]!.payload).toMatchObject({
      declared: Seat.auto,
      seat: "sol",
      modelId: "test-model",
      variant: "investigate",
      candidates: ["sol", "luna"],
      decidedBy: "jev"
    })
    expect(routeSettled(run.trail)).toHaveLength(1)
    const system = run.requests[0]!.system.map((part) => part.text).join("\n")
    expect(system.indexOf("Host rule.")).toBeGreaterThanOrEqual(0)
    for (const line of investigate) expect(system.indexOf(line)).toBeGreaterThan(system.indexOf("Host rule."))
  })

  it("routes a role its host routes by the graph, as the host's phase", async () => {
    const questions: Array<ReadonlyArray<string>> = []
    // Jev would call this a clear implementation, which runs on Sonnet; the
    // host routes `coding/plan` as a plan, which runs on Opus.
    const judge = Evaluator.layerScripted((request) => {
      if (!("size" in request.questions)) {
        return { complete: { probability: 0.95 }, overclaims: { probability: 0.05 }, invented: { probability: 0.02 } }
      }
      questions.push(Object.keys(request.questions))
      const answers: Readonly<Record<string, Evaluator.ScriptedAnswer>> = {
        phase: { choice: "implement" },
        size: { choice: "simple" },
        clarity: { choice: "clear" },
        binary: { probability: 0.1 },
        system: { choice: "investigate" }
      }
      return Object.fromEntries(Object.entries(answers).filter(([id]) => id in request.questions))
    })
    const run = await routedRun({
      flowId: "agents/role",
      judge,
      catalog: catalogOf(["sonnet", "opus", "sol"]),
      routedAs: (id) => id === "coding/plan" ? { phase: "plan" } : undefined,
      status: "completed"
    })

    expect(questions).toHaveLength(1)
    expect(questions[0]).not.toContain("phase")
    expect(run.resolved).toEqual(["opus"])
    expect(run.resolved).not.toContain("coding/plan")
    expect(seatRouted(run.trail)[0]!.payload).toMatchObject({ seat: "opus", backups: ["sol"] })
  })

  it.each([
    { name: "resolves only the routed seat when it answers", refused: false, seats: ["opus"] },
    { name: "falls back to the routed backup when the seat is refused", refused: true, seats: ["opus", "sol"] }
  ])("starts on the routed seat with its backups as the fallbacks: $name", async ({ refused, seats }) => {
    const run = await routedRun({
      flowId: "agents/auto",
      judge: routingJudge({ routed: 0 }),
      catalog: catalogOf(["opus", "sol", "luna"]),
      status: "completed",
      refuses: (id) => refused && id === "opus" ? outOfCredit : undefined
    })

    expect(run.resolved).toEqual(seats)
    expect(run.called).toEqual(seats)
    expect(seatRouted(run.trail)[0]!.payload).toMatchObject({ seat: "opus", backups: ["sol"] })
  })

  it("starts a panel pick on its merger, and never records a panel it does not run", async () => {
    const run = await routedRun({
      flowId: "agents/auto",
      judge: routingJudge({ routed: 0 }, Effect.void, { phase: "review", size: "important" }),
      catalog: catalogOf(["opus", "fable", "sol"]),
      status: "completed"
    })

    expect(run.resolved).toEqual(["fable"])
    const payload = seatRouted(run.trail)[0]!.payload
    expect(payload).toMatchObject({ seat: "fable", backups: ["sol"] })
    expect(payload).not.toHaveProperty("panel")
  })

  it("keeps the routed seat across a park, without asking again", async () => {
    const calls = { routed: 0 }
    let routedBeforePark = 0
    const run = await routedRun({
      flowId: "agents/auto",
      judge: routingJudge(calls),
      catalog: catalogOf(twoSeats),
      status: "completed",
      park: { beforeResume: () => (routedBeforePark = calls.routed) }
    })

    expect(routedBeforePark).toBe(1)
    expect(calls.routed).toBe(1)
    expect(run.resolved.length).toBeGreaterThanOrEqual(2)
    expect(new Set(run.resolved)).toEqual(new Set(["sol"]))
    expect(seatRouted(run.trail)).toHaveLength(1)
    expect(routeSettled(run.trail)).toHaveLength(1)
    // With no host system text, the variant is the whole of it.
    expect(run.requests[0]!.system.map((part) => part.text).join("\n")).toContain(investigate[0]!)
  })

  it("accepts the launch before Jev answers, and never resolves `auto`", async () => {
    const calls = { routed: 0 }
    const answer = Deferred.makeUnsafe<void>()
    let atAcceptance: ReadonlyArray<string> | undefined
    const run = await routedRun({
      flowId: "agents/auto",
      judge: routingJudge(calls, Deferred.await(answer)),
      catalog: catalogOf(twoSeats),
      status: "completed",
      accepted: (resolved) =>
        Effect.sync(() => {
          atAcceptance = resolved
        }).pipe(Effect.andThen(Deferred.succeed(answer, undefined)))
    })

    expect(atAcceptance).toEqual([])
    expect(run.resolved).toEqual(["sol"])
    expect(run.resolved).not.toContain(Seat.auto)
  })

  it("fails the run as SeatUnrouted when Jev cannot answer", async () => {
    const calls = { routed: 0 }
    const run = await routedRun({
      flowId: "agents/auto",
      judge: routingJudge(
        calls,
        Effect.fail(new Evaluator.EvaluatorError({ code: "unreachable", message: "No judge is reachable" }))
      ),
      catalog: catalogOf(twoSeats),
      status: "failed"
    })

    expect(calls.routed).toBe(1)
    expect(run.resolved).toEqual([])
    expect(seatRouted(run.trail)).toHaveLength(0)
    const failed = run.trail.find((entry) => entry.eventType === "control.run.failed")
    expect(JSON.stringify(failed?.payload)).toContain("SeatUnrouted")
    // The typed fault rides beside the prose, so the worker never re-reads it.
    expect(failed?.payload).toMatchObject({
      fault: { class: "dependency", tag: "@smthrs/agent/Seat/SeatUnrouted/unreachable" }
    })
  })

  it("fails a resumed run whose catalog dropped the variant it started on", async () => {
    let variants = SeatRouter.defaultVariants
    const run = await routedRun({
      flowId: "agents/auto",
      judge: routingJudge({ routed: 0 }),
      catalog: {
        candidates: Effect.succeed(twoSeats),
        get variants() {
          return variants
        }
      },
      status: "failed",
      park: {
        beforeResume: () => {
          variants = variants.filter((variant) => variant.id !== "investigate")
        }
      }
    })

    const failed = run.trail.find((entry) => entry.eventType === "control.run.failed")
    expect(JSON.stringify(failed?.payload)).toContain("no longer offers the variant investigate")
  })

  it.each([
    { name: "an empty catalog", catalog: catalogOf([]), reason: "no_candidates" },
    {
      name: "a catalog that cannot list its seats",
      catalog: {
        candidates: Effect.fail(new Seat.SeatUnresolved({ seat: "sol", message: "No API key is configured" })),
        variants: SeatRouter.defaultVariants
      },
      reason: "unconfigured"
    },
    { name: "no catalog", catalog: undefined, reason: "unconfigured" }
  ])("refuses an `auto` launch over $name", async ({ catalog, reason }) => {
    const calls = { routed: 0 }
    const run = await routedRun({ flowId: "agents/auto", judge: routingJudge(calls), catalog, status: "failed" })

    expect(run.refusal).toBeInstanceOf(ControlError.LaunchFailed)
    expect((run.refusal as ControlError.LaunchFailed).cause).toEqual({ seat: Seat.auto, reason })
    expect(calls.routed).toBe(0)
    expect(run.resolved).toEqual([])
  })

  it("runs a declared seat as declared, asking Jev nothing", async () => {
    const run = await routedRun({
      flowId: "agents/notes",
      judge: scriptedCompletionJudge,
      catalog: catalogOf(twoSeats),
      status: "completed"
    })

    // Once to refuse a missing key at launch, once when the run starts.
    expect(run.resolved).toEqual(["anthropic:test-model", "anthropic:test-model"])
    expect(seatRouted(run.trail)).toHaveLength(0)
    expect(routeSettled(run.trail)).toHaveLength(0)
  })
})

describe("AgentSession profile instructions", () => {
  it("seals the profile before the first call and reuses it after approval", async () => {
    let reads = 0
    let current = "Shared rules and skills v1"
    const run = await routedRun({
      flowId: "agents/notes",
      judge: scriptedCompletionJudge,
      status: "completed",
      system: ["Host rule"],
      instructions: () =>
        Effect.sync(() => {
          reads++
          return [current]
        }),
      park: {
        beforeResume: () => {
          current = "Edited instructions v2"
        }
      }
    })
    expect(reads).toBe(1)
    expect(run.requests.length).toBeGreaterThan(1)
    for (const request of run.requests) {
      const system = request.system.map((part) => part.text).join("\n")
      expect(system).toContain("Shared rules and skills v1")
      expect(system).not.toContain("Edited instructions v2")
      expect(system.indexOf("Host rule")).toBeLessThan(system.indexOf("Shared rules"))
    }
  })
  it("refuses a profile read failure before calling a model", async () => {
    const run = await routedRun({
      flowId: "agents/notes",
      judge: scriptedCompletionJudge,
      status: "failed",
      instructions: () => Effect.fail("missing skill")
    })
    expect(run.requests).toHaveLength(0)
  })
})

class Unprovided
  extends Context.Service<Unprovided, { readonly value: string }>()("test/agent/AgentSession/Unprovided")
{}

/** Never called; tsc checks it (#2704). The session sites run `body.pipe(Effect.provide(stack(...)))` uncast. */
const unprovidedServiceProbe = (gate: Deferred.Deferred<void>) => {
  const layer = stack({ resolve: seat(capturing([])), notes: [], gate })
  const unmet = Effect.map(Unprovided, (service) => service.value).pipe(Effect.provide(layer), Effect.scoped)
  expectTypeOf<typeof unmet>().not.toExtend<Parameters<typeof Effect.runPromise>[0]>()
  Effect.runPromise(Effect.map(Control.Control, (control) => control).pipe(Effect.provide(layer), Effect.scoped))
}

describe("regression: provide-then-cast test sites erase layer requirements (#2704)", () => {
  it("rejects a body that needs a service the session stack does not provide", () => {
    // The type assertion in `unprovidedServiceProbe` is checked by the `check` target.
    expect(unprovidedServiceProbe).toBeTypeOf("function")
  })
})

describe("AgentSession retry from a step", () => {
  const Load = Action.make("test/RetryLoad", { payload: {}, success: Schema.String, error: Schema.Never })
  const Work = Action.make("test/RetryWork", { payload: {}, success: Schema.String, error: Schema.Never })
  const Finish = Action.make("test/RetryFinish", { payload: {}, success: Schema.String, error: Schema.Never })
  const flow = Flow.make("agents/module", {
    payload: Executable.Payload,
    success: moduleResult,
    error: moduleResult,
    body: () => Load.call({}).pipe(Node.andThen(Work.call({})), Node.andThen(Finish.call({})))
  })

  /** Runs `body` on the full stack with `flow` registered; `work` fails while `failing` holds. */
  const retrying = <A>(
    body: (calls: Array<string>, failing: { value: boolean }) => Effect.Effect<A, unknown, unknown>,
    options: Partial<StackOptions> = {}
  ) =>
    Effect.gen(function*() {
      const calls: Array<string> = []
      const failing = { value: true }
      const gate = yield* Deferred.make<void>()
      const call = (name: string) => Effect.sync(() => (calls.push(name), name))
      return yield* (body(calls, failing) as Effect.Effect<A, unknown, never>).pipe(Effect.provide(stack({
        gate,
        notes: [],
        resolve: () => Effect.die("a module must not resolve a model seat"),
        inspection: RunInspection.layer,
        ...options,
        modules: {
          catalog: moduleCatalog(flow),
          layer: Layer.mergeAll(
            Interpreter.layer(flow),
            Load.toLayer(() => call("load")),
            Work.toLayer(() =>
              Effect.suspend(() =>
                failing.value ? Effect.andThen(call("work"), Effect.die("work broke")) : call("work")
              )
            ),
            Finish.toLayer(() => call("finish"))
          )
        }
      })))
    }).pipe(Effect.scoped, Effect.runPromise)

  /** Plans, approves and starts one module run, and waits for `status`. */
  const started = (status: ControlSchema.RunStatus) =>
    Effect.gen(function*() {
      const control = yield* Control.Control
      const card = yield* control.plan({ flowId: "agents/module", input: { plan: { changes: ["native"] } } })
      yield* control.approve(card.approval)
      const receipt = yield* control.run({
        _tag: "Plan",
        planId: card.planId,
        digest: card.digest,
        envelope: card.envelope,
        idempotencyKey: "run:retry-source"
      })
      const runId = (receipt as { readonly runId: string }).runId
      yield* awaitStatus(yield* ControlRuntime.ControlRuntime, runId, status)
      return { runId, planId: card.planId }
    })

  /** The executor's step resolution for `run` under the plan `planId`. */
  const resolve = (run: ControlSchema.RunSummary, planId: string, step?: string) =>
    Effect.gen(function*() {
      const executor = yield* ControlExecutor.ControlExecutor
      const plan = yield* (yield* ControlRuntime.ControlRuntime).getPlan(planId)
      return yield* executor.retryStep!({ run, plan, ...(step === undefined ? {} : { step }) })
    })

  it("reruns the failed step and later ones as the new run's child, replaying the earlier ones", () =>
    retrying((calls, failing) =>
      Effect.gen(function*() {
        const { runId } = yield* started("failed")
        expect(calls).toEqual(["load", "work"])
        failing.value = false
        const control = yield* Control.Control
        const runtime = yield* ControlRuntime.ControlRuntime
        const receipt = yield* control.run({ _tag: "Retry", runId, idempotencyKey: "retry:1" })
        const retried = (receipt as { readonly runId: string }).runId
        yield* awaitStatus(runtime, retried, "completed")
        expect(calls).toEqual(["load", "work", "work", "finish"])
        // The retried module is the new control run's child, not a root.
        const card = (yield* runtime.getPlan((yield* runtime.getRun(retried)).planId!)).card
        const child = AgentSession.moduleExecutionId(retried, card.executionDigest!)
        const parents = yield* (yield* DurableEngineState).runParents(child)
        expect(parents.map((edge) => edge.parentId)).toEqual([retried])
      })
    ))

  it("resolves a named step against the source's record", () =>
    retrying(() =>
      Effect.gen(function*() {
        const { planId, runId } = yield* started("failed")
        const run = yield* (yield* ControlRuntime.ControlRuntime).getRun(runId)
        const resolved = yield* resolve(run, planId, Finish.name)
        expect(resolved).toEqual({
          _tag: "Refused",
          reason: `run ${runId} ran no step ${Finish.name}; its steps are ${Load.name}, ${Work.name}`
        })
        expect(yield* resolve(run, planId, Load.name)).toMatchObject({ _tag: "Step" })
      })
    ))

  it("refuses a run with no recorded flow steps", () =>
    retrying(() =>
      Effect.gen(function*() {
        const { planId, runId } = yield* started("failed")
        const run = yield* (yield* ControlRuntime.ControlRuntime).getRun(runId)
        const refusal = (id: string) => ({ _tag: "Refused", reason: `run ${id} recorded no flow steps to retry from` })
        // A run whose module never started.
        expect(yield* resolve({ ...run, runId: "never-ran" }, planId)).toEqual(refusal("never-ran"))
        // A plan that names no code, as a system flow's does.
        const idle = yield* (yield* Control.Control).plan({ flowId: "system/idle", input: {} })
        expect(yield* resolve(run, idle.planId)).toEqual(refusal(runId))
      })
    ))

  it("refuses a retained module", () =>
    retrying(() =>
      Effect.gen(function*() {
        const control = yield* Control.Control
        const card = yield* control.plan({ flowId: "agents/module", input: { plan: { changes: ["native"] } } })
        const run: ControlSchema.RunSummary = {
          runId: "retained",
          flowId: "agents/module",
          status: "completed",
          createdAt: 1,
          updatedAt: 1
        }
        expect(yield* resolve(run, card.planId)).toEqual({
          _tag: "Refused",
          reason: "run retained is a retained module, which cannot be retried"
        })
      }), { reenterModules: ["agents/module"] }))

  it("fails a step read the engine cannot answer as a persistence error", () =>
    retrying(() =>
      Effect.gen(function*() {
        const card = yield* (yield* Control.Control).plan({
          flowId: "agents/module",
          input: { plan: { changes: ["native"] } }
        })
        const run: ControlSchema.RunSummary = {
          runId: "unreadable",
          flowId: "agents/module",
          status: "failed",
          createdAt: 1,
          updatedAt: 1
        }
        const failure = yield* Effect.flip(resolve(run, card.planId))
        expect(failure).toBeInstanceOf(ControlError.PersistenceError)
        expect(failure).toMatchObject({
          operation: "AgentSession.retryStep",
          message: "Cannot read the steps of run unreadable"
        })
      }), {
      inspection: Layer.succeed(RunInspection.RunInspection, {
        inspect: () =>
          Effect.fail(
            new RunStore.RunStoreError({ code: "persistence_failed", method: "get", message: "down", cause: null })
          ),
        list: () => Effect.die("unused"),
        payload: () => Effect.die("unused")
      })
    }))

  it("offers no retry on a host that cannot read its engine's runs", () =>
    retrying(() =>
      Effect.gen(function*() {
        const executor = yield* ControlExecutor.ControlExecutor
        expect(executor.retryStep).toBeUndefined()
        // Pausing a run with no active drive fiber is a clean no-op.
        yield* executor.pause!("untracked-run-id")
        // Launching a driver whose control row is already terminal returns without starting a round.
        const control = yield* Control.Control
        const runtime = yield* ControlRuntime.ControlRuntime
        const card = yield* control.plan({ flowId: "agents/module", input: { plan: { changes: ["native"] } } })
        yield* control.approve(card.approval)
        const receipt = yield* control.run({
          _tag: "Plan",
          planId: card.planId,
          digest: card.digest,
          envelope: card.envelope,
          idempotencyKey: "run:already-settled-launch"
        })
        if (receipt._tag === "Accepted" && receipt.runId !== undefined) {
          yield* awaitStatus(runtime, receipt.runId, "failed")
          const run = yield* runtime.getRun(receipt.runId)
          const plan = yield* runtime.getPlan(card.planId)
          yield* executor.launch({ run, plan })
          yield* Effect.sleep("20 millis")
        }
      }), { inspection: undefined }))
})
