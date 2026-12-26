/**
 * The page's side of the bridge: pairs with the process a visitor started on their own machine and runs prompts on
 * their agent through it.
 *
 * The page says a port, a pairing code, prompts and cancels, and connects only to `ws://127.0.0.1`. It trusts nothing
 * it hears: every frame is decoded, an event of another run is dropped, and each run is one `started`, then its
 * output, then exactly one end, whatever the bridge does.
 */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import type * as Scope from "effect/Scope"
import * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import { FailureCode, type RunEvent, type RunRequest, type Runner } from "../contract.ts"
import { fitsBytes, LOCAL_LIMITS, makeOutputMeter } from "../limits.ts"
import * as Wire from "./Wire.ts"

/** Why the page could not connect. */
export class BridgeError extends Schema.TaggedError<BridgeError>()("@smthrs/agent-site/BridgeError", {
  code: FailureCode
}) {}

export interface Connection {
  readonly runner: Runner
  readonly agent: { readonly name: string }
  /** Completes when the connection is over, for whatever reason. Never fails. */
  readonly lost: Effect.Effect<void>
}

/**
 * Chromium holds the socket while it asks the visitor whether this page may reach their machine, so opening waits for
 * a person. Pairing starts once it is open, and waits for the agent to start, which the bridge gives 60 s.
 */
const OPEN_WITHIN = "2 minutes"
const PAIR_WITHIN = "70 seconds"
/** How long a cancelled run has to end before the page hangs up instead. The bridge stops the agent either way. */
const CANCEL_WITHIN = "15 seconds"

const isEnd = (event: RunEvent) => event.type === "done" || event.type === "failed" || event.type === "cancelled"

interface Active {
  readonly id: string
  readonly events: Queue.Queue<RunEvent>
  readonly over: Deferred.Deferred<void>
  readonly output: ReturnType<typeof makeOutputMeter>
  started: boolean
  cancelled: boolean
}

/** {@link connect} over the `WebSocket` it is given. */
export const connectWith = (
  options: { readonly port: number; readonly code: string }
): Effect.Effect<Connection, BridgeError, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.gen(function*() {
    const refuse = (code: FailureCode) => new BridgeError({ code })
    if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65_535 || !Wire.isCode(options.code)) {
      return yield* refuse("bridge_refused")
    }
    const socket = yield* Socket.makeWebSocket(`ws://127.0.0.1:${options.port}${Wire.PATH}`, {
      protocols: [Wire.SUBPROTOCOL],
      openTimeout: OPEN_WITHIN
    })
    const { write } = yield* socket.writer
    // Nothing listening, a refused origin and a browser that blocks the page all look the same from here.
    const { pull } = yield* socket.reader.pipe(
      Effect.catchDefect(() => Effect.fail(undefined)),
      Effect.mapError(() => refuse("bridge_unreachable"))
    )
    const send = (frame: Wire.ToBridge) => write(Wire.encode(frame)).pipe(Effect.ignore)

    const paired = yield* Deferred.make<{ readonly name: string }, BridgeError>()
    const lost = yield* Deferred.make<void>()
    const hungUp = yield* Deferred.make<void>()
    let active: Active | undefined

    /** Passes one event of the run in flight on, in the order the contract promises. False when it is one too many. */
    const accept = (event: RunEvent): boolean => {
      if (active === undefined || event.id !== active.id) return true
      if (!active.started) Queue.offerUnsafe(active.events, { type: "started", id: event.id, source: "local" })
      active.started = true
      if (event.type === "started") return true
      if (event.type === "text") active.output.take(event.text)
      else if (event.type === "call") active.output.take(event.name + event.input)
      else if (event.type === "result") active.output.take(event.output)
      if (active.output.exceeded() && !isEnd(event)) return false
      Queue.offerUnsafe(active.events, event)
      if (isEnd(event)) {
        Deferred.doneUnsafe(active.over, Effect.void)
        active = undefined
      }
      return true
    }
    const end = (code: FailureCode) =>
      Effect.sync(() => {
        if (active !== undefined) accept({ type: "failed", id: active.id, code, retryable: false })
        Deferred.doneUnsafe(paired, Effect.fail(refuse(code)))
        Deferred.doneUnsafe(lost, Effect.void)
      })

    /** Reads until the socket ends or says something it may not: why no more events will come. */
    const read: Effect.Effect<FailureCode> = Effect.gen(function*() {
      while (true) {
        for (const data of yield* pull) {
          const frame = typeof data === "string" && data.length <= Wire.maxFrameToPage(LOCAL_LIMITS)
            ? Wire.decodeToPage(data)
            : Option.none()
          if (Option.isNone(frame)) return "protocol" as const
          if (frame.value.type === "refused") return frame.value.code
          if (frame.value.type === "paired") Deferred.doneUnsafe(paired, Effect.succeed(frame.value.agent))
          else if (!accept(frame.value.event)) return "limit_output" as const
        }
      }
    }).pipe(
      Effect.catch(() => Effect.succeed("bridge_lost" as const)),
      Effect.raceFirst(Effect.as(Deferred.await(hungUp), "bridge_lost" as const))
    )
    yield* read.pipe(
      Effect.flatMap(end),
      Effect.ensuring(end("bridge_lost")),
      Effect.andThen(write(new Socket.CloseEvent(1000)).pipe(Effect.ignore)),
      Effect.forkScoped
    )
    yield* send({ type: "pair", code: options.code })
    const agent = yield* Deferred.await(paired).pipe(
      Effect.timeoutOrElse({ duration: PAIR_WITHIN, orElse: () => Effect.fail(refuse("bridge_unreachable")) })
    )

    const refused = (id: string, code: FailureCode, retryable: boolean): Stream.Stream<RunEvent> =>
      Stream.make({ type: "started", id, source: "local" }, { type: "failed", id, code, retryable })

    const run = ({ id, prompt }: RunRequest): Stream.Stream<RunEvent> =>
      Stream.unwrap(Effect.gen(function*() {
        if (!fitsBytes(prompt, LOCAL_LIMITS.inputBytes)) return refused(id, "limit_input", false)
        const events = yield* Queue.unbounded<RunEvent>()
        const over = yield* Deferred.make<void>()
        const output = makeOutputMeter(LOCAL_LIMITS.outputBytes)
        const mine: Active = { id, events, over, output, started: false, cancelled: false }
        // A run that is being cancelled still holds the agent for a moment: the next one waits for that.
        while (active?.cancelled === true) yield* Deferred.await(active.over)
        if (Deferred.isDoneUnsafe(lost)) return refused(id, "bridge_lost", false)
        const admitted = yield* Effect.acquireRelease(
          Effect.suspend(() => {
            if (active !== undefined) return Effect.succeed(false)
            active = mine
            return Effect.as(send({ type: "run", request: { id, prompt } }), true)
          }),
          () =>
            Effect.suspend(() => {
              if (active !== mine) return Effect.void
              mine.cancelled = true
              return send({ type: "cancel", id }).pipe(
                Effect.andThen(Deferred.await(over)),
                Effect.timeoutOrElse({
                  duration: CANCEL_WITHIN,
                  orElse: () => Effect.andThen(Deferred.succeed(hungUp, undefined), Deferred.await(over))
                })
              )
            })
        )
        return admitted ? Stream.fromQueue(events).pipe(Stream.takeUntil(isEnd)) : refused(id, "bridge_refused", true)
      }))

    return { runner: { source: "local", run }, agent, lost: Deferred.await(lost) }
  })

/**
 * Pairs with the bridge on this machine. The connection, and with it the agent, ends with the scope. Interrupting a
 * run's stream cancels the run, and finishes once the agent has stopped.
 */
export const connect = (
  options: { readonly port: number; readonly code: string }
): Effect.Effect<Connection, BridgeError, Scope.Scope> =>
  connectWith(options).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal))
