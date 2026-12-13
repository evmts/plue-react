/**
 * The reconnecting WebSocket a page holds to a presence room: one socket to a
 * host that speaks `PresenceProtocol`.
 *
 * {@link connect} dials the room's URL and keeps dialing it. The room's first
 * roster opens the connection; every roster after it updates `roster`.
 *
 * - **Only the latest state is kept.** `set` remembers it and sends it while
 *   open, and again after every reconnect, since a fresh connection joins
 *   with no state. A state the room already holds is not sent again.
 * - **States are paced.** At most one state goes out per
 *   `PresenceProtocol.stateIntervalMs`; a state set sooner waits until the
 *   interval has passed, and only the latest by then is sent.
 * - **Reconnects follow the protocol.** A final close
 *   (`PresenceProtocol.isFinal`) never redials. Any other close redials after
 *   `PresenceProtocol.reconnectDelay(attempt)` on Effect's clock, until the
 *   attempts run out; a roster resets the count.
 * - **The scope owns it.** Closing the scope closes the socket with 1000 and
 *   stops redialing.
 *
 * The socket comes from Effect's `Socket.WebSocketConstructor` service. In a
 * browser, `Socket.layerWebSocketConstructorGlobal` from `effect/socket/Socket`
 * provides the page's own `WebSocket`.
 *
 * @since 1.0.0-rc.17
 */

import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as PlatformError from "effect/PlatformError"
import * as PubSub from "effect/PubSub"
import * as Queue from "effect/Queue"
import type * as Scope from "effect/Scope"
import * as Socket from "effect/socket/Socket"
import type * as Stream from "effect/Stream"
import * as SubscriptionRef from "effect/SubscriptionRef"
import { fits } from "./internal/PresenceWire.ts"
import {
  decodeServerFrame,
  encodeClientFrame,
  isFinal,
  maxFrameBytes,
  maxStateBytes,
  type Participant,
  reconnectDelay,
  type ServerFrame,
  stateIntervalMs
} from "./PresenceProtocol.ts"

/**
 * Where the connection stands.
 *
 * - `Connecting`: dialing, or connected and waiting for the room's first
 *   roster;
 * - `Open`: joined, as connection `self`;
 * - `Offline`: closed with `code`, and redialing as reconnect `attempt`
 *   (1 for the first) after its delay;
 * - `Closed`: closed with `code`, either final or after the last attempt;
 *   final.
 *
 * @category models
 * @since 1.0.0-rc.17
 */
export type Status =
  | { readonly _tag: "Connecting" }
  | { readonly _tag: "Open"; readonly self: string }
  | { readonly _tag: "Offline"; readonly attempt: number; readonly code: number }
  | { readonly _tag: "Closed"; readonly code: number }

/**
 * An open connection to a presence room.
 *
 * @category models
 * @since 1.0.0-rc.17
 */
export interface Connection {
  /**
   * Keeps `state` as this participant's latest; sends it when open, no sooner
   * than `PresenceProtocol.stateIntervalMs` after the last state sent, and
   * again after every reconnect. Only the latest is ever sent. A state over
   * `PresenceProtocol.maxStateBytes` or an encoded frame over
   * `PresenceProtocol.maxFrameBytes` dies before changing the latest state.
   */
  readonly set: (state: string | null) => Effect.Effect<void>
  /** The current roster, then every change, until the scope closes; empty while not open. */
  readonly roster: Stream.Stream<ReadonlyArray<Participant>>
  /** The current status, then every change, until the scope closes. */
  readonly status: Stream.Stream<Status>
}

type Event =
  | { readonly _tag: "Message"; readonly frame: ServerFrame }
  | { readonly _tag: "Close"; readonly code: number }

interface Outcome {
  readonly code: number
  readonly opened: boolean
}

/** The code a connection that dropped without a close frame reports. */
const dropped = 1006

const empty: ReadonlyArray<Participant> = []

/**
 * Connects to the presence room at `url` and keeps it connected until the
 * scope closes. The connection starts dialing at once; `status` says where it
 * stands.
 *
 * @category constructors
 * @since 1.0.0-rc.17
 */
export const connect = (url: string): Effect.Effect<Connection, never, Scope.Scope | Socket.WebSocketConstructor> =>
  Effect.gen(function*() {
    const construct = yield* Socket.WebSocketConstructor
    const status = yield* Effect.acquireRelease(
      SubscriptionRef.make<Status>({ _tag: "Connecting" }),
      (ref) => PubSub.shutdown(ref.pubsub)
    )
    const roster = yield* Effect.acquireRelease(
      SubscriptionRef.make(empty),
      (ref) => PubSub.shutdown(ref.pubsub)
    )
    const emptyFrame = encodeClientFrame({ type: "state", state: null })
    const live: {
      socket: Socket.WebSocketLike | undefined
      open: boolean
      frame: string
      sent: string
      sentAt: number
    } = { socket: undefined, open: false, frame: emptyFrame, sent: emptyFrame, sentAt: Number.NEGATIVE_INFINITY }

    /** Wakes the pacer: a state is waiting for its interval to pass. */
    const pending = yield* Queue.sliding<void>(1)

    /**
     * Sends the latest state once open, unless the room already holds it; one
     * due before `stateIntervalMs` has passed waits for the pacer instead.
     */
    const writeState = Effect.gen(function*() {
      const { frame, open, sent, socket } = live
      if (socket === undefined || !open || frame === sent) return
      const now = yield* Clock.currentTimeMillis
      if (now < live.sentAt + stateIntervalMs) {
        Queue.offerUnsafe(pending, undefined)
        return
      }
      live.sent = frame
      live.sentAt = now
      socket.send(frame)
    })

    /** Sends a waiting state once its interval has passed. */
    const pace = Effect.forever(Effect.gen(function*() {
      yield* Queue.take(pending)
      yield* Effect.sleep(Math.max(live.sentAt + stateIntervalMs - (yield* Clock.currentTimeMillis), 0))
      yield* writeState
    }))

    /** Opens one socket whose events land in `events`; returns its hang-up. */
    const dial = (events: Queue.Queue<Event>): () => void => {
      let socket: Socket.WebSocketLike
      try {
        socket = construct(url)
      } catch {
        Queue.offerUnsafe(events, { _tag: "Close", code: dropped })
        return () => {}
      }
      let closed = false
      const onMessage = (event: Socket.WebSocketEvent) => {
        if (closed || typeof event.data !== "string") return
        const frame = decodeServerFrame(event.data)
        if (frame === undefined) return
        // Rosters are snapshots. Only the newest one precedes the close.
        Queue.takeUnsafe(events)
        Queue.offerUnsafe(events, { _tag: "Message", frame })
      }
      // A close event always follows an error event.
      const onError = () => {}
      const onClose = (event: Socket.WebSocketEvent) => {
        if (closed) return
        closed = true
        live.socket = undefined
        live.open = false
        Queue.offerUnsafe(events, { _tag: "Close", code: event.code ?? dropped })
      }
      socket.addEventListener("message", onMessage)
      socket.addEventListener("error", onError)
      socket.addEventListener("close", onClose)
      live.socket = socket
      // A fresh connection joins with no state.
      live.sent = emptyFrame
      return () => {
        socket.removeEventListener("message", onMessage)
        socket.removeEventListener("error", onError)
        socket.removeEventListener("close", onClose)
        live.socket = undefined
        live.open = false
        socket.close(1000)
      }
    }

    /** One connection, from dialing to its close. */
    const session: Effect.Effect<Outcome> = Effect.scoped(Effect.gen(function*() {
      const events = yield* Queue.bounded<Event>(2)
      yield* Effect.acquireRelease(Effect.sync(() => dial(events)), (hangUp) => Effect.sync(hangUp))
      let opened = false
      while (true) {
        const event = yield* Queue.take(events)
        if (event._tag === "Close") return { code: event.code, opened }
        const frame = event.frame
        yield* SubscriptionRef.set(roster, frame.participants)
        if (!opened) {
          opened = true
          live.open = true
          yield* writeState
          yield* SubscriptionRef.set(status, { _tag: "Open", self: frame.self })
        }
      }
    }))

    const run = Effect.gen(function*() {
      let attempt = 0
      while (true) {
        const outcome = yield* session
        if ((yield* SubscriptionRef.get(roster)).length > 0) yield* SubscriptionRef.set(roster, empty)
        attempt = outcome.opened ? 1 : attempt + 1
        const delay = isFinal(outcome.code) ? undefined : reconnectDelay(attempt)
        if (delay === undefined) return yield* SubscriptionRef.set(status, { _tag: "Closed", code: outcome.code })
        yield* SubscriptionRef.set(status, { _tag: "Offline", attempt, code: outcome.code })
        yield* Effect.sleep(delay)
        yield* SubscriptionRef.set(status, { _tag: "Connecting" })
      }
    })
    yield* Effect.forkScoped(run)
    yield* Effect.forkScoped(pace)

    return {
      set: (state) =>
        Effect.gen(function*() {
          const invalid = (description: string) =>
            Effect.die(PlatformError.badArgument({ module: "PresenceSocket", method: "set", description }))
          if (state !== null && !fits(state, maxStateBytes)) return yield* invalid(`state over ${maxStateBytes} bytes`)
          const frame = encodeClientFrame({ type: "state", state })
          if (!fits(frame, maxFrameBytes)) {
            return yield* invalid(`encoded frame over ${maxFrameBytes} bytes`)
          }
          live.frame = frame
          yield* writeState
        }),
      roster: SubscriptionRef.changes(roster),
      status: SubscriptionRef.changes(status)
    }
  })
