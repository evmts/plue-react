/**
 * The bridge: one WebSocket server on 127.0.0.1 that lets one page run prompts on the visitor's own agent.
 *
 * The visitor's command line decides everything the agent is: its command, folder, environment and permissions. The
 * page can send a pairing code, a prompt and a cancel, and gets back run events and failure codes. A socket is refused
 * before it opens unless its Origin, Host, path and subprotocol are exactly right. The agent starts when a page pairs
 * and stops, with everything it started in its process group, when the page goes, a run ends any way but `done`, or
 * the bridge stops.
 */
import * as NodeSocketServer from "@effect/platform-node/NodeSocketServer"
import type * as NodeWS from "@effect/platform-node/NodeWS"
import type * as Acp from "@smthrs/agent/Acp"
import * as Cause from "effect/Cause"
import * as Clock from "effect/Clock"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as FiberHandle from "effect/FiberHandle"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Socket from "effect/socket/Socket"
import type { IncomingMessage } from "node:http"
import type { FailureCode, RunEvent, RunRequest } from "../src/contract.ts"
import * as Wire from "../src/bridge/Wire.ts"
import { fitsBytes, type Limits, LOCAL_LIMITS, makeOutputMeter } from "../src/limits.ts"
import * as Agent from "./Agent.ts"
import * as Events from "./Events.ts"
import * as Pairing from "./Pairing.ts"

export interface Options {
  readonly command: Agent.Command
  readonly folder: string
  readonly env: Readonly<Record<string, string>>
  readonly permission: "reject" | undefined
  /** What the page calls the agent. */
  readonly name: string
  /** The exact origins a page may come from. */
  readonly origins: ReadonlyArray<string>
  readonly port: number
  /** Values the page is never sent. */
  readonly secrets: ReadonlyArray<string>
  /** Runs with each new pairing code, once the bridge listens. */
  readonly onCode: (code: string) => Effect.Effect<void>
  readonly limits?: Limits
  readonly pairing?: Pairing.Rules
  readonly times?: Times
}

export interface Times {
  /** From the socket opening to its pairing code. */
  readonly pairMs: number
  /** From the agent's process starting to its session. A command may have to download the agent first. */
  readonly startMs: number
}

export const TIMES: Times = { pairMs: 10_000, startMs: 60_000 }

/** Sockets that may be open before one of them pairs. */
const MAX_WAITING = 4
/** The page gets a run's events in batches this far apart, its text joined, however fast the agent writes. */
const BATCH_MS = 16

export class BridgeStopped extends Schema.TaggedError<BridgeStopped>()("@smthrs/agent-site/BridgeStopped", {
  reason: Schema.Literals(["port_in_use", "cannot_listen", "too_many_codes"])
}) {}

type Refusal = "host" | "origin" | "path" | "subprotocol" | "busy"

/** Why a socket may not open, before anything it says is read. */
const refusalOf = (request: IncomingMessage, host: string, origins: ReadonlyArray<string>): Refusal | undefined => {
  if (request.headers.host !== host) return "host"
  if (request.headers.origin === undefined || !origins.includes(request.headers.origin)) return "origin"
  if (request.url !== Wire.PATH) return "path"
  const offered = (request.headers["sec-websocket-protocol"] ?? "").split(",").map((name) => name.trim())
  return offered.includes(Wire.SUBPROTOCOL) ? undefined : "subprotocol"
}

/** Why a connection ended before the page left by itself. */
class Ended extends Schema.TaggedError<Ended>()("@smthrs/agent-site/Ended", {
  code: Schema.Literals(["gone", "protocol", "bridge_refused", "agent_failed", "limit_output"])
}) {}

type Outcome = { readonly type: "done" } | { readonly type: "cancelled" } | {
  readonly type: "failed"
  readonly code: FailureCode
  readonly retryable: boolean
}
const failed = (code: FailureCode, retryable: boolean): Outcome => ({ type: "failed", code, retryable })

/** Text events next to each other in one batch, joined. */
const joined = (events: ReadonlyArray<RunEvent>): ReadonlyArray<RunEvent> =>
  events.reduce<Array<RunEvent>>((batch, event) => {
    const last = batch.at(-1)
    if (event.type === "text" && last?.type === "text" && last.id === event.id) {
      batch[batch.length - 1] = { ...last, text: last.text + event.text }
    } else batch.push(event)
    return batch
  }, [])

const log = (message: string, fields: Record<string, string | number>) =>
  Effect.logInfo(message).pipe(Effect.annotateLogs(fields))

/** Serves until it is interrupted or has to stop itself. Either way it is no longer listening, and no agent is left. */
export const serve = (options: Options): Effect.Effect<never, BridgeStopped> =>
  Effect.gen(function*() {
    const limits = options.limits ?? LOCAL_LIMITS
    const times = options.times ?? TIMES
    const rules = options.pairing ?? Pairing.RULES
    const pairing = Pairing.make(rules)
    const stopped = yield* Deferred.make<never, BridgeStopped>()
    const refusals = yield* Queue.sliding<Refusal>(16)
    const host = `127.0.0.1:${options.port}`
    let waiting = 0
    let paired = false

    const server = yield* NodeSocketServer.makeWebSocket({
      host: "127.0.0.1",
      port: options.port,
      maxPayload: Wire.maxFrameToBridge(limits),
      perMessageDeflate: false,
      handleProtocols: () => Wire.SUBPROTOCOL,
      verifyClient: ({ req }: { readonly req: IncomingMessage }, answer: (open: boolean, status?: number) => void) => {
        const refusal = refusalOf(req, host, options.origins) ?? (waiting >= MAX_WAITING ? "busy" : undefined)
        if (refusal === undefined) return answer(true)
        Queue.offerUnsafe(refusals, refusal)
        answer(false, refusal === "busy" ? 503 : 403)
      }
    }).pipe(Effect.mapError((error) => {
      const cause = "cause" in error.reason ? error.reason.cause as { readonly code?: unknown } | undefined : undefined
      return new BridgeStopped({ reason: cause?.code === "EADDRINUSE" ? "port_in_use" : "cannot_listen" })
    }))
    yield* Queue.take(refusals).pipe(
      Effect.flatMap((refusal) => log("bridge.page", { outcome: `refused_${refusal}` })),
      Effect.forever,
      Effect.forkScoped
    )

    // A code nobody used in time is replaced, so the last one printed is always the one that works.
    const codes = yield* FiberHandle.make()
    const offerCode = FiberHandle.run(
      codes,
      pairing.issue.pipe(
        Effect.flatMap(options.onCode),
        Effect.andThen(Effect.sleep(rules.lifetimeMs)),
        Effect.forever
      )
    )

    const claim = (code: string): Effect.Effect<void, Ended, Scope.Scope> =>
      Effect.gen(function*() {
        const answer = paired ? "refused" : yield* pairing.claim(code)
        if (answer === "exhausted") yield* Deferred.fail(stopped, new BridgeStopped({ reason: "too_many_codes" }))
        if (answer !== "paired") return yield* new Ended({ code: "bridge_refused" })
        // Uninterrupted from the claim: a page that pairs always gives the bridge back. Released last, once the agent
        // has stopped.
        paired = true
        yield* FiberHandle.clear(codes)
        yield* Effect.addFinalizer((exit) =>
          Effect.suspend(() => {
            paired = false
            return Exit.hasInterrupts(exit) ? Effect.void : offerCode
          })
        )
      }).pipe(Effect.uninterruptible)

    yield* offerCode
    return yield* server.run((socket) =>
      connection(socket, { ...options, limits, times }, {
        claim,
        waiting: Effect.acquireRelease(
          Effect.sync(() => {
            waiting += 1
          }),
          () =>
            Effect.sync(() => {
              waiting -= 1
            })
        )
      })
    ).pipe(
      Effect.mapError(() => new BridgeStopped({ reason: "cannot_listen" })),
      Effect.raceFirst(Deferred.await(stopped))
    )
  }).pipe(Effect.scoped)

/** One socket, from opening to its end. It never fails: how it ended is logged as a code. */
const connection = (
  socket: Socket.Socket,
  options: Options & { readonly limits: Limits; readonly times: Times },
  bridge: {
    readonly claim: (code: string) => Effect.Effect<void, Ended, Scope.Scope>
    readonly waiting: Effect.Effect<void, never, Scope.Scope>
  }
): Effect.Effect<void> =>
  Effect.gen(function*() {
    // The server gives each connection its own `ws` socket, which its type doesn't say.
    const raw = Option.getOrThrow(yield* Effect.serviceOption(Socket.WebSocket)) as unknown as NodeWS.WebSocket
    // Says goodbye, and doesn't wait long for the page to answer it.
    yield* Effect.addFinalizer(() =>
      Effect.callback<void>((resume) => {
        if (raw.readyState === raw.CLOSED) return resume(Effect.void)
        raw.once("close", () => resume(Effect.void))
        raw.close(1000)
      }).pipe(Effect.timeoutOrElse({ duration: 1000, orElse: () => Effect.sync(() => raw.terminate()) }))
    )
    const { write } = yield* socket.writer
    const { pull } = yield* socket.reader
    const send = (frame: Wire.ToPage) => write(Wire.encode(frame)).pipe(Effect.ignore)
    const inbox = yield* Queue.unbounded<Wire.ToBridge>()
    const read = Effect.gen(function*() {
      let since = 0
      let count = 0
      while (true) {
        for (const frame of yield* pull.pipe(Effect.mapError(() => new Ended({ code: "gone" })))) {
          const now = yield* Clock.currentTimeMillis
          if (now - since >= Wire.FRAME_RATE.windowMs) {
            since = now
            count = 0
          }
          count += 1
          const decoded = typeof frame === "string" ? Wire.decodeToBridge(frame) : Option.none()
          if (count > Wire.FRAME_RATE.frames || Option.isNone(decoded)) return yield* new Ended({ code: "protocol" })
          yield* Queue.offer(inbox, decoded.value)
        }
      }
    })
    const pair = Effect.gen(function*() {
      const first = yield* Queue.take(inbox).pipe(Effect.timeoutOption(options.times.pairMs))
      if (Option.isNone(first)) return yield* new Ended({ code: "bridge_refused" })
      if (first.value.type !== "pair") return yield* new Ended({ code: "protocol" })
      return first.value.code
    })
    const ended = yield* Effect.scoped(Effect.andThen(bridge.waiting, pair)).pipe(
      Effect.flatMap(bridge.claim),
      Effect.andThen(log("bridge.page", { outcome: "paired" })),
      Effect.andThen(session(options, inbox, send)),
      Effect.raceFirst(read),
      Effect.flip
    )
    if (ended.code !== "gone") {
      yield* send({ type: "refused", code: ended.code })
      yield* write(new Socket.CloseEvent(1008)).pipe(Effect.ignore)
    }
    yield* log("bridge.page", { outcome: ended.code })
  }).pipe(
    Effect.scoped,
    Effect.catchCause((cause) =>
      log("bridge.page", { outcome: Cause.hasInterruptsOnly(cause) ? "stopped" : "failed" })
    )
  )

/** A paired page's agent and its runs, one at a time. */
const session = (
  options: Options & { readonly limits: Limits; readonly times: Times },
  inbox: Queue.Dequeue<Wire.ToBridge>,
  send: (frame: Wire.ToPage) => Effect.Effect<void>
): Effect.Effect<never, Ended, Scope.Scope> =>
  Effect.gen(function*() {
    const { limits, times } = options
    const outbox = yield* Queue.unbounded<RunEvent>()
    yield* Queue.takeAll(outbox).pipe(
      Effect.flatMap((events) => Effect.forEach(joined(events), (event) => send({ type: "event", event }), { discard: true })),
      Effect.andThen(Effect.sleep(BATCH_MS)),
      Effect.forever,
      Effect.forkScoped
    )

    let onUpdate: (update: Acp.Update) => Effect.Effect<void> = () => Effect.void
    let current: { readonly agent: Agent.Agent; readonly scope: Scope.Closeable } | undefined
    const stopAgent = Effect.suspend(() => {
      const stopping = current
      current = undefined
      return stopping === undefined ? Effect.void : Scope.close(stopping.scope, Exit.void)
    })
    const parent = yield* Scope.Scope
    /** The agent of the last run while it still runs, else a new one. */
    const ready = Effect.gen(function*() {
      if (current?.agent.running() === true) return current.agent
      yield* stopAgent
      const scope = yield* Scope.fork(parent)
      const agent = yield* Agent.start({
        command: options.command,
        folder: options.folder,
        env: options.env,
        permission: options.permission,
        maxLine: limits.outputBytes * 4,
        startMs: times.startMs,
        onUpdate: (update) => onUpdate(update)
      }).pipe(
        Scope.provide(scope),
        Effect.tapError((error) =>
          log("bridge.agent", {
            outcome: "not_started",
            reason: error.reason,
            ...(error.rpcCode === undefined ? {} : { rpcCode: error.rpcCode })
          })
        ),
        Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause)))
      )
      current = { agent, scope }
      yield* log("bridge.agent", { outcome: "started" })
      return agent
    })

    yield* ready.pipe(Effect.mapError((error) => new Ended({ code: error.code })))
    yield* send({ type: "paired", agent: { name: options.name } })

    let active: { readonly id: string; readonly cancel: Deferred.Deferred<Outcome> } | undefined
    const run = (request: RunRequest, cancel: Deferred.Deferred<Outcome>) =>
      Effect.gen(function*() {
        const { id } = request
        const startedAt = yield* Clock.currentTimeMillis
        const translator = Events.make(id, options.secrets)
        const meter = makeOutputMeter(limits.outputBytes)
        // The answer so far: the agent's text since its last tool call.
        let answer = ""
        yield* Queue.offer(outbox, { type: "started", id, source: "local" })
        const deliver = (events: ReadonlyArray<Events.Output>) =>
          Effect.gen(function*() {
            for (const event of events) {
              if (meter.exceeded()) return
              if (event.type === "text") {
                const text = meter.take(event.text)
                answer += text
                if (text !== "") yield* Queue.offer(outbox, { ...event, text })
              } else if (event.type === "call") {
                answer = ""
                yield* Queue.offer(outbox, { ...event, name: meter.take(event.name), input: meter.take(event.input) })
              } else yield* Queue.offer(outbox, { ...event, output: meter.take(event.output) })
              if (meter.exceeded()) yield* Deferred.succeed(cancel, failed("limit_output", false))
            }
          })
        const turn = Effect.gen(function*() {
          if (!fitsBytes(request.prompt, limits.inputBytes)) return failed("limit_input", false)
          const agent = yield* ready
          onUpdate = (update) =>
            Effect.gen(function*() {
              const events = translator.take(update)
              if (translator.steps() > limits.steps) return yield* Deferred.succeed(cancel, failed("limit_steps", false))
              yield* deliver(events)
            })
          const failure = Agent.failureOf(yield* agent.prompt(request.prompt))
          return failure === undefined
            ? { type: "done" } as const
            : failure === "cancelled"
            ? { type: "cancelled" } as const
            : failed(failure, false)
        }).pipe(
          Effect.catchTag("@smthrs/agent-site/AgentError", (error) =>
            log("bridge.agent", {
              outcome: "failed",
              reason: error.reason,
              ...(error.rpcCode === undefined ? {} : { rpcCode: error.rpcCode })
            }).pipe(Effect.as(failed(error.code, error.code === "agent_failed")))),
          Effect.catchDefect(() => Effect.succeed(failed("agent_failed", true)))
        )
        const working = yield* Effect.forkScoped(turn)
        const stop = yield* Effect.raceFirst(
          Effect.as(Fiber.await(working), undefined),
          Effect.raceFirst(Deferred.await(cancel), Effect.as(Effect.sleep(limits.wallMs), failed("limit_time", false)))
        )
        if (stop !== undefined) {
          // The agent hears that its turn is over and has a moment to end it. Then its process goes.
          yield* current?.agent.cancel ?? Effect.void
          yield* Fiber.await(working).pipe(Effect.timeoutOption(Agent.STOP_GRACE_MS))
        }
        const first = stop ?? (yield* Fiber.join(working))
        yield* Fiber.interrupt(working)
        onUpdate = () => Effect.void
        yield* deliver(translator.end())
        const outcome = first.type === "done" && meter.exceeded() ? failed("limit_output", false) : first
        if (outcome.type !== "done") yield* stopAgent
        yield* log("bridge.run", {
          outcome: outcome.type === "failed" ? outcome.code : outcome.type,
          durationMs: (yield* Clock.currentTimeMillis) - startedAt,
          steps: translator.steps(),
          outputBytes: meter.bytes()
        })
        // Free before its last event leaves, so the page may start the next run the moment it reads it.
        active = undefined
        yield* Queue.offer(
          outbox,
          outcome.type === "done" ? { type: "done", id, output: answer } : { ...outcome, id }
        )
      }).pipe(Effect.scoped, Effect.withSpan("bridge.run"))

    while (true) {
      const frame = yield* Queue.take(inbox)
      if (frame.type === "pair") return yield* new Ended({ code: "protocol" })
      if (frame.type === "cancel") {
        if (active?.id === frame.id) yield* Deferred.succeed(active.cancel, { type: "cancelled" })
        continue
      }
      const { id } = frame.request
      if (active?.id === id) return yield* new Ended({ code: "protocol" })
      if (active !== undefined) {
        yield* Queue.offerAll(outbox, [
          { type: "started", id, source: "local" },
          { type: "failed", id, code: "bridge_refused", retryable: true }
        ])
        continue
      }
      const cancel = yield* Deferred.make<Outcome>()
      active = { id, cancel }
      yield* Effect.forkScoped(run(frame.request, cancel))
    }
  })
