/** The page's adapter against sockets that are not the bridge, or a bridge that misbehaves. */
import * as NodeWS from "@effect/platform-node/NodeWS"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Layer from "effect/Layer"
import * as Scope from "effect/Scope"
import * as Socket from "effect/socket/Socket"
import * as Stream from "effect/Stream"
import { TestClock } from "effect/testing"
import { describe, expect, test } from "vitest"
import { connectWith } from "../../src/bridge/LocalRunner.ts"
import * as Wire from "../../src/bridge/Wire.ts"
import type { RunEvent } from "../../src/contract.ts"
import { LOCAL_LIMITS } from "../../src/limits.ts"
import { collect, connect, freePort, run } from "./harness.ts"

const CODE = "a".repeat(Wire.CODE_LENGTH)
type Say = (frame: unknown) => void

/** A server that answers each frame of the page with whatever the test says. */
const impostor = (answer: (frame: Wire.ToBridge, say: Say, socket: NodeWS.WebSocket) => void) =>
  Effect.gen(function*() {
    const port = yield* freePort
    const heard: Array<Wire.ToBridge> = []
    yield* Effect.acquireRelease(
      Effect.callback<NodeWS.WebSocketServer>((resume) => {
        const server = new NodeWS.WebSocketServer({ host: "127.0.0.1", port, handleProtocols: () => Wire.SUBPROTOCOL })
        server.on("connection", (socket) =>
          socket.on("message", (data) => {
            const frame = JSON.parse(String(data)) as Wire.ToBridge
            heard.push(frame)
            answer(frame, (said) => socket.send(typeof said === "string" ? said : JSON.stringify(said)), socket)
          }))
        server.on("listening", () => resume(Effect.succeed(server)))
      }),
      (server) =>
        Effect.sync(() => {
          for (const client of server.clients) client.terminate()
          server.close()
        })
    )
    return { port, heard }
  })

const paired = { type: "paired", agent: { name: "fixture" } }
const event = (value: unknown) => ({ type: "event", event: value })
const text = (words: string, id = "run-1") => event({ type: "text", id, text: words })
const done = event({ type: "done", id: "run-1", output: "" })
const lost: RunEvent = { type: "failed", id: "run-1", code: "bridge_lost", retryable: false }
const started: RunEvent = { type: "started", id: "run-1", source: "local" }

/** Pairs, then answers a run with `reply`. */
const replies = (reply: (say: Say, socket: NodeWS.WebSocket) => void) =>
  impostor((frame, say, socket) => frame.type === "pair" ? say(paired) : frame.type === "run" ? reply(say, socket) : undefined)

describe("connecting", () => {
  test("nothing is listening", () =>
    run(Effect.gen(function*() {
      expect(yield* Effect.flip(connect(yield* freePort, CODE))).toMatchObject({ code: "bridge_unreachable" })
    })))

  test.each([[0, CODE], [65_536, CODE], [1.5, CODE], [7717, ""], [7717, "UPPERCASE123"], [7717, `${CODE}/../x`]])(
    "port %s and code %j are refused before anything is dialed",
    (port, code) =>
      run(Effect.gen(function*() {
        let dialed = 0
        const error = yield* Effect.flip(connectWith({ port, code }).pipe(
          Effect.provide(Layer.succeed(Socket.WebSocketConstructor, () => {
            dialed++
            throw new Error("dialed")
          }))
        ))
        expect(error).toMatchObject({ code: "bridge_refused" })
        expect(dialed).toBe(0)
      }))
  )

  test("a browser that throws instead of opening the socket", () =>
    run(Effect.gen(function*() {
      const error = yield* Effect.flip(connectWith({ port: 7717, code: CODE }).pipe(
        Effect.provide(Layer.succeed(Socket.WebSocketConstructor, () => {
          throw new DOMException("insecure", "SecurityError")
        }))
      ))
      expect(error).toMatchObject({ code: "bridge_unreachable" })
    })))

  test("a bridge that goes before it answers", () =>
    run(Effect.gen(function*() {
      const { port } = yield* impostor((_frame, _say, socket) => socket.terminate())
      expect(yield* Effect.flip(connect(port, CODE))).toMatchObject({ code: "bridge_lost" })
    })))

  test("something that isn't the bridge", () =>
    run(Effect.gen(function*() {
      const { port } = yield* impostor((_, say) => say("hello"))
      expect(yield* Effect.flip(connect(port, CODE))).toMatchObject({ code: "protocol" })
    })))

  test("a bridge that never answers is given up on, but not while the agent may be starting", () =>
    run(Effect.gen(function*() {
      const asked = yield* Deferred.make<void>()
      const { port } = yield* impostor(() => Deferred.doneUnsafe(asked, Effect.void))
      yield* Effect.gen(function*() {
        const pairing = yield* Effect.forkChild(Effect.exit(Effect.scoped(connect(port, CODE))))
        yield* Deferred.await(asked)
        yield* TestClock.adjust("60 seconds")
        expect(pairing.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("10 seconds")
        expect(JSON.stringify(yield* Fiber.join(pairing))).toContain("bridge_unreachable")
      }).pipe(Effect.provide(TestClock.layer()))
    })))
})

describe("a run ends once, whatever the bridge says", () => {
  test("the bridge vanishes in the middle", () =>
    run(Effect.gen(function*() {
      const { port } = yield* replies((say, socket) => {
        say(event(started))
        say(text("half"))
        setTimeout(() => socket.terminate(), 20)
      })
      const connection = yield* connect(port, CODE)
      expect(yield* collect(connection.runner, "x")).toEqual([started, { type: "text", id: "run-1", text: "half" }, lost])
      yield* connection.lost
      expect(yield* collect(connection.runner, "x", "run-2")).toEqual([
        { ...started, id: "run-2" },
        { ...lost, id: "run-2" }
      ])
    })))

  test("events before `started`, of other runs, and after the end", () =>
    run(Effect.gen(function*() {
      const { port } = yield* replies((say) => {
        say(text("other", "run-0"))
        say(text("mine"))
        say(event(started))
        say(done)
        say(done)
        say(text("late"))
      })
      const { runner } = yield* connect(port, CODE)
      expect(yield* collect(runner, "x")).toEqual([
        started,
        { type: "text", id: "run-1", text: "mine" },
        { type: "done", id: "run-1", output: "" }
      ])
      // What came late belongs to no run.
      expect((yield* collect(runner, "x"))[0]).toEqual(started)
    })))

  test.each<[string, unknown]>([
    ["a frame it doesn't know", { type: "navigate", url: "https://evil.example" }],
    ["a frame with something added", { ...done, html: "<img>" }],
    ["a code it doesn't know", event({ type: "failed", id: "run-1", code: "Error: /home/me", retryable: true })],
    ["no JSON", "{"]
  ])("%s ends the connection as `protocol`", (_, frame) =>
    run(Effect.gen(function*() {
      const { port } = yield* replies((say) => say(frame))
      const connection = yield* connect(port, CODE)
      expect(yield* collect(connection.runner, "x")).toEqual([
        started,
        { type: "failed", id: "run-1", code: "protocol", retryable: false }
      ])
      yield* connection.lost
    })))

  test("more output than a run may have", () =>
    run(Effect.gen(function*() {
      const part = "x".repeat(LOCAL_LIMITS.outputBytes / 2)
      const { port } = yield* replies((say) => {
        for (let n = 0; n < 3; n++) say(text(part))
      })
      const { runner } = yield* connect(port, CODE)
      const events = yield* collect(runner, "x")
      expect(events.map((each) => each.type)).toEqual(["started", "text", "text", "failed"])
      expect(events.at(-1)).toMatchObject({ code: "limit_output" })
    })))
})

describe("stopping", () => {
  test("a run the bridge never ends: the page hangs up", () =>
    run(Effect.gen(function*() {
      const { heard, port } = yield* replies((say) => say(event(started)))
      yield* Effect.gen(function*() {
        const { lost: ended, runner } = yield* connect(port, CODE)
        const heardStart = yield* Deferred.make<void>()
        const fiber = yield* Effect.forkChild(
          runner.run({ id: "run-1", prompt: "x" }).pipe(Stream.runForEach(() => Deferred.succeed(heardStart, undefined)))
        )
        yield* Deferred.await(heardStart)
        const stopping = yield* Effect.forkChild(Fiber.interrupt(fiber))
        while (heard.at(-1)?.type !== "cancel") yield* Effect.promise(() => new Promise((next) => setTimeout(next, 5)))
        yield* TestClock.adjust("15 seconds")
        yield* Fiber.join(stopping)
        yield* ended
      }).pipe(Effect.provide(TestClock.layer()))
    })))

  test("a run started while the last one winds down waits for it", () =>
    run(Effect.gen(function*() {
      const { heard, port } = yield* impostor((frame, say) => {
        if (frame.type === "pair") return say(paired)
        if (frame.type === "run") {
          say(event({ ...started, id: frame.request.id }))
          if (frame.request.id === "run-2") say(event({ type: "done", id: "run-2", output: "second" }))
        } else setTimeout(() => say(event({ type: "cancelled", id: frame.type === "cancel" ? frame.id : "" })), 100)
      })
      const { runner } = yield* connect(port, CODE)
      const first = yield* Effect.forkScoped(collect(runner, "x"))
      while (heard.length < 2) yield* Effect.sleep(5)
      const stopping = yield* Effect.forkScoped(Fiber.interrupt(first))
      yield* Effect.sleep(10)
      expect((yield* collect(runner, "y", "run-2")).at(-1)).toEqual({ type: "done", id: "run-2", output: "second" })
      yield* Fiber.join(stopping)
      expect(heard.map((frame) => frame.type)).toEqual(["pair", "run", "cancel", "run"])
    })))

  test("the scope's end closes the socket and completes `lost`", () =>
    run(Effect.gen(function*() {
      const { port } = yield* replies(() => undefined)
      const page = yield* Scope.make()
      const { lost: ended } = yield* connect(port, CODE).pipe(Scope.provide(page))
      yield* Scope.close(page, Exit.void)
      yield* ended
    })))
})
