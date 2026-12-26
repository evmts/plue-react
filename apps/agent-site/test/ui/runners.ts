import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Queue from "effect/Queue"
import * as Stream from "effect/Stream"
import type { FailureCode, RunEvent, Runner, RunRequest, RunSource } from "../../src/contract.ts"
import type { Target } from "../../src/ui/link.ts"
import type { Connect } from "../../src/ui/page.ts"

type WithoutId<Event> = Event extends { readonly id: string } ? Omit<Event, "id"> & { readonly id?: string } : never

/** What a test says as the runner. The run's id is filled in unless the test names another. */
export type Said = WithoutId<Exclude<RunEvent, { readonly type: "started" }>>

/**
 * A runner that keeps the contract and says what the test tells it to: `started` at once, then each event as it is
 * said, and the stream's end after the last one. `released` holds each run whose stream was let go, in order.
 */
export const manualRunner = (source: RunSource, release: Effect.Effect<void> = Effect.void) => {
  const requests: Array<RunRequest> = []
  const released: Array<string> = []
  let current: Queue.Queue<RunEvent, Cause.Done> | undefined
  const runner: Runner = {
    source,
    run: (request) =>
      Stream.callback<RunEvent>((queue) =>
        Effect.gen(function*() {
          requests.push(request)
          current = queue
          yield* Effect.addFinalizer(() => Effect.andThen(release, Effect.sync(() => released.push(request.id))))
          Queue.offerUnsafe(queue, { type: "started", id: request.id, source })
          yield* Effect.never
        })
      )
  }
  return {
    runner,
    requests,
    released,
    say: (...events: ReadonlyArray<Said>) => {
      for (const event of events) Queue.offerUnsafe(current!, { id: requests.at(-1)!.id, ...event } as RunEvent)
    },
    /** Ends the stream without an event that ends the run, which the contract forbids. */
    hangUp: () => Queue.endUnsafe(current!),
    /** Breaks the runner itself. */
    crash: () => Queue.failCauseUnsafe(current!, Cause.die(new Error("runner crashed")))
  }
}

/** A bridge the test answers for. `open` counts the connections whose scope hasn't closed. */
export const manualBridge = (options: { readonly release?: Effect.Effect<void> } = {}) => {
  const local = manualRunner("local", options.release)
  const targets: Array<Target> = []
  const log: Array<string> = []
  let answer: (result: Effect.Effect<{ readonly name: string }, { readonly code: FailureCode }>) => void = () => {}
  let lose: () => void = () => {}
  let open = 0
  const connect: Connect = (target) =>
    Effect.gen(function*() {
      targets.push(target)
      const agent = yield* Effect.callback<{ readonly name: string }, { readonly code: FailureCode }>((resume) => {
        answer = resume
        return Effect.sync(() => log.push("abandoned"))
      })
      open++
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          open--
          log.push("closed")
        })
      )
      const lost = Effect.callback<void>((resume) => {
        lose = () => resume(Effect.void)
      })
      return { runner: local.runner, agent, lost }
    })
  return {
    connect,
    local,
    targets,
    log,
    open: () => open,
    accept: (name = "Fixture agent") => answer(Effect.succeed({ name })),
    refuse: (code: FailureCode) => answer(Effect.fail({ code })),
    lose: () => lose()
  }
}
