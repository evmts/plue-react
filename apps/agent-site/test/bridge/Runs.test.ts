import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import * as Stream from "effect/Stream"
import { describe, expect, test } from "vitest"
import type { FailureCode, RunEvent } from "../../src/contract.ts"
import { LOCAL_LIMITS } from "../../src/limits.ts"
import { alive, collect, connect, gone, pidOf, raw, run, type Serve, serve, texts } from "./harness.ts"

/** One prompt on a fresh bridge: its events, and the bridge. */
const once = (prompt: string, options: Serve = {}) =>
  Effect.gen(function*() {
    const bridge = yield* serve(options)
    const { runner } = yield* connect(bridge.port, yield* bridge.code)
    return { bridge, runner, events: yield* collect(runner, prompt) }
  })

const failure = (code: FailureCode, retryable: boolean): RunEvent => ({ type: "failed", id: "run-1", code, retryable })
const isEnd = (event: RunEvent) => ["done", "failed", "cancelled"].includes(event.type)

describe("a run", () => {
  test("streams text and a tool call, then ends once", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const { agent, runner } = yield* connect(bridge.port, yield* bridge.code)
      expect(agent).toEqual({ name: "fixture" })
      const events = yield* collect(runner, "hello there")
      expect(events[0]).toEqual({ type: "started", id: "run-1", source: "local" })
      expect(texts(events)).toBe("You said: hello there.")
      expect(events.filter((event) => event.type === "call" || event.type === "result")).toEqual([
        { type: "call", id: "run-1", call: "call-1", name: "Read a file", input: "{\"path\":\"[redacted]/README.md\"}" },
        { type: "result", id: "run-1", call: "call-1", ok: true, output: "2 lines" }
      ])
      expect(events.filter(isEnd)).toEqual([{ type: "done", id: "run-1", output: "hello there." }])
      expect(events.at(-1)?.type).toBe("done")
      expect(bridge.logs.join("\n")).not.toContain("hello there")
    })))

  test("arrives while the agent is still working", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const { runner } = yield* connect(bridge.port, yield* bridge.code)
      const started = Date.now()
      const some = yield* runner.run({ id: "run-1", prompt: "slow" }).pipe(Stream.take(4), Stream.runCollect)
      expect(some.map((event) => event.type)).toEqual(["started", "text", "text", "text"])
      expect(Date.now() - started).toBeLessThan(5000)
    })))

  test("keeps the agent for the next message, and starts another after a run that failed", () =>
    run(Effect.gen(function*() {
      const { bridge, runner } = yield* once("one")
      const first = yield* pidOf(bridge.folder, "agent")
      expect(texts(yield* collect(runner, "two", "run-2"))).toBe("You said: two.")
      expect(yield* pidOf(bridge.folder, "agent")).toBe(first)
      expect((yield* collect(runner, "crash", "run-3")).at(-1)).toEqual({ ...failure("agent_failed", true), id: "run-3" })
      expect(texts(yield* collect(runner, "four", "run-4"))).toBe("You said: four.")
      expect(yield* pidOf(bridge.folder, "agent")).not.toBe(first)
      expect(alive(first)).toBe(false)
    })))

  test("shows a call once, with the input the agent said later", () =>
    run(Effect.gen(function*() {
      const { events } = yield* once("late")
      expect(events.slice(1, -1)).toEqual([
        { type: "call", id: "run-1", call: "call-1", name: "Run tests", input: "{\"command\":\"pnpm test\"}" },
        { type: "result", id: "run-1", call: "call-1", ok: true, output: "{\"exit\":0}" }
      ])
    })))

  test("says that a call failed, and not what the agent wrote about it", () =>
    run(Effect.gen(function*() {
      const { events } = yield* once("fails")
      const result = events.find((event) => event.type === "result")
      expect(result).toEqual({ type: "result", id: "run-1", call: "call-1", ok: false, output: "" })
      expect(JSON.stringify(events)).not.toContain("ENOENT")
      expect(events.at(-1)).toEqual({ type: "done", id: "run-1", output: "It failed." })
    })))

  test("goes on past lines that are not the protocol", () =>
    run(Effect.gen(function*() {
      const { events } = yield* once("garbage")
      expect(events).toEqual([
        { type: "started", id: "run-1", source: "local" },
        { type: "text", id: "run-1", text: "still here" },
        { type: "done", id: "run-1", output: "still here" }
      ])
    })))

  test.each<[string, FailureCode, boolean]>([
    ["crash", "agent_failed", true],
    ["error", "agent_failed", true],
    ["refuse", "agent_failed", false],
    ["nonsense", "protocol", false]
  ])("%s ends as %s, with none of the agent's own words", (prompt, code, retryable) =>
    run(Effect.gen(function*() {
      const { bridge, events } = yield* once(prompt)
      expect(events.filter(isEnd)).toEqual([failure(code, retryable)])
      expect(JSON.stringify(events)).not.toMatch(/fatal|Not signed in|login/)
      expect(bridge.logs.join("\n")).not.toMatch(/fatal|Not signed in|login/)
    })))
})

describe("a run's ceilings", () => {
  test("more output than allowed stops the agent and sends no more than the ceiling", () =>
    run(Effect.gen(function*() {
      // Without end, so only a run that is stopped at the ceiling ends at all.
      const { bridge, events } = yield* once("flood")
      expect(events.filter(isEnd)).toEqual([failure("limit_output", false)])
      expect(texts(events).length).toBe(LOCAL_LIMITS.outputBytes)
      expect(yield* gone(yield* pidOf(bridge.folder, "agent"))).toBe(true)
    })))

  test("a line that never ends", () =>
    run(Effect.gen(function*() {
      const { bridge, events } = yield* once("line")
      expect(events.filter(isEnd)).toEqual([failure("limit_output", false)])
      expect(yield* gone(yield* pidOf(bridge.folder, "agent"))).toBe(true)
    })))

  test("steps: the last allowed one passes, one more ends the run", () =>
    run(Effect.gen(function*() {
      const limits = { ...LOCAL_LIMITS, steps: 3 }
      const { runner, events } = yield* once("steps 3", { limits })
      expect(events.at(-1)?.type).toBe("done")
      const over = yield* collect(runner, "steps 4")
      expect(over.filter((event) => event.type === "call")).toHaveLength(3)
      expect(over.filter(isEnd)).toEqual([failure("limit_steps", false)])
    })))

  test("time", () =>
    run(Effect.gen(function*() {
      const { events } = yield* once("slow", { limits: { ...LOCAL_LIMITS, wallMs: 300 } })
      expect(events.filter(isEnd)).toEqual([failure("limit_time", false)])
    })))

  test("a message at the ceiling is sent whole, whatever its characters; one byte more never leaves the page", () =>
    run(Effect.gen(function*() {
      // A control character is six bytes as JSON, so this is the largest frame a prompt can make.
      const { events, runner } = yield* once("\u0001".repeat(LOCAL_LIMITS.inputBytes))
      expect(texts(events).length).toBe("You said: .".length + LOCAL_LIMITS.inputBytes)
      expect(yield* collect(runner, "x".repeat(LOCAL_LIMITS.inputBytes + 1))).toEqual([
        { type: "started", id: "run-1", source: "local" },
        failure("limit_input", false)
      ])
    })))

  test("the bridge checks the message itself, for a page that doesn't", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const page = yield* raw(bridge.port)
      page.send({ type: "pair", code: yield* bridge.code })
      yield* page.next
      page.send({ type: "run", request: { id: "run-1", prompt: "x".repeat(LOCAL_LIMITS.inputBytes + 1) } })
      expect(yield* page.next).toEqual({ type: "event", event: { type: "started", id: "run-1", source: "local" } })
      expect(yield* page.next).toEqual({ type: "event", event: failure("limit_input", false) })
    })))

  test("a second run is refused while one is on, and the first goes on", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const page = yield* raw(bridge.port)
      page.send({ type: "pair", code: yield* bridge.code })
      yield* page.next
      page.send({ type: "run", request: { id: "run-1", prompt: "slow" } })
      page.send({ type: "run", request: { id: "run-2", prompt: "hello" } })
      const events: Array<RunEvent> = []
      while (events.filter((event) => event.type === "text").length < 3) {
        const frame = yield* page.next
        if ("type" in frame && frame.type === "event") events.push(frame.event)
      }
      expect(events.filter((event) => event.id === "run-2")).toEqual([
        { type: "started", id: "run-2", source: "local" },
        { type: "failed", id: "run-2", code: "bridge_refused", retryable: true }
      ])
      expect(events.filter((event) => event.id === "run-1" && isEnd(event))).toEqual([])
    })))

  test("the page refuses a second run by itself", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const { runner } = yield* connect(bridge.port, yield* bridge.code)
      const first = yield* Effect.forkScoped(collect(runner, "slow"))
      yield* pidOf(bridge.folder, "agent")
      yield* Effect.sleep(100)
      expect((yield* collect(runner, "hello", "run-2")).at(-1)).toEqual({
        type: "failed",
        id: "run-2",
        code: "bridge_refused",
        retryable: true
      })
      yield* Fiber.interrupt(first)
    })))
})

describe("what the agent may ask for", () => {
  test("a permission request is rejected", () =>
    run(Effect.gen(function*() {
      expect(texts((yield* once("permission")).events)).toBe("chose reject_once")
    })))

  test("with --allow-permissions it is granted once, never for the session", () =>
    run(Effect.gen(function*() {
      expect(texts((yield* once("permission", { permission: undefined })).events)).toBe("chose allow_once")
    })))

  test("there is no file system and no terminal to ask for", () =>
    run(Effect.gen(function*() {
      expect(texts((yield* once("files")).events)).toBe("file -32601 terminal -32601")
    })))
})
