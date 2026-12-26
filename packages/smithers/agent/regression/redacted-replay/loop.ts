/**
 * Runs one scripted session through the production agent loop, offline, and
 * returns everything the loop journaled about it.
 *
 * Both sides of the pilot use this one runner: the private session that fails
 * and the redacted fixture rebuilt from its history. Neither side can assert a
 * failure; it has to come out of the loop.
 */
import * as Cause from "effect/Cause"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Hex from "effect/encoding/Hex"
import * as Exit from "effect/Exit"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { FlowEngine } from "../../../flows/engine/src/index.ts"
import { Flow, FlowRuntime } from "../../../flows/flow/src/index.ts"
import { Node } from "../../../flows/plan/src/index.ts"
import { AgentEvent, FlowBinding } from "../../harness/src/index.ts"
import { Model, ModelEvent, type Route } from "../../model/src/index.ts"
import { Registry } from "../../registry/src/index.ts"
import { Agent, Budget, type FlowEngineLike, QuotaPolicy, Seat } from "../../src/index.ts"
import * as ScriptedJudge from "../../src/ScriptedJudge.ts"

/** What a tool answers one call with. */
export type ToolReply = { readonly ok: Schema.Json } | { readonly fail: string }

/** One host tool a session may call. */
export interface Tool {
  readonly name: string
  readonly description: string
  /** Input keys the tool requires; a call without one is refused as `invalid_input`. */
  readonly requires: ReadonlyArray<string>
  readonly writes: boolean
  /** Answers the call at zero-based `index` of this tool. */
  readonly reply: (input: Schema.Json, index: number) => ToolReply
}

/** One scripted session. */
export interface Session {
  readonly session: string
  readonly prompt: string
  /** The whole model reply at each frame, fences included. The last one repeats. */
  readonly replies: ReadonlyArray<string>
  readonly tools: ReadonlyArray<Tool>
  readonly maxFrames: number
  readonly readOnlyCap: number
  readonly claimCap: number
}

/** What a session left behind: its journal as JSON, and how it ended. */
export interface History {
  readonly events: ReadonlyArray<Schema.Json>
  readonly end: Schema.Json
}

const crypto = Layer.succeed(
  Digest.Digest,
  Digest.Digest.of({
    digest: (algorithm, data) =>
      Effect.promise(() => globalThis.crypto.subtle.digest(algorithm.name, data.slice().buffer)).pipe(
        Effect.map((buffer) => new Uint8Array(buffer))
      ),
    digestHex(algorithm, data) {
      return Effect.map(this.digest(algorithm, data), Hex.encode)
    }
  })
).pipe(Layer.merge(SecureRandom.layerWebCrypto))

const prepared: Route.PreparedRequest = {
  routeId: "evals/redacted-replay",
  protocolId: "evals/redacted-replay",
  method: "POST",
  url: "https://example.invalid/v1/messages",
  publicHeaders: { "content-type": "application/json" },
  body: new TextEncoder().encode("{}"),
  bodyText: "{}"
}
const route: FlowEngineLike.RouteResolver = { prepare: () => Effect.succeed(prepared) }

const registry: Registry.Registry = Registry.makeNoop({
  list: () => Effect.succeed([]),
  visible: () => Effect.succeed([]),
  getOption: () => Effect.succeed(Option.none())
})

const model = (replies: ReadonlyArray<string>): Model.Model => {
  let calls = 0
  return Model.make({
    stream: () =>
      Stream.suspend(() => {
        const text = replies[Math.min(calls, replies.length - 1)] ?? ""
        const id = `reply-${calls++}`
        return Stream.fromIterable([
          ModelEvent.ModelEvent.TextStart({ type: "text-start", id }),
          ModelEvent.ModelEvent.TextDelta({ type: "text-delta", id, text }),
          ModelEvent.ModelEvent.TextEnd({ type: "text-end", id }),
          ModelEvent.ModelEvent.Settle({ type: "settle", stopReason: "stop" })
        ])
      })
  })
}

class ToolFailure extends Schema.TaggedError<ToolFailure>()("ToolFailure", { message: Schema.String }) {}

const bind = (tool: Tool) => {
  let index = 0
  return FlowBinding.make({
    flow: {
      name: tool.name,
      description: tool.description,
      capabilities: [],
      input: Schema.StructWithRest(
        Schema.Struct(Object.fromEntries(tool.requires.map((key) => [key, Schema.Json]))),
        [Schema.Record(Schema.String, Schema.Json)]
      ),
      output: Schema.Json,
      effects: tool.writes
        ? { reads: [], writes: ["/**"], mode: "hermetic", onConflict: "serialize", tier: "irreversible" }
        : { reads: ["/**"], writes: [], mode: "hermetic", onConflict: "serialize", tier: "sealed" }
    },
    publicError: (failure: ToolFailure) => failure.message,
    handler: (input) =>
      Effect.suspend(() => {
        const reply = tool.reply(input as Schema.Json, index++)
        return "ok" in reply ? Effect.succeed(reply.ok) : Effect.fail(new ToolFailure({ message: reply.fail }))
      })
  })
}

const Drive = Flow.make("evals/agent/RedactedReplay", {
  payload: {},
  success: Schema.Unknown,
  error: Schema.Unknown,
  body: () => Node.succeed(undefined)
})

const json = (value: unknown): Schema.Json => JSON.parse(JSON.stringify(value) ?? "null") as Schema.Json
const encodeEvent = Schema.encodeUnknownSync(Schema.toCodecJson(AgentEvent.AgentEvent))

const ended = (exit: Exit.Exit<unknown, unknown>): Schema.Json => {
  if (Exit.isSuccess(exit)) return { ended: "answered" }
  const error = Cause.squash(exit.cause) as { readonly _tag?: unknown; readonly code?: unknown; readonly message?: unknown }
  return { ended: "failed", ...(json({ tag: error._tag, code: error.code, message: error.message }) as object) }
}

/** Runs `session` to its end and returns its history. */
export const run = (session: Session): Effect.Effect<History> =>
  Effect.gen(function*() {
    const engine = yield* FlowRuntime.FlowRuntime
    const scope = yield* Effect.scope
    const settled = Deferred.makeUnsafe<Exit.Exit<unknown, unknown>>()
    const events: Array<Schema.Json> = []
    const body = Effect.gen(function*() {
      const agent = yield* Agent.Agent
      yield* agent.run({
        session: session.session,
        seat: Seat.make({
          id: "anthropic:scripted",
          modelId: "scripted",
          model: model(session.replies),
          route,
          contextWindowTokens: 200_000
        }),
        prompt: session.prompt,
        registry,
        capabilityEnvelope: [],
        maxFrames: session.maxFrames,
        readOnlyCap: session.readOnlyCap,
        claimCap: session.claimCap,
        approvalChannel: false,
        flows: [FlowBinding.source("evals/redacted-replay", session.tools.map(bind))]
      }).pipe(
        Stream.runForEach((event) => Effect.sync(() => events.push(json(encodeEvent(event))))),
        Effect.provide(Layer.merge(Agent.layerDefaults, ScriptedJudge.layer))
      )
    }).pipe(
      Effect.provide(Agent.layer),
      // eslint-disable-next-line no-restricted-syntax -- offline replays have no approved envelope
      Effect.provide(Layer.mergeAll(QuotaPolicy.layerUnclassified(), Budget.layerUnbounded()))
    )
    yield* engine.register(
      Drive,
      () => Effect.onExit(body, (exit) => Effect.asVoid(Deferred.succeed(settled, exit)))
    ).pipe(Scope.provide(scope))
    yield* engine.execute(Drive, { executionId: "redacted-replay", payload: {}, discard: true })
    return { events, end: ended(yield* Deferred.await(settled)) }
  }).pipe(
    Effect.provide(Layer.merge(FlowEngine.layerMemory, crypto)),
    Effect.scoped,
    Effect.orDie
  )
