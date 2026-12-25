import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as FiberSet from "effect/FiberSet"
import type * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type { FailureCode, Runner, RunEvent } from "../contract.ts"
import { parseTyped, type Target } from "./link.ts"
import { begin, idle, reduce, type RunState } from "./run.ts"

export interface Example {
  readonly id: string
  readonly title: string
  readonly prompt: string
}

/** Pairs with the bridge on the visitor's machine. The connection lasts as long as its scope. */
export type Connect = (target: Target) => Effect.Effect<
  { readonly runner: Runner; readonly agent: { readonly name: string }; readonly lost: Effect.Effect<void> },
  { readonly code: FailureCode },
  Scope.Scope
>

/** The open "Connect your agent" dialog. */
export interface Pairing {
  /** What the box holds. */
  readonly typed: string
  /** True when a `#connect=` link filled the box in. */
  readonly linked: boolean
  readonly connecting: boolean
  readonly failure: FailureCode | null
}

export interface PageState {
  /** The connected local agent, or null while the page runs the demo. */
  readonly agent: { readonly name: string } | null
  readonly example: Example
  readonly message: string
  readonly pairing: Pairing | null
  readonly run: RunState
  /** True from the moment a connection closes by itself until the visitor's next step. */
  readonly lost: boolean
}

/** The page without its view: one state to draw, and what a visitor can do. */
export interface Page {
  readonly examples: ReadonlyArray<Example>
  readonly state: () => PageState
  readonly subscribe: (listener: () => void) => () => void
  readonly select: (id: string) => void
  readonly write: (message: string) => void
  readonly run: () => void
  readonly stop: () => void
  /** Opens the dialog, filled in when a link brought the visitor here. Never connects. */
  readonly open: (linked?: string) => void
  readonly type: (typed: string) => void
  readonly close: () => void
  readonly connect: () => void
  readonly disconnect: () => void
}

export interface Options {
  readonly demo: Runner
  readonly connect: Connect
  readonly examples: readonly [Example, ...ReadonlyArray<Example>]
  readonly id?: () => string
}

/** How long a run may take to say how it ended once its connection is gone. */
const LAST_WORDS = "1 second"

/** How long streamed text may wait to be drawn: many small pieces then cost one render. */
const FRAME_MS = 50

/** Runs one effect at a time. The next one starts once the last has been interrupted and has cleaned up. */
const makeSlot = Effect.gen(function*() {
  const fork = yield* FiberSet.makeRuntime<never>()
  let last: Fiber.Fiber<void> | undefined
  return {
    start: (next: Effect.Effect<void>) => {
      const previous = last
      last = fork(previous === undefined ? next : Effect.andThen(Effect.uninterruptible(Fiber.interrupt(previous)), next))
    },
    stop: () => {
      if (last !== undefined) last = fork(Effect.uninterruptible(Fiber.interrupt(last)))
    },
    /** Waits for the effect at hand to end by itself. */
    ended: Effect.suspend(() => last === undefined ? Effect.void : Effect.asVoid(Fiber.await(last)))
  }
})

/** The page's state machine. Closing its scope stops the run and closes the connection. */
export const make = Effect.fnUntraced(function*({ connect, demo, examples, id = () => crypto.randomUUID() }: Options) {
  const listeners = new Set<() => void>()
  const connection = yield* makeSlot
  const inTab = { runner: demo, running: yield* makeSlot }
  /** Whose runs these are. A connection's runs live in its scope and end with it. */
  let host = inTab
  let state: PageState = { agent: null, example: examples[0], message: "", pairing: null, run: idle, lost: false }

  let frame: ReturnType<typeof setTimeout> | undefined
  const draw = () => {
    clearTimeout(frame)
    frame = undefined
    for (const listener of listeners) listener()
  }
  yield* Effect.addFinalizer(() => Effect.sync(() => clearTimeout(frame)))

  const set = (change: Partial<PageState>) => {
    state = { ...state, ...change }
    draw()
  }
  const setPairing = (change: Partial<Pairing>) => {
    if (state.pairing !== null) set({ pairing: { ...state.pairing, ...change } })
  }
  const add = (event: RunEvent) => {
    const run = reduce(state.run, event)
    if (run === state.run) return
    if (event.type !== "text") return set({ run })
    state = { ...state, run }
    frame ??= setTimeout(draw, FRAME_MS)
  }

  const isRunning = () => state.run.status === "running"
  const stop = () => {
    if (state.run.id === null || !isRunning()) return
    add({ type: "cancelled", id: state.run.id })
    host.running.stop()
  }

  const session = (target: Target) =>
    Effect.gen(function*() {
      // Scopes unwind backwards: a connection that closes takes its run with it, and nothing waits for the agent.
      const running = yield* makeSlot
      const local = yield* connect(target)
      stop()
      host = { runner: local.runner, running }
      set({ agent: local.agent, pairing: null, run: idle, lost: false })
      yield* local.lost
      yield* Effect.timeoutOption(running.ended, LAST_WORDS)
      if (state.run.id !== null) add({ type: "failed", id: state.run.id, code: "bridge_lost", retryable: false })
      host = inTab
      set({ agent: null, lost: true })
    }).pipe(
      Effect.scoped,
      Effect.catch(({ code }) => Effect.sync(() => setPairing({ connecting: false, failure: code }))),
      Effect.catchDefect(() => Effect.sync(() => setPairing({ connecting: false, failure: "bridge_unreachable" })))
    )

  const page: Page = {
    examples,
    state: () => state,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    select: (chosen) => {
      const example = examples.find((one) => one.id === chosen)
      if (example !== undefined && !isRunning()) set({ example, run: idle, lost: false })
    },
    write: (message) => set({ message }),
    run: () => {
      const { agent, example, message } = state
      if (isRunning() || (agent !== null && message.trim() === "")) return
      const request = agent === null
        ? { id: id(), prompt: example.prompt, example: example.id }
        : { id: id(), prompt: message }
      const { runner, running } = host
      const fail = (code: FailureCode) => Effect.sync(() => add({ type: "failed", id: request.id, code, retryable: true }))
      set({ run: begin(request, runner.source), lost: false })
      running.start(Stream.suspend(() => runner.run(request)).pipe(
        // The run's last event ends the stream too, which lets the runner go.
        Stream.runForEachWhile((event) =>
          Effect.sync(() => {
            add(event)
            return isRunning() && state.run.id === request.id
          })
        ),
        Effect.catchDefect(() => fail(runner.source === "demo" ? "unavailable" : "agent_failed")),
        // A runner that stops without saying how still ends the run.
        Effect.ensuring(fail("protocol"))
      ))
    },
    stop,
    open: (linked) => {
      if (state.agent !== null || state.pairing?.connecting === true) return
      set({ lost: false, pairing: { typed: linked ?? "", linked: linked !== undefined, connecting: false, failure: null } })
    },
    type: (typed) => setPairing({ typed, failure: null }),
    close: () => {
      if (state.pairing?.connecting === true) connection.stop()
      set({ pairing: null })
    },
    connect: () => {
      const { pairing } = state
      if (pairing === null || pairing.connecting || pairing.typed.trim() === "") return
      const target = parseTyped(pairing.typed)
      if (target === null) return setPairing({ failure: "bridge_refused" })
      setPairing({ connecting: true, failure: null })
      connection.start(session(target))
    },
    disconnect: () => {
      if (state.agent === null) return
      connection.stop()
      host = inTab
      set({ agent: null, run: idle, lost: false })
    }
  }
  return page
})
