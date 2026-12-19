import { Effect, Layer, Option } from "effect"
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { readFile } from "node:fs/promises"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { describe, expect, it, vi } from "vitest"
import * as Cell from "../src/Cell.ts"
import * as bridge from "../src/internal/zembedBridge.ts"
import * as Sandbox from "../src/Sandbox.ts"
import * as ZembedSandbox from "../src/ZembedSandbox.ts"
import * as ZembedWorkerd from "../src/ZembedWorkerd.ts"

const run = (sources: ReadonlyArray<string>, limits?: Sandbox.Limits) =>
  Effect.gen(function*() {
    const sandbox = yield* ZembedSandbox.make
    const realm = yield* sandbox.openRealm!({ flows: {}, limits })
    const events: Array<string> = []
    const frames: Array<Sandbox.RealmFrame> = []
    for (const [frame, source] of sources.entries()) {
      frames.push(
        yield* realm.evaluate({
          frame,
          cell: Cell.source(source),
          call: ({ ordinal, flow, input, declared }) => {
            events.push([ordinal, flow, declared].join("/"))
            return Effect.succeed(Cell.CallResult.new({ outcome: "success", value: input }))
          },
          mint: ({ ordinal }) => {
            events.push(ordinal + "/pin")
            return Effect.succeed(Cell.CallResult.new({ outcome: "success", value: null }))
          }
        })
      )
    }
    return { events, frames }
  }).pipe(Effect.scoped, Effect.runPromise)

describe("zembed Code Mode", () => {
  it("rejects an invalid heap limit without opening an overflow runtime or disturbing a live realm", async () => {
    const instances = vi.spyOn(WebAssembly, "instantiate")
    try {
      await Effect.gen(function*() {
        const sandbox = yield* ZembedSandbox.make
        // A safe integer for Sandbox, one past zembed's maximum unsigned 32-bit limit.
        const invalid = () => sandbox.openRealm!({ flows: {}, limits: { memoryBytes: 2 ** 32 } })
        const expected = { code: "runtime_failed", cause: { code: "invalid-limit" } }
        expect(yield* Effect.flip(invalid())).toMatchObject(expected)
        const realm = yield* sandbox.openRealm!({ flows: {} })
        yield* realm.evaluate({ frame: 0, cell: Cell.source("var saved = 42"), call: () => Effect.never })
        expect(yield* Effect.flip(invalid())).toMatchObject(expected)
        const frame = yield* realm.evaluate({
          frame: 1,
          cell: Cell.source("ctx.done(saved)"),
          call: () => Effect.never
        })
        expect(frame.outcome).toMatchObject({ transition: { value: 42 } })
      }).pipe(Effect.scoped, Effect.runPromise)
      expect(instances).toHaveBeenCalledTimes(1)
    } finally {
      instances.mockRestore()
    }
  })

  it("keeps five active workers and three panel member realms independent at the TUI heap limit", async () => {
    const instances = vi.spyOn(WebAssembly, "instantiate")
    try {
      const sandbox = await Effect.runPromise(ZembedSandbox.make)
      expect(instances).toHaveBeenCalledTimes(1)
      const panel = Effect.gen(function*() {
        const realms = []
        for (let i = 0; i < 8; i++) {
          const realm = yield* sandbox.openRealm!({ flows: {}, limits: { memoryBytes: 256 * 1024 * 1024 } })
          yield* realm.evaluate({ frame: 0, cell: Cell.source(`var member = ${i}`), call: () => Effect.never })
          realms.push(realm)
        }
        for (const [i, realm] of realms.entries()) {
          const frame = yield* realm.evaluate({
            frame: 1,
            cell: Cell.source("ctx.done(member)"),
            call: () => Effect.never
          })
          expect(frame.outcome).toMatchObject({ transition: { value: i } })
        }
      })
      for (let repeat = 0; repeat < 3; repeat++) {
        await Effect.runPromise(Effect.scoped(panel))
        expect(instances).toHaveBeenCalledTimes(2)
      }
    } finally {
      instances.mockRestore()
    }
  })

  it("loads the npm image when Bun exposes self without a browser location", () => {
    const result = execFileSync("bun", [
      "-e",
      `
        import { Effect } from "effect"
        import * as Cell from "./src/Cell.ts"
        import * as ZembedSandbox from "./src/ZembedSandbox.ts"
        const frame = await Effect.gen(function*() {
          const realm = yield* (yield* ZembedSandbox.make).openRealm({ flows: {} })
          return yield* realm.evaluate({ frame: 0, cell: Cell.source("ctx.done(42)"), call: () => Effect.never })
        }).pipe(Effect.scoped, Effect.runPromise)
        console.log(JSON.stringify({ self: self === globalThis, location: "location" in globalThis, outcome: frame.outcome }))
      `
    ], { cwd: new URL("../", import.meta.url), encoding: "utf8", timeout: 20_000 })
    expect(JSON.parse(result)).toMatchObject({ self: true, location: false, outcome: { transition: { value: 42 } } })
  })

  it("retains closures and verification identity, orders effects and seals completion", async () => {
    const { events, frames } = await run([
      "const verification = {flow:\"read\",input:{n:40}}; const got=await ctx.call(\"read\",verification.input); const f=()=>got.n+2",
      "const a=ctx.call(\"write\",1); const pin=ctx.checkpoint(); const b=ctx.call(\"write\",2); await Promise.all([a,pin,b]); console.log(f()); ctx.done(f()); await ctx.call(\"late\",null)"
    ])
    expect(events).toEqual(["0/read/true", "0/write/", "1/pin", "2/write/"])
    expect(frames[0]?.bindings.map((b) => b.name)).toContain("got")
    expect(frames[1]?.prints).toBe("42")
    expect(frames[1]?.outcome).toMatchObject({ transition: { _tag: "complete", value: 42 } })
  })

  it("recovers the last idle snapshot after exhaustion or a stalled promise", async () => {
    const { frames, events } = await run([
      "var x=40; await ctx.call(\"write\",x)",
      "x=99; while(true){}",
      "await new Promise(()=>{})",
      "console.log(x); x++; throw Error(\"oops\")",
      "ctx.done(x+1)"
    ], { steps: 100 })
    expect(events).toEqual(["0/write/"])
    expect(frames[1]?.outcome).toMatchObject({ code: "limit_exceeded" })
    expect(frames[2]?.outcome).toMatchObject({ code: "stalled" })
    expect(frames[3]?.prints).toBe("40")
    expect(frames[3]?.outcome).toMatchObject({ _tag: "raised", message: "oops" })
    expect(frames[4]?.outcome).toMatchObject({ transition: { value: 42 } })
  })

  it("exposes only the Smithers channels and enforces the per-turn call limit", async () => {
    const { frames, events } = await run([
      "ctx.done([typeof tools,typeof store,typeof text,typeof Date,typeof Math.random,typeof Proxy,typeof performance,typeof setTimeout,typeof fetch,typeof process])",
      "await ctx.call(\"ok\",{});await ctx.call(\"over\",{})",
      "ctx.done(\"ready\")"
    ], { calls: 1 })
    expect(frames[0]?.outcome).toMatchObject({ transition: { value: Array(10).fill("undefined") } })
    expect(events).toEqual(["0/ok/"])
    expect(frames[1]?.outcome).toMatchObject({ code: "limit_exceeded" })
    expect(frames[2]?.outcome).toMatchObject({ transition: { value: "ready" } })
  })

  it("resumes a sliced computation before delivering the next outstanding answer", async () => {
    const { events, frames } = await run([
      "const a=ctx.call(\"first\",1),b=ctx.call(\"second\",2);var x=await a;for(let i=0;i<50000;i++)x++;ctx.done(x+await b)"
    ])
    expect(events).toEqual(["0/first/", "1/second/"])
    expect(frames[0]?.outcome).toMatchObject({ transition: { value: 50003 } })
  })

  it("refuses heap exhaustion and rolls back mutations", async () => {
    const { frames } = await run(["var n=42", "n=1;var big=\"x\".repeat(20*1024*1024)", "ctx.done(n)"], {
      memoryBytes: 4194304
    })
    expect(frames[1]?.outcome).toMatchObject({ code: "limit_exceeded" })
    expect(frames[2]?.outcome).toMatchObject({ transition: { value: 42 } })
  })
})

it("replays only the settled call prefix and rolls back a timed-out frame", async () => {
  const seen: Array<string> = []
  const call: Sandbox.Handler = (request) => {
    seen.push(request.flow)
    return Effect.succeed(Cell.CallResult.new({ outcome: "success", value: 1 }))
  }
  const frames = await Effect.gen(function*() {
    const realm = yield* (yield* ZembedSandbox.make).openRealm!({ flows: {} })
    yield* realm.evaluate({ frame: 0, cell: Cell.source("var x = 42"), call })
    const replay = {
      boundary: { terminal: "timeout" as const, dispatched: 1, settled: 0 },
      outcome: new Cell.Rejected({ code: "limit_exceeded", message: "deadline" })
    }
    const failed = yield* realm.evaluate({
      frame: 1,
      cell: Cell.source("x = await ctx.call(\"settled\", {}); await ctx.call(\"interrupted\", {})"),
      call,
      replay
    })
    const recovered = yield* realm.evaluate({ frame: 2, cell: Cell.source("ctx.done(x)"), call })
    return { failed, recovered }
  }).pipe(Effect.scoped, Effect.runPromise)
  expect(seen).toEqual(["settled"])
  expect(frames.failed.outcome).toMatchObject({ message: "deadline" })
  expect(frames.recovered.outcome).toMatchObject({ transition: { value: 42 } })
})

it("rejects non-protocol effects, malformed requests and forged or oversized intents", () => {
  const flow = { type: "tool" as const, id: 1, name: "flow", input: JSON.stringify(["x".repeat(1025), "null", "", ""]) }
  expect(() => bridge.decode(flow, false)).toThrow("Oversized")
  expect(() => bridge.decode({ ...flow, name: "unknown" }, false)).toThrow("Unexpected")
  expect(() => bridge.decode(flow, true)).toThrow("Unexpected")
  expect(() => bridge.decode({ type: "timer", id: 1, delayMs: 0 }, false)).toThrow("Unexpected")
  expect(() => bridge.decode({ type: "text", text: "unknown:null" }, false)).toThrow("Unexpected")
  expect(() => bridge.decode({ type: "text", text: "park:" + "x".repeat(1048577) }, false)).toThrow("Oversized")
  expect(bridge.measure(undefined)).toMatchObject({ partial: true })
})

it("recovers from invalid source, a thrown primitive and an unreadable print", async () => {
  const { frames } = await run([
    "const broken = (",
    "throw \"ouch\"",
    "console.log(\"x\".repeat(2000000));ctx.justify(\"waiting\");ctx.park(\"waiting-input\",\"more\")"
  ])
  expect(frames[0]?.outcome._tag).toBe("rejected")
  expect(frames[1]?.outcome).toMatchObject({ _tag: "raised", message: "ouch" })
  expect(frames[2]?.outcome).toMatchObject({ _tag: "settled", transition: { _tag: "park" } })
  expect(frames[2]?.prints.length).toBeLessThan(1000)
})

it("refuses admission after an incomplete probe or retained strings over the logical ceiling", async () => {
  for (
    const source of [
      "var deep={};for(let i=0;i<40;i++)deep={deep}",
      "var held=\"a\".repeat(800000);var aliases=Array(5).fill(held)"
    ]
  ) {
    const { frames, events } = await run([source, "await ctx.call(\"blocked\",{})"], { memoryBytes: 4 * 1024 * 1024 })
    expect(frames[0]?.outcome._tag).toBe("settled")
    expect(frames[1]?.outcome).toMatchObject({ code: "limit_exceeded" })
    expect(events).toEqual([])
  }
})

it("preserves ordinary failure envelopes, refreshes the catalog and pauses the total clock", async () => {
  const frame = await Effect.gen(function*() {
    const realm = yield* (yield* ZembedSandbox.make).openRealm!({ flows: {}, limits: { pauseTotalMsFor: ["ask"] } })
    return yield* realm.evaluate({
      frame: 0,
      flows: {},
      cell: Cell.source("ctx.done((await ctx.call(\"ask\",{})).error.code)"),
      call: (request) => {
        expect(request.remainingMs).toBeUndefined()
        return Effect.succeed(
          Cell.CallResult.new({ outcome: "failure", value: null, code: "invalid_input", message: "no" })
        )
      }
    })
  }).pipe(Effect.scoped, Effect.runPromise)
  expect(frame.outcome).toMatchObject({ transition: { value: "invalid_input" } })
})

it("distinguishes engine diagnostics, compute limits and a hung host call", async () => {
  const results = await Effect.gen(function*() {
    const realm = yield* (yield* ZembedSandbox.make).openRealm!({ flows: {} })
    const evaluate = (frame: number, source: string, limits: Sandbox.EvaluationLimits) =>
      realm.evaluate({
        cell: Cell.source(source),
        program: source,
        frame,
        call: () => Effect.never,
        bounded: true,
        limits
      })
    return [
      yield* evaluate(0, "const =", {}),
      yield* evaluate(1, "while(true){}", { timeMs: 1, steps: Number.MAX_SAFE_INTEGER }),
      yield* evaluate(2, "1", { totalMs: 0 }),
      yield* evaluate(3, "await ctx.call(\"never\", {})", { totalMs: 100 }),
      yield* evaluate(4, "await ctx.call(\"never\", {})", { totalMs: 100, pauseTotalMsFor: ["approval"] })
    ]
  }).pipe(Effect.scoped, Effect.runPromise)
  expect(results[0]?.outcome).toMatchObject({ code: "compile_failed" })
  for (const result of results.slice(1)) expect(result.outcome).toMatchObject({ code: "limit_exceeded" })
})

it("reports oversized initial and refreshed catalogs in the typed error channel", async () => {
  const wide = {
    x: new Cell.FlowProjection({
      name: "x",
      description: "x".repeat(3200000),
      capabilities: [],
      tier: "sealed",
      placement: Option.none(),
      input: Option.none()
    })
  }
  const result = await Effect.gen(function*() {
    const sandbox = yield* ZembedSandbox.make
    const limits = { memoryBytes: Sandbox.minimumMemoryBytes }
    const failed = yield* Effect.flip(sandbox.openRealm!({ flows: wide, limits }))
    const realm = yield* sandbox.openRealm!({ flows: {}, limits })
    const refreshed = yield* Effect.flip(
      realm.evaluate({ cell: Cell.source("1"), frame: 0, flows: wide, call: () => Effect.never })
    )
    return [failed, refreshed]
  }).pipe(Effect.scoped, Effect.runPromise)
  expect(result.map((e) => e.message)).toEqual([
    "The sandbox prelude failed to install",
    "The realm could not open the frame"
  ])
})

it("loads a browser image and a worker module and refuses unavailable images", async () => {
  const wasm = await readFile(createRequire(import.meta.url).resolve("#zembed.wasm"))
  const server = createServer((req, res) => {
    if (req.url === "/cell.wasm") res.end(wasm)
    else res.writeHead(404).end()
  })
  server.listen(0, "127.0.0.1")
  try {
    await once(server, "listening")
    const address = server.address()
    if (!address || typeof address === "string") throw Error("No port")
    const url = new URL("http://127.0.0.1:" + address.port + "/cell.wasm")
    const sandbox = await Effect.runPromise(ZembedSandbox.makeFromAsset(url))
    expect(sandbox.capabilities.calls).toBe(true)
    const missing = await Effect.runPromise(Effect.flip(ZembedSandbox.makeFromAsset(new URL("/missing", url))))
    expect(missing.code).toBe("runtime_failed")
    const layer = ZembedWorkerd.layerFrom(async () => ({ default: await WebAssembly.compile(wasm) }))
    const worker = await Effect.runPromise(Sandbox.Sandbox.pipe(Effect.provide(layer)))
    expect(worker.capabilities.calls).toBe(true)
    const unavailable = await Effect.runPromise(Layer.build(ZembedWorkerd.layer).pipe(Effect.scoped, Effect.flip))
    expect(unavailable.code).toBe("unavailable")
  } finally {
    server.close()
  }
})

it("keeps a fault in the host outside guest catch blocks and restores the VM", async () => {
  const defect = new Error("host fault")
  const [error, answer] = await Effect.gen(function*() {
    const realm = yield* (yield* ZembedSandbox.make).openRealm!({ flows: {} })
    const error = yield* realm.evaluate({
      frame: 0,
      cell: Cell.source("var changed = true; try { await ctx.call(\"broken\", {}) } catch { ctx.done(\"swallowed\") }"),
      call: () => Effect.die(defect)
    }).pipe(Effect.flip)
    const answer = yield* realm.evaluate({
      frame: 1,
      cell: Cell.source("ctx.done(typeof changed)"),
      call: () => Effect.never
    })
    return [error, answer] as const
  }).pipe(Effect.scoped, Effect.runPromise)
  expect(error).toMatchObject({ code: "runtime_failed", cause: defect })
  expect(answer.outcome).toMatchObject({ transition: { value: "undefined" } })
})
