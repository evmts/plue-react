import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Queue from "effect/Queue"
import * as Schema from "effect/Schema"
import * as Stream from "effect/Stream"
import { type FailureCode, RunEvent, type Runner } from "../contract.ts"
import { DEMO_LIMITS, fitsBytes, type Limits, makeGate, makeOutputMeter } from "../limits.ts"
import { requested } from "./examples.ts"
import type { Start } from "./protocol.ts"

const decode = Schema.decodeUnknownOption(RunEvent)

/** What of an event counts as output. */
const outputOf = (event: RunEvent): string => {
  switch (event.type) {
    case "text":
      return event.text
    case "call":
      return event.name + event.input
    case "result":
    case "done":
      return event.output
    default:
      return ""
  }
}

/**
 * The demo: the agent loop in a dedicated worker in this tab, on a scripted model.
 *
 * Each run gets a worker of its own, and this side ends it: when the run ends,
 * when it reaches a limit, and when the stream is interrupted. A worker stuck in
 * a loop is stopped the same way, because nothing here waits for its answer.
 *
 * The first run's worker is made here, with the page, so that run asks the
 * network for nothing. Later runs find the same files in the browser's cache.
 */
export const make = (options: { readonly limits?: Limits; readonly worker?: () => Worker } = {}): Runner => {
  const limits = options.limits ?? DEMO_LIMITS
  const create = options.worker ??
    (() => new Worker(new URL("./demo.worker.ts", import.meta.url), { type: "module", name: "smithers-agent-demo" }))
  const open = (): Worker | undefined => {
    try {
      return create()
    } catch {
      return undefined
    }
  }
  const gate = makeGate(limits.concurrent)

  let ready = open()
  // One that fails before its run is dropped, and the run makes another.
  ready?.addEventListener("error", () => {
    ready?.terminate()
    ready = undefined
  })

  return {
    source: "demo",
    run: (request) =>
      Stream.callback<RunEvent>((queue) =>
        Effect.gen(function*() {
          const { id } = request
          let worker: Worker | undefined
          const end = (event: RunEvent) => {
            worker?.terminate()
            Queue.offerUnsafe(queue, event)
            Queue.endUnsafe(queue)
          }
          const fail = (code: FailureCode, retryable = false) => end({ type: "failed", id, code, retryable })

          Queue.offerUnsafe(queue, { type: "started", id, source: "demo" })
          if (!fitsBytes(request.prompt, limits.inputBytes)) return fail("limit_input")
          const example = requested(request)
          if (example === undefined) return fail("unavailable")
          if (!(yield* gate.enter)) return fail("unavailable", true)
          // Added after the slot was taken, so the worker is gone before the slot is free.
          yield* Effect.addFinalizer(() => Effect.sync(() => worker?.terminate()))

          worker = ready ?? open()
          ready = undefined
          if (worker === undefined) return fail("unavailable", true)

          const output = makeOutputMeter(limits.outputBytes)
          let heard = false
          const receive = (message: unknown) => {
            heard = true
            const event = Option.getOrUndefined(decode(message))
            if (event === undefined || event.id !== id || event.type === "started" || event.type === "cancelled") {
              return fail("protocol")
            }
            output.take(outputOf(event))
            if (output.exceeded()) return fail("limit_output")
            if (event.type === "done" || event.type === "failed") return end(event)
            Queue.offerUnsafe(queue, event)
          }
          worker.addEventListener("message", ({ data }) => receive(data))
          worker.addEventListener("messageerror", () => fail("protocol"))
          worker.addEventListener("error", () => fail(heard ? "agent_failed" : "unavailable", true))
          const start: Start = { request: { id, example: example.id, prompt: example.prompt }, steps: limits.steps }
          worker.postMessage(start)
          yield* Effect.sleep(limits.wallMs)
          fail("limit_time", true)
        })
      )
  }
}
