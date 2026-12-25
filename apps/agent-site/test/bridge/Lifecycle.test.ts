import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, test } from "vitest"
import { AGENT, alive, collect, connect, gone, pidOf, raw, run, serve, type Served, texts } from "./harness.ts"

/** A page in a scope of its own, with a run going. */
const running = (bridge: Served, prompt: string) =>
  Effect.gen(function*() {
    const page = yield* Scope.make()
    const { lost, runner } = yield* connect(bridge.port, yield* bridge.code).pipe(Scope.provide(page))
    const said = yield* Effect.forkScoped(collect(runner, prompt))
    const agent = yield* pidOf(bridge.folder, "agent")
    yield* Effect.sleep(150)
    return { agent, runner, lost, run: said, leave: Scope.close(page, Exit.void) }
  })

describe("the agent stops", () => {
  test("when its run is cancelled, before the page is told", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const { agent, run: said, runner } = yield* running(bridge, "slow")
      yield* Fiber.interrupt(said)
      expect(alive(agent)).toBe(false)
      expect(texts(yield* collect(runner, "again", "run-2"))).toBe("You said: again.")
    })))

  test("when it ignores the cancel and SIGTERM", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve({ agent: ["--deaf"] })
      const { agent, run: said } = yield* running(bridge, "stubborn")
      yield* Fiber.interrupt(said)
      expect(alive(agent)).toBe(false)
    })))

  test.each([
    ["with the process it started", "child"],
    ["with a process that left its group", "detached"]
  ])("%s", (_, prompt) =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const { agent, run: said } = yield* running(bridge, prompt)
      const child = yield* pidOf(bridge.folder, "child")
      expect(alive(child)).toBe(true)
      yield* Fiber.interrupt(said)
      expect(alive(agent)).toBe(false)
      expect(yield* gone(child)).toBe(true)
    })))

  test("when the page leaves in the middle of a run, and then the bridge offers a new code", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const { agent, leave } = yield* running(bridge, "child")
      const child = yield* pidOf(bridge.folder, "child")
      yield* leave
      const next = yield* bridge.code
      expect([alive(agent), alive(child)]).toEqual([false, false])
      expect((yield* connect(bridge.port, next)).agent.name).toBe("fixture")
    })))

  test("when the page's socket is cut without a goodbye", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const code = yield* bridge.code
      const agent = yield* Effect.scoped(Effect.gen(function*() {
        const page = yield* raw(bridge.port)
        page.send({ type: "pair", code })
        yield* page.next
        page.send({ type: "run", request: { id: "run-1", prompt: "slow" } })
        yield* page.next
        return yield* pidOf(bridge.folder, "agent")
      }))
      expect(yield* gone(agent)).toBe(true)
    })))

  test("when the page leaves between runs", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const agent = yield* Effect.scoped(Effect.gen(function*() {
        const { runner } = yield* connect(bridge.port, yield* bridge.code)
        yield* collect(runner, "hello")
        return yield* pidOf(bridge.folder, "agent")
      }))
      expect(yield* gone(agent)).toBe(true)
    })))
})

test("the page's own Stop: the run's stream ends at once and says nothing more", () =>
  run(Effect.gen(function*() {
    const bridge = yield* serve()
    const { runner } = yield* connect(bridge.port, yield* bridge.code)
    const heard: Array<string> = []
    const fiber = yield* Effect.forkScoped(
      runner.run({ id: "run-1", prompt: "slow" }).pipe(Stream.runForEach((event) => Effect.sync(() => heard.push(event.type))))
    )
    while (heard.length < 3) yield* Effect.sleep(10)
    yield* Fiber.interrupt(fiber)
    const after = heard.length
    yield* Effect.sleep(200)
    expect(heard).toHaveLength(after)
    expect(heard).not.toContain("done")
  })))

test("a cancel for a run that is over does nothing", () =>
  run(Effect.gen(function*() {
    const bridge = yield* serve()
    const page = yield* raw(bridge.port)
    page.send({ type: "pair", code: yield* bridge.code })
    yield* page.next
    page.send({ type: "cancel", id: "never-ran" })
    page.send({ type: "run", request: { id: "run-1", prompt: "garbage" } })
    expect(yield* page.next).toMatchObject({ event: { type: "started" } })
    expect(yield* page.next).toMatchObject({ event: { type: "text" } })
    expect(yield* page.next).toMatchObject({ event: { type: "done" } })
  })))

describe("an agent that does not start", () => {
  test.each<[string, Parameters<typeof serve>[0], string]>([
    ["no such command", { command: ["no-such-agent-command"] }, "agent_failed"],
    ["exits at once", { agent: ["--exit-start"] }, "agent_failed"],
    ["never answers", { agent: ["--silent-start"], times: { pairMs: 5000, startMs: 500 } }, "agent_failed"],
    ["answers with something else", { agent: ["--broken-start"] }, "protocol"]
  ])("%s: the page gets a code, nothing is left, and the bridge goes on", (_, options, code) =>
    run(Effect.gen(function*() {
      const bridge = yield* serve(options)
      expect(yield* Effect.flip(connect(bridge.port, yield* bridge.code))).toMatchObject({ code })
      yield* bridge.code
      if (existsSync(join(bridge.folder, "agent.pid"))) {
        expect(yield* gone(yield* pidOf(bridge.folder, "agent"))).toBe(true)
      }
    })))

  test("leaving while it starts stops it too", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve({ command: [process.execPath, AGENT, "--silent-start"] })
      const pairing = yield* Effect.forkScoped(Effect.scoped(connect(bridge.port, yield* bridge.code)))
      yield* Effect.sleep(500)
      yield* Fiber.interrupt(pairing)
      // The next code is offered only once the agent has stopped.
      yield* bridge.code
    })))
})
