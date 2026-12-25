import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Stream from "effect/Stream"
import * as TestClock from "effect/testing/TestClock"
import { describe, expect, it } from "vitest"
import type { RunEvent, RunRequest } from "../../src/contract.ts"
import { make } from "../../src/demo/DemoRunner.ts"
import { examples } from "../../src/demo/examples.ts"
import { DEMO_LIMITS, type Limits } from "../../src/limits.ts"

const { id: example, prompt } = examples[0]
const request: RunRequest = { id: "run", example, prompt }
const started: RunEvent = { type: "started", id: "run", source: "demo" }
const failed = (code: string, retryable: boolean) => ({ type: "failed", id: "run", code, retryable })

/** A worker the test speaks for. */
class FakeWorker extends EventTarget {
  readonly sent: Array<unknown> = []
  terminated = false
  onmessage = null
  onmessageerror = null
  onerror = null
  postMessage(message: unknown) {
    this.sent.push(message)
  }
  terminate() {
    this.terminated = true
  }
  say(...messages: ReadonlyArray<unknown>) {
    for (const data of messages) this.dispatchEvent(new MessageEvent("message", { data }))
  }
}

const setup = (limits: Partial<Limits> = {}) => {
  const workers: Array<FakeWorker> = []
  const runner = make({
    limits: { ...DEMO_LIMITS, ...limits },
    worker: () => {
      const worker = new FakeWorker()
      workers.push(worker)
      return worker
    }
  })
  const start = (input = request, read: Effect.Effect<void> = Effect.void) =>
    Effect.gen(function*() {
      const events: Array<RunEvent> = []
      const fiber = yield* runner.run(input).pipe(
        Stream.runForEach((event) => Effect.andThen(Effect.sync(() => events.push(event)), read)),
        Effect.forkChild({ startImmediately: true })
      )
      yield* Effect.yieldNow
      return { events, fiber, worker: workers.at(-1) }
    })
  return { start, workers }
}

const play = <A>(effect: Effect.Effect<A>) => Effect.runPromise(Effect.provide(effect, TestClock.layer()))

describe("the page's side of a demo run", () => {
  it("passes on what the worker says until it ends, then ends the worker", () =>
    play(Effect.gen(function*() {
      const { events, fiber, worker } = yield* setup().start()
      expect(worker!.sent).toEqual([{ request, steps: DEMO_LIMITS.steps }])
      const said = [{ type: "text", id: "run", text: "Hello." }, { type: "done", id: "run", output: "{}" }]
      worker!.say(...said, { type: "text", id: "run", text: "late" }, { type: "done", id: "run", output: "again" })
      yield* Fiber.join(fiber)
      expect(events).toEqual([started, ...said])
      expect(worker!.terminated).toBe(true)
    })))

  it.each([
    ["an unknown example", { ...request, example: "unknown" }, "unavailable"],
    ["free text", { ...request, prompt: "What is the capital of France?" }, "unavailable"],
    ["no example", { id: "run", prompt }, "unavailable"],
    ["a prompt over the limit", { ...request, prompt: "é".repeat(DEMO_LIMITS.inputBytes / 2 + 1) }, "limit_input"]
  ])("refuses %s without asking a worker", (_, input, code) =>
    play(Effect.gen(function*() {
      const { start, workers } = setup()
      const { events, fiber } = yield* start(input)
      yield* Fiber.join(fiber)
      expect(events).toEqual([started, failed(code, false)])
      expect(workers.map(({ sent }) => sent)).toEqual([[]])
    })))

  it.each<[string, unknown]>([
    ["no event at all", "hello"],
    ["an event of unknown type", { type: "eval", id: "run" }],
    ["an event missing a field", { type: "text", id: "run" }],
    ["another run's event", { type: "text", id: "other", text: "" }],
    ["a second start", started],
    ["a cancellation nobody asked for", { type: "cancelled", id: "run" }]
  ])("ends the run on %s", (_, message) =>
    play(Effect.gen(function*() {
      const { events, fiber, worker } = yield* setup().start()
      worker!.say(message)
      yield* Fiber.join(fiber)
      expect(events).toEqual([started, failed("protocol", false)])
      expect(worker!.terminated).toBe(true)
    })))

  it("makes the first run's worker ahead, and another when that one fails to load", () =>
    play(Effect.gen(function*() {
      const { start, workers } = setup()
      expect(workers).toHaveLength(1)
      workers[0]!.dispatchEvent(new Event("error"))
      expect(workers[0]!.terminated).toBe(true)
      const { events, fiber, worker } = yield* start()
      expect(worker).toBe(workers[1])
      worker!.say({ type: "done", id: "run", output: "{}" })
      yield* Fiber.join(fiber)
      expect(events.at(-1)).toMatchObject({ type: "done" })
    })))

  it("ends the run when the worker crashes, sends what can't be read, or can't be made", () =>
    play(Effect.gen(function*() {
      const { start } = setup()
      const unloaded = yield* start()
      unloaded.worker!.dispatchEvent(new Event("error"))
      yield* Fiber.join(unloaded.fiber)
      expect(unloaded.events).toEqual([started, failed("unavailable", true)])
      expect(unloaded.worker!.terminated).toBe(true)

      const crashed = yield* start()
      const text = { type: "text", id: "run", text: "Hello." }
      crashed.worker!.say(text)
      crashed.worker!.dispatchEvent(new Event("error"))
      yield* Fiber.join(crashed.fiber)
      expect(crashed.events).toEqual([started, text, failed("agent_failed", true)])
      expect(crashed.worker!.terminated).toBe(true)

      const garbled = yield* start()
      garbled.worker!.dispatchEvent(new Event("messageerror"))
      yield* Fiber.join(garbled.fiber)
      expect(garbled.events).toEqual([started, failed("protocol", false)])

      const none = make({
        worker: () => {
          throw new Error("no workers here")
        }
      })
      expect(yield* Stream.runCollect(none.run(request))).toEqual([started, failed("unavailable", true)])
    })))

  it("allows output up to the limit and nothing over it", () =>
    play(Effect.gen(function*() {
      const { start } = setup({ outputBytes: 10 })
      const text = { type: "text", id: "run", text: "éé" }
      const call = { type: "call", id: "run", call: "call-1", name: "ls", input: "{}" }
      const within = yield* start()
      within.worker!.say(text, call, { type: "done", id: "run", output: "42" })
      yield* Fiber.join(within.fiber)
      expect(within.events.at(-1)).toMatchObject({ type: "done" })

      const over = yield* start()
      over.worker!.say(text, call, { type: "done", id: "run", output: "421" })
      yield* Fiber.join(over.fiber)
      expect(over.events).toEqual([started, text, call, failed("limit_output", false)])
      expect(over.worker!.terminated).toBe(true)
    })))

  it("ends a silent worker at the wall limit", () =>
    play(Effect.gen(function*() {
      const { events, fiber, worker } = yield* setup().start()
      yield* TestClock.adjust(DEMO_LIMITS.wallMs - 1)
      expect(worker!.terminated).toBe(false)
      yield* TestClock.adjust(1)
      yield* Fiber.join(fiber)
      expect(events).toEqual([started, failed("limit_time", true)])
      expect(worker!.terminated).toBe(true)
    })))

  it("ends the worker at the wall limit even when nobody reads the events", () =>
    play(Effect.gen(function*() {
      const { fiber, worker } = yield* setup().start(request, Effect.never)
      yield* TestClock.adjust(DEMO_LIMITS.wallMs)
      expect(worker!.terminated).toBe(true)
      yield* Fiber.interrupt(fiber)
    })))

  it("ends the worker and says nothing more when interrupted", () =>
    play(Effect.gen(function*() {
      const { events, fiber, worker } = yield* setup().start()
      yield* Fiber.interrupt(fiber)
      expect(worker!.terminated).toBe(true)
      worker!.say({ type: "done", id: "run", output: "late" })
      yield* TestClock.adjust(DEMO_LIMITS.wallMs)
      expect(events).toEqual([started])
    })))

  it("runs one at a time and refuses the next until the slot is free", () =>
    play(Effect.gen(function*() {
      const { start, workers } = setup()
      const first = yield* start()
      const second = yield* start()
      yield* Fiber.join(second.fiber)
      expect(second.events).toEqual([started, failed("unavailable", true)])
      expect(workers).toHaveLength(1)

      yield* Fiber.interrupt(first.fiber)
      const third = yield* start()
      expect(workers).toHaveLength(2)
      third.worker!.say({ type: "done", id: "run", output: "{}" })
      yield* Fiber.join(third.fiber)
      expect(third.events.at(-1)).toMatchObject({ type: "done" })
    })))
})
