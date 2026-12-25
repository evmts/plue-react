import * as Effect from "effect/Effect"
import { TestClock } from "effect/testing"
import { existsSync } from "node:fs"
import { createServer } from "node:net"
import { networkInterfaces } from "node:os"
import { join } from "node:path"
import { describe, expect, test } from "vitest"
import * as Bridge from "../../bridge/Bridge.ts"
import * as Pairing from "../../bridge/Pairing.ts"
import * as Wire from "../../src/bridge/Wire.ts"
import { LOCAL_LIMITS } from "../../src/limits.ts"
import { collect, connect, gone, ORIGIN, pidOf, raw, run, serve, texts } from "./harness.ts"

const refused = { type: "refused", code: "bridge_refused" }
const violation = { type: "refused", code: "protocol" }
const WRONG = "a".repeat(Wire.CODE_LENGTH)

describe("which sockets open", () => {
  test.each<[string, Parameters<typeof raw>[1], number]>([
    ["another site", { origin: "https://evil.example" }, 403],
    ["the same host over http", { origin: "http://agent.smithers.sh" }, 403],
    ["the same host on another port", { origin: `${ORIGIN}:8443` }, 403],
    ["a name that starts the same", { origin: `${ORIGIN}.evil.example` }, 403],
    ["a sandboxed page", { origin: "null" }, 403],
    ["no origin", { origin: "" }, 403],
    ["another host name for this address", { host: "rebound.example:7717" }, 403],
    ["localhost by name", { host: "localhost:7717" }, 403],
    ["another path", { path: "/v2" }, 403],
    ["a query", { path: "/v1?dir=/etc" }, 403],
    ["another subprotocol", { protocol: "chat" }, 403]
  ])("not %s", (_, options, status) =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const page = yield* raw(bridge.port, options)
      expect(page.opened).toBe(status)
      expect(existsSync(join(bridge.folder, "agent.pid"))).toBe(false)
      // None of it used the code up.
      const { runner } = yield* connect(bridge.port, yield* bridge.code)
      expect(texts(yield* collect(runner, "still open"))).toBe("You said: still open.")
    })))

  test("a page the visitor named, and still the site itself", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve({ origins: [ORIGIN, "http://127.0.0.1:4000"] })
      expect((yield* raw(bridge.port, { origin: "http://127.0.0.1:4000" })).opened).toBe(101)
      expect((yield* raw(bridge.port)).opened).toBe(101)
      expect((yield* raw(bridge.port, { origin: "http://127.0.0.1:4001" })).opened).toBe(403)
    })))

  test("a plain request gets nothing a page could read", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const address = `http://127.0.0.1:${bridge.port}/v1`
      const response = yield* Effect.promise(() => fetch(address, { headers: { origin: ORIGIN } }))
      expect(response.status).toBe(426)
      expect(response.headers.get("access-control-allow-origin")).toBeNull()
    })))

  test("only this machine's loopback address", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const others = Object.values(networkInterfaces()).flat()
        .flatMap((each) => each?.family === "IPv4" && !each.internal ? [each.address] : [])
      for (const address of others) {
        const answered = yield* Effect.promise(() => fetch(`http://${address}:${bridge.port}/`).then(() => true, () => false))
        expect(answered).toBe(false)
      }
    })))

  test("four at a time before one pairs", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      for (let n = 0; n < 4; n++) expect((yield* raw(bridge.port)).opened).toBe(101)
      expect((yield* raw(bridge.port)).opened).toBe(503)
    })))
})

describe("the pairing code", () => {
  test("starts nothing until it is right, and a wrong one leaves it working", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const code = yield* bridge.code
      const page = yield* raw(bridge.port)
      page.send({ type: "pair", code: WRONG })
      expect(yield* page.next).toEqual(refused)
      expect(yield* page.next).toEqual({ closed: 1008 })
      expect(yield* Effect.flip(connect(bridge.port, WRONG))).toMatchObject({ code: "bridge_refused" })
      expect(existsSync(join(bridge.folder, "agent.pid"))).toBe(false)
      expect((yield* connect(bridge.port, code)).agent.name).toBe("fixture")
    })))

  test("works once: a second page is refused while the first is on, and the used code after it left", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const code = yield* bridge.code
      yield* Effect.scoped(Effect.gen(function*() {
        const { runner } = yield* connect(bridge.port, code)
        // More tries than a wrong code gets: a busy bridge counts none of them.
        for (let n = 0; n < 6; n++) {
          expect(yield* Effect.flip(connect(bridge.port, code))).toMatchObject({ code: "bridge_refused" })
        }
        expect(texts(yield* collect(runner, "mine"))).toBe("You said: mine.")
      }))
      const next = yield* bridge.code
      expect(next).not.toBe(code)
      expect(yield* Effect.flip(connect(bridge.port, code))).toMatchObject({ code: "bridge_refused" })
      expect((yield* connect(bridge.port, next)).agent.name).toBe("fixture")
    })))

  test("two pages with the right code at once: one pairs", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const code = yield* bridge.code
      const pages = [yield* raw(bridge.port), yield* raw(bridge.port)]
      for (const page of pages) page.send({ type: "pair", code })
      const answers = yield* Effect.all(pages.map((page) => page.next), { concurrency: "unbounded" })
      expect(answers.map((answer) => "type" in answer ? answer.type : answer).sort()).toEqual(["paired", "refused"])
    })))

  test("expires, and the next one printed works", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve({ pairing: { lifetimeMs: 300, attempts: 5 } })
      const old = yield* bridge.code
      const next = yield* bridge.code
      expect(yield* Effect.flip(connect(bridge.port, old))).toMatchObject({ code: "bridge_refused" })
      expect((yield* connect(bridge.port, next)).agent.name).toBe("fixture")
    })))

  test("five wrong ones stop the bridge", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      for (let n = 0; n < 5; n++) yield* Effect.flip(connect(bridge.port, WRONG))
      expect(yield* bridge.stopped).toMatchObject({ reason: "too_many_codes" })
      expect(yield* Effect.flip(connect(bridge.port, yield* bridge.code))).toMatchObject({ code: "bridge_unreachable" })
    })))

  test("a page that never says one is hung up on", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve({ times: { pairMs: 100, startMs: 10_000 } })
      const page = yield* raw(bridge.port)
      expect(yield* page.next).toEqual(refused)
      expect(yield* page.next).toEqual({ closed: 1008 })
    })))

  test("by itself: one use, one live code, an exact lifetime, and a count only pairing resets", () =>
    run(Effect.gen(function*() {
      const pairing = Pairing.make({ lifetimeMs: 1000, attempts: 3 })
      const first = yield* pairing.issue
      expect(Wire.isCode(first)).toBe(true)
      expect(yield* pairing.claim(first)).toBe("paired")
      expect(yield* pairing.claim(first)).toBe("refused")
      const second = yield* pairing.issue
      const third = yield* pairing.issue
      expect(new Set([first, second, third]).size).toBe(3)
      expect(yield* pairing.claim(second)).toBe("refused")
      yield* TestClock.adjust(999)
      expect(yield* pairing.claim(third)).toBe("paired")
      const late = yield* pairing.issue
      yield* TestClock.adjust(1000)
      expect(yield* pairing.claim(late)).toBe("refused")
      // A new code doesn't give a guesser new tries.
      yield* pairing.issue
      expect(yield* pairing.claim(WRONG)).toBe("refused")
      yield* pairing.issue
      expect(yield* pairing.claim(WRONG)).toBe("exhausted")
    }).pipe(Effect.provide(TestClock.layer()))))

  test("is drawn evenly from its alphabet", () => {
    expect(new Set(Wire.CODE_ALPHABET).size).toBe(32)
    expect(Wire.isCode(WRONG.toUpperCase())).toBe(false)
  })
})

describe("what a paired page may say", () => {
  test.each<[string, unknown]>([
    ["text that isn't JSON", "run it"],
    ["an unknown frame", { type: "exec", command: "id" }],
    ["a command", { type: "run", request: { id: "r", prompt: "p" }, command: ["id"] }],
    ["a folder", { type: "run", request: { id: "r", prompt: "p", cwd: "/etc" } }],
    ["an environment value", { type: "run", request: { id: "r", prompt: "p", env: { PATH: "/tmp" } } }],
    ["a URL", { type: "run", request: { id: "r", prompt: "p", url: "https://evil.example" } }],
    ["an empty id", { type: "run", request: { id: "", prompt: "p" } }],
    ["a long id", { type: "cancel", id: "r".repeat(129) }],
    ["a second pairing", { type: "pair", code: WRONG }],
    ["bytes", new Uint8Array([123, 125])]
  ])("not %s: the bridge hangs up and the agent stops", (_, frame) =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const page = yield* raw(bridge.port)
      page.send({ type: "pair", code: yield* bridge.code })
      expect(yield* page.next).toEqual({ type: "paired", agent: { name: "fixture" } })
      page.send(frame)
      expect(yield* page.next).toEqual(violation)
      expect(yield* gone(yield* pidOf(bridge.folder, "agent"))).toBe(true)
    })))

  test("nor a frame over the size ceiling", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const page = yield* raw(bridge.port)
      page.send({ type: "pair", code: yield* bridge.code })
      yield* page.next
      page.send("x".repeat(Wire.maxFrameToBridge(LOCAL_LIMITS) + 1))
      expect(yield* page.next).toEqual({ closed: 1009 })
      expect(yield* gone(yield* pidOf(bridge.folder, "agent"))).toBe(true)
    })))

  test("nor frames without end", () =>
    run(Effect.gen(function*() {
      const bridge = yield* serve()
      const page = yield* raw(bridge.port)
      page.send({ type: "pair", code: yield* bridge.code })
      yield* page.next
      for (let n = 0; n < Wire.FRAME_RATE.frames; n++) page.send({ type: "cancel", id: "nothing" })
      expect(yield* page.next).toEqual(violation)
    })))
})

test("a port already in use is said, not taken", () =>
  run(Effect.gen(function*() {
    const taken = yield* Effect.acquireRelease(
      Effect.callback<{ readonly port: number; readonly close: () => void }>((resume) => {
        const server = createServer()
        server.listen(0, "127.0.0.1", () =>
          resume(Effect.succeed({ port: (server.address() as { port: number }).port, close: () => void server.close() })))
      }),
      ({ close }) => Effect.sync(close)
    )
    const stopped = yield* Effect.flip(Bridge.serve({
      command: ["unused"],
      folder: "/",
      env: {},
      permission: "reject",
      name: "unused",
      origins: [ORIGIN],
      port: taken.port,
      secrets: [],
      onCode: () => Effect.void
    }))
    expect(stopped).toMatchObject({ reason: "port_in_use" })
  })))
