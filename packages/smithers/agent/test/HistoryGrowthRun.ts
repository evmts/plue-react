/**
 * One agent run of a chosen length, observed turn by turn, with nothing compacted.
 *
 * Shared by `HistoryGrowth.bench.ts`, which times it, and `HistoryGrowth.test.ts`,
 * which holds the shape of its requests. The agent, the controller, the cell
 * sandbox, the memory-backed engine and the Anthropic request encoder are the
 * product's own. Only the model is scripted: every turn it answers at once with
 * one cell that reads a file and prints it, so the history grows by one
 * observation of a known size per turn. No request leaves the process, so the
 * times are the runtime's overhead and never a provider's latency.
 *
 * "Request h" is the model request that carries h settled turns. Work done
 * inside the scripted model (hashing the request, collecting the heap) falls
 * between a request and its reply, which no figure here covers.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Flow, FlowRuntime } from "@smthrs/flow"
import * as FlowBinding from "@smthrs/harness/FlowBinding"
import * as Model from "@smthrs/model/Model"
import * as ModelEvent from "@smthrs/model/ModelEvent"
import * as Route from "@smthrs/model/Route"
import { Node } from "@smthrs/plan"
import * as Registry from "@smthrs/registry/Registry"
import { Effect, Layer, Redacted, Result, Schema, Stream } from "effect"
import { createHash } from "node:crypto"
import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import * as Agent from "../src/Agent.ts"
import { layer as scriptedCompletionJudge } from "../src/ScriptedJudge.ts"
import * as Seat from "../src/Seat.ts"
import * as Safety from "./Safety.ts"

/** What each turn of a run adds to its history. */
export interface Workload {
  readonly turns: number
  /** Size of the file every turn reads and prints. */
  readonly observationBytes: number
  /** Whether each cell binds the same name again or one the realm has not held before. */
  readonly names: "reused" | "fresh"
}

/** What one run did. Every array is indexed by request: entry h belongs to request h. */
export interface Growth {
  /** Milliseconds from the reply to request h - 1 until request h reached the model; entry 0 is unused. */
  readonly overheadMs: ReadonlyArray<number>
  /** Encoded size of the request body. */
  readonly requestBytes: ReadonlyArray<number>
  /** How many times the route encoded a body for this turn. */
  readonly encodings: ReadonlyArray<number>
  /** The first request that did not repeat the one before it and then add to it. */
  readonly rewrittenAt: number | undefined
  /** How many times the file-reading flow ran. */
  readonly reads: number
  readonly compactions: number
  /** Heap and buffers still held after a collection, for each request in `collectAt`. */
  readonly retainedBytes: ReadonlyMap<number, number>
}

const anthropic = Result.getOrThrow(Route.anthropic({ apiKey: Redacted.make("offline") }))

const growthFlow = Flow.make("agent/test/history-growth", {
  payload: {},
  success: Schema.Unknown,
  error: Schema.Unknown,
  body: () => Node.succeed(undefined)
})

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex")

/** Cache markers move to the newest message by design and are not prompt text. */
const withoutMarkers = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value, (key, inner) => key === "cache_control" ? undefined : inner))

/** One digest for everything ahead of the messages, then one per message. */
const wireDigests = (body: Uint8Array): ReadonlyArray<string> => {
  const { messages, ...head } = withoutMarkers(JSON.parse(new TextDecoder().decode(body))) as {
    readonly messages: ReadonlyArray<unknown>
  }
  return [digest(head), ...messages.map(digest)]
}

const collector = (): () => void => {
  setFlagsFromString("--expose-gc")
  return runInNewContext("gc") as () => void
}

/**
 * Runs the workload to completion and reports it; a run that fails, rejects.
 *
 * Collecting the heap disturbs the timings of the turns after it, so ask for
 * `collectAt` in a run whose times are not used.
 */
export const run = async (workload: Workload, collectAt: ReadonlyArray<number> = []): Promise<Growth> => {
  const overheadMs: Array<number> = []
  const requestBytes: Array<number> = []
  const encodings: Array<number> = []
  const retainedBytes = new Map<number, number>()
  const collect = collectAt.length === 0 ? undefined : collector()
  let body: Uint8Array = new Uint8Array()
  let encoded = 0
  let previous: ReadonlyArray<string> = []
  let rewrittenAt: number | undefined
  let reads = 0
  let compactions = 0
  let repliedAt = 0

  const read = FlowBinding.make({
    flow: {
      name: "read",
      description: "Reads one file.",
      capabilities: [],
      input: Schema.Struct({ path: Schema.String }),
      output: Schema.String,
      effects: { reads: [], writes: [], mode: "hermetic", onConflict: "serialize", tier: "sealed" }
    } as const,
    handler: ({ path }) =>
      Effect.sync(() => {
        reads++
        return `${path}: `.padEnd(workload.observationBytes, "lorem ipsum ")
      })
  })

  const model = Model.make({
    stream: () =>
      Stream.suspend(() => {
        const reachedAt = performance.now()
        const turn = requestBytes.length
        overheadMs.push(turn === 0 ? 0 : reachedAt - repliedAt)
        requestBytes.push(body.byteLength)
        encodings.push(encoded)
        const digests = wireDigests(body)
        if (!previous.every((entry, index) => entry === digests[index])) rewrittenAt ??= turn
        previous = digests
        body = new Uint8Array()
        encoded = 0
        if (collect !== undefined && collectAt.includes(turn)) {
          collect()
          const { arrayBuffers, heapUsed } = process.memoryUsage()
          retainedBytes.set(turn, heapUsed + arrayBuffers)
        }
        const label = String(turn).padStart(3, "0")
        const name = workload.names === "fresh" ? `text${label}` : "text"
        const source = turn + 1 === workload.turns
          ? `ctx.done("done")`
          : `const ${name} = await ctx.call("read", { path: "src/f${label}.ts" })\nconsole.log(${name})`
        repliedAt = performance.now()
        return Stream.fromIterable([
          ModelEvent.ModelEvent.TextStart({ type: "text-start", id: "cell" }),
          ModelEvent.ModelEvent.TextDelta({ type: "text-delta", id: "cell", text: `\`\`\`cell\n${source}\n\`\`\`` }),
          ModelEvent.ModelEvent.TextEnd({ type: "text-end", id: "cell" }),
          ModelEvent.ModelEvent.Settle({ type: "settle", stopReason: "stop" })
        ])
      })
  })

  const seat = Seat.make({
    id: "anthropic:scripted",
    modelId: "claude-sonnet-4-6",
    model,
    route: {
      prepare: (request) =>
        Effect.tap(Route.prepare(anthropic, request), (prepared) =>
          Effect.sync(() => {
            encoded++
            body = prepared.body
          }))
    },
    // Zero disarms compaction: the window only ever grows.
    contextWindowTokens: 0
  })

  const program = Effect.gen(function*() {
    const agent = yield* Agent.Agent
    yield* agent.run({
      session: "history-growth",
      seat,
      prompt: "Read every file.",
      registry: Registry.makeNoop({}),
      flows: [FlowBinding.source("read", [read])],
      maxFrames: workload.turns
    }).pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (event._tag === "compaction-settled") compactions++
        })
      ),
      Effect.provide(Layer.merge(Agent.layerDefaults, scriptedCompletionJudge))
    )
  }).pipe(Effect.provide(Agent.layer), Effect.provide(Safety.layer))

  await Effect.gen(function*() {
    const engine = yield* FlowRuntime.FlowRuntime
    yield* engine.register(growthFlow, () => program)
    yield* engine.execute(growthFlow, { executionId: "history-growth", payload: {} })
  }).pipe(
    Effect.provide(Layer.mergeAll(FlowEngine.layerMemory, NodeCrypto.layer)),
    Effect.scoped,
    Effect.runPromise
  )

  return { overheadMs, requestBytes, encodings, rewrittenAt, reads, compactions, retainedBytes }
}

/** How many bytes each request added to the one before it; entry 0 is unused. */
export const addedBytes = (growth: Growth): ReadonlyArray<number> =>
  growth.requestBytes.map((bytes, index) => index === 0 ? 0 : bytes - growth.requestBytes[index - 1]!)

/** Largest minus smallest. */
export const spread = (values: ReadonlyArray<number>): number => Math.max(...values) - Math.min(...values)
