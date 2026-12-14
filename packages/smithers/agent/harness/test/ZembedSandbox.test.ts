import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import * as Cell from "../src/Cell.ts"
import * as Sandbox from "../src/Sandbox.ts"
import * as ZembedSandbox from "../src/ZembedSandbox.ts"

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
      cell: Cell.source('x = await ctx.call("settled", {}); await ctx.call("interrupted", {})'),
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
