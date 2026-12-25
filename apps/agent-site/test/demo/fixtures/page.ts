import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import type { RunEvent } from "../../../src/contract.ts"
import { make } from "../../../src/demo/DemoRunner.ts"
import { examples } from "../../../src/demo/examples.ts"
import { DEMO_LIMITS, type Limits } from "../../../src/limits.ts"

const workers = {
  stuck: () => new Worker(new URL("./stuck.worker.ts", import.meta.url), { type: "module" }),
  crash: () => new Worker(new URL("./crash.worker.ts", import.meta.url), { type: "module" }),
  missing: () => new Worker("/missing.js", { type: "module" }),
  /** The demo's own worker, left running so a test can look inside it. */
  kept: () => Object.assign(
    new Worker(new URL("../../../src/demo/demo.worker.ts", import.meta.url), { type: "module" }),
    { terminate: () => {} }
  )
}

export interface Play {
  readonly example: (typeof examples)[number]["id"]
  /** Runs started together on one runner. Default 1. */
  readonly times?: number
  readonly limits?: Partial<Limits>
  readonly worker?: keyof typeof workers
  /** Interrupts the run at its first event of this type. */
  readonly interruptAt?: RunEvent["type"]
}

/** What each run said, and when on the wall clock. */
export type Played = ReadonlyArray<ReadonlyArray<{ readonly at: number; readonly event: RunEvent }>>

/** The page's one runner, made as it loads. */
const site = make()

const play = ({ example, interruptAt, limits, times = 1, worker }: Play): Promise<Played> => {
  const runner = limits === undefined && worker === undefined ? site : make({
    limits: { ...DEMO_LIMITS, ...limits },
    ...(worker === undefined ? {} : { worker: workers[worker] })
  })
  const { id, prompt } = examples.find((known) => known.id === example)!
  const run = Effect.gen(function*() {
    const events: Array<{ at: number; event: RunEvent }> = []
    const reached = yield* Deferred.make<void>()
    const consume = Stream.runForEach(runner.run({ id: "run", example: id, prompt }), (event) =>
      Effect.sync(() => {
        events.push({ at: Date.now(), event })
        if (event.type === interruptAt) Deferred.doneUnsafe(reached, Effect.void)
      }))
    yield* interruptAt === undefined ? consume : Effect.raceFirst(consume, Deferred.await(reached))
    if (interruptAt !== undefined) {
      const said = events.length
      // Long enough for anything still running to say so.
      yield* Effect.sleep(300)
      if (events.length > said) return yield* Effect.die(new Error("the run went on after it was interrupted"))
    }
    return events
  })
  return Effect.runPromise(Effect.all(Array.from({ length: times }, () => run), { concurrency: "unbounded" }))
}

Object.assign(window, { play })
