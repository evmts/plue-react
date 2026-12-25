/**
 * The agent composition the cold-start benchmark times.
 *
 * It is the quickstart's: one `AgentAction` step in one flow, on the
 * production agent loop, the default sandbox and the in-memory durable engine.
 * Only the provider is scripted, so no number taken here is a model's latency.
 * `entry.ts` imports this module dynamically, which is what makes the package's
 * import cost a phase of its own.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import * as FlowBinding from "@smthrs/harness/FlowBinding"
import * as Sandbox from "@smthrs/harness/Sandbox"
import * as Steering from "@smthrs/harness/Steering"
import * as Model from "@smthrs/model/Model"
import * as ModelEvent from "@smthrs/model/ModelEvent"
import * as Registry from "@smthrs/registry/Registry"
import { Effect, Layer, ManagedRuntime, Option, Schema, Stream } from "effect"
import * as Agent from "../../../src/Agent.ts"
import * as AgentAction from "../../../src/AgentAction.ts"
import * as Budget from "../../../src/Budget.ts"
import * as EventSink from "../../../src/EventSink.ts"
import * as QuotaPolicy from "../../../src/QuotaPolicy.ts"
import * as ScriptedJudge from "../../../src/ScriptedJudge.ts"
import * as Seat from "../../../src/Seat.ts"
import * as SeatResolver from "../../../src/SeatResolver.ts"
import type { Run } from "./receipt.ts"

/**
 * The program of one cell. Every cell but the last calls the host once with
 * the total the cell before it left in the realm, keeps what the host answers
 * and prints it. The last one completes the run with that binding, so a lost
 * realm, a skipped call or a repeated one each change what the run reports.
 */
const cell = (frame: number, cells: number): string =>
  frame === cells - 1
    ? "ctx.done({ total })"
    : (frame === 0 ? "let total = 0\n" : "") +
      "total = await ctx.call(\"cold-start/next\", { after: total })\n" +
      "console.log(\"total=\" + total)"

const Total = Schema.Struct({ total: Schema.Number })

const Count = AgentAction.make("agent/bench/cold-start/Count", {
  payload: { run: Schema.String },
  output: Total,
  seat: "test:scripted",
  prompt: ({ run }) => `Count for run ${run}.`
})

const CountFlow = Flow.make("agent/bench/cold-start/CountFlow", {
  payload: { run: Schema.String },
  success: Total,
  error: AgentAction.AgentFailure,
  body: ({ run }) => Count.call({ run })
})

interface Recorder {
  readonly cells: number
  readonly onCell: () => void
  readonly startedAt: number
  realms: number
  realmMs: number
  readonly askedAt: Array<number>
  readonly settledAt: Array<number>
  readonly calls: Array<number>
  readonly prints: Array<string>
  readonly transitions: Array<string>
}

/** One set of built services. Its runs share them, and each opens a realm of its own. */
export interface Host {
  readonly run: (executionId: string, cells: number, onCell?: () => void) => Promise<Run>
  readonly close: () => Promise<void>
}

/** Builds every service a run needs, and nothing a run does. */
export const openHost = async (): Promise<Host> => {
  let current: Recorder | undefined
  const recorder = (): Recorder => {
    if (current === undefined) throw new Error("The composition did a run's work outside a run")
    return current
  }

  const model = Model.make({
    stream: () =>
      Stream.suspend(() => {
        const run = recorder()
        const frame = run.askedAt.push(performance.now()) - 1
        const text = "```cell\n" + cell(frame, run.cells) + "\n```"
        return Stream.fromIterable([
          ModelEvent.ModelEvent.TextStart({ type: "text-start", id: "cell" }),
          ModelEvent.ModelEvent.TextDelta({ type: "text-delta", id: "cell", text }),
          ModelEvent.ModelEvent.TextEnd({ type: "text-end", id: "cell" }),
          ModelEvent.ModelEvent.Settle({ type: "settle", stopReason: "stop" })
        ])
      })
  })

  const next = FlowBinding.make({
    flow: {
      name: "cold-start/next",
      description: "Doubles the total so far and adds one.",
      input: Schema.Struct({ after: Schema.Number }),
      output: Schema.Number,
      capabilities: [],
      effects: { reads: [], writes: [], mode: "hermetic", onConflict: "serialize", tier: "sealed" }
    },
    handler: ({ after }) =>
      Effect.sync(() => {
        recorder().calls.push(after)
        return after * 2 + 1
      })
  })

  const seats = SeatResolver.layer({
    resolve: (id) =>
      Effect.succeed(Seat.make({
        id,
        modelId: "scripted",
        model,
        route: {
          prepare: () =>
            Effect.succeed({
              routeId: "cold-start",
              protocolId: "cold-start",
              method: "POST",
              url: "https://example.invalid/v1/messages",
              publicHeaders: { "content-type": "application/json" },
              body: new TextEncoder().encode("{}"),
              bodyText: "{}"
            })
        },
        contextWindowTokens: 200_000
      }))
  })

  const host = AgentAction.layerHost({
    registry: Registry.makeNoop({
      list: () => Effect.succeed([]),
      visible: () => Effect.succeed([]),
      getOption: () => Effect.succeed(Option.none())
    }),
    flows: [FlowBinding.source("cold-start", [next])],
    limits: { calls: 8 },
    capabilityEnvelope: []
  })

  // `atSource` has the controller wait for the sink, as the durable sink does.
  // An ordinary observer reads a buffered stream and hears of a cell only after
  // the next frame is under way.
  const sink = EventSink.layer({
    atSource: true,
    emit: (event) =>
      Effect.sync(() => {
        const run = recorder()
        if (event._tag === "cell-printed") run.prints.push(event.text)
        if (event._tag !== "cell-settled") return
        run.settledAt.push(performance.now())
        run.transitions.push(event.outcome._tag === "settled" ? event.outcome.transition._tag : event.outcome._tag)
        run.onCell()
      })
  })

  // The default engine, with only its realm opens timed.
  const sandbox = Layer.effect(Sandbox.Sandbox)(Effect.map(Sandbox.Sandbox, (engine) =>
    Sandbox.Sandbox.of({
      ...engine,
      openRealm: (options) =>
        Effect.suspend(() => {
          const opening = performance.now()
          return Effect.tap(engine.openRealm!(options), () =>
            Effect.sync(() => {
              const run = recorder()
              run.realms++
              run.realmMs += performance.now() - opening
            }))
        })
    }))).pipe(Layer.provide(Agent.layerSandbox))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(Count.layer, Interpreter.layer(CountFlow)).pipe(
      Layer.provideMerge(Layer.mergeAll(host, seats, sink, Agent.layer)),
      Layer.provideMerge(Layer.mergeAll(QuotaPolicy.layerDefault(), Budget.layerUnbounded())),
      Layer.provideMerge(Layer.merge(sandbox, Steering.layerNoop())),
      Layer.provideMerge(ScriptedJudge.layer),
      Layer.provideMerge(Action.layerImplementations),
      Layer.provideMerge(FlowEngine.layerMemory),
      Layer.provideMerge(NodeCrypto.layer)
    )
  )
  await runtime.context()

  return {
    run: async (executionId, cells, onCell = () => {}) => {
      if (current !== undefined) throw new Error("One host times one run at a time")
      const run: Recorder = {
        cells,
        onCell,
        startedAt: performance.now(),
        realms: 0,
        realmMs: 0,
        askedAt: [],
        settledAt: [],
        calls: [],
        prints: [],
        transitions: []
      }
      current = run
      try {
        const { total } = await runtime.runPromise(CountFlow.execute({ run: executionId }, { executionId }))
        return {
          cells,
          realms: run.realms,
          realmMs: run.realmMs,
          askedMs: run.askedAt.map((at) => at - run.startedAt),
          settledMs: run.settledAt.map((at) => at - run.startedAt),
          calls: run.calls,
          prints: run.prints,
          transitions: run.transitions,
          total
        }
      } finally {
        current = undefined
      }
    },
    close: () => runtime.dispose()
  }
}
