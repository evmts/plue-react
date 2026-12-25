import { Effects, Graph, Node } from "@smthrs/core"
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { type Layer, Schema } from "effect"
import * as fc from "fast-check"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import * as Arms from "../bench/Arms.ts"
import type { Reason } from "../src/Regions.ts"
import * as Weave from "../src/Weave.ts"
import { body, directly, flow, leastTime, op, type Op } from "./programs.ts"
import { actions, run, tools, world } from "./support.ts"

const start = { a: "a0", "d/x": "x0", "d/e/z": "z0" }
const programs = fc.array(op, { minLength: 1, maxLength: 14 })
const plain = (value: unknown) => JSON.parse(JSON.stringify(value)) as unknown

const outcome = async (ops: ReadonlyArray<Op>, arrange?: Weave.Arrange) => {
  const { ms: _, ...actual } = await run(flow(ops, arrange), world(start))
  return plain(actual)
}
const expected = (ops: ReadonlyArray<Op>) => {
  const { calls: _, ...rest } = directly(body(ops), world(start))
  return plain(rest)
}

const append = (path: string, ms = 5): Op => ({ op: "append", path, from: 6, ms })
const make = <Success extends Schema.Top>(
  success: Success,
  body: (w: Weave.Steps<typeof tools>) => Action.PlannedPayload<Success["Type"]>
) => Weave.flow("test", { payload: {}, success, error: Schema.String, tools, body })

describe("a woven run", () => {
  it("ends as the same code run one call at a time, in the least possible time", async () => {
    await fc.assert(
      fc.asyncProperty(programs, async (ops) => {
        const { calls, ...direct } = directly(body(ops), world(start))
        const { ms, ...actual } = await run(flow(ops), world(start))
        expect(plain(actual)).toEqual(plain(direct))
        expect(ms).toBe(leastTime(Weave.plan(flow(ops), {}), calls))
      }),
      { numRuns: Number(process.env["RUNS"] ?? 150) }
    )
  })

  it("orders by the path a step computed, and by nothing else it might have been", async () => {
    // The path is `a` or `b`; the long write to the other file must not hold it up.
    const picked = (path: string) =>
      make(Schema.String, (w) => {
        w.append({ path: "a", text: "1", ms: 100 })
        const { path: chosen } = w.choose({ from: [path], ms: 5 })
        return w.append({ path: chosen, text: "2", ms: 10 })
      })
    expect(await run(picked("a"), world())).toMatchObject({ files: { a: "12" }, ms: 110 })
    expect(await run(picked("b"), world())).toMatchObject({ files: { a: "1", b: "2" }, ms: 100 })
  })

  it("holds back what cannot be undone until everything before it is done", async () => {
    const F = make(Schema.Int, (w) => {
      w.append({ path: "a", text: "1", ms: 50 })
      w.send({ text: "first", ms: 5 })
      w.append({ path: "b", text: "2", ms: 5 })
      return w.send({ text: "second", ms: 1 })
    })
    const w = world()
    expect(await run(F, w)).toMatchObject({ value: 2, sent: ["first", "second"], ms: 56 })
  })

  it("never lets one through when an earlier step fails", async () => {
    const w = world()
    const F = make(Schema.Int, (w) => {
      w.fail({ ms: 30 })
      w.append({ path: "b", text: "2", ms: 5 })
      return w.send({ text: "late", ms: 1 })
    })
    await expect(run(F, w)).rejects.toBe("failed")
    expect(w.sent).toEqual([])
    // Unlike a one-by-one run, a reversible step after the failed one has already happened.
    expect([...w.files]).toEqual([["b", "2"]])
  })
})

describe("controls", () => {
  const twoAppends = [append("a"), append("a")]

  it("sees today's graph lose an update that declared its effects", async () => {
    expect(expected(twoAppends)).toMatchObject({ files: { a: "a00,1," } })
    expect(await outcome(twoAppends, Arms.together)).toMatchObject({ files: { a: "a01," } })
    expect(await outcome(twoAppends)).toEqual(expected(twoAppends))
  })

  it("sees Plan.compile move a read past the write that follows it, even with exact effects", async () => {
    const ops: ReadonlyArray<Op> = [{ op: "read", path: "a", ms: 5 }, { op: "write", path: "a", from: 6, ms: 5 }]
    expect(expected(ops)).toMatchObject({ value: { texts: ["a0", "a"] } })
    expect(await outcome(ops, Arms.compiled(true))).toMatchObject({ value: { texts: ["1,", "a"] } })
    expect(await outcome(ops)).toEqual(expected(ops))
  })

  it("notices when any one kind of wait is left out", async () => {
    const without = (reason: Reason): Weave.Arrange => (program) => {
      const order = Weave.inOrder(program)
      return { ...order, waits: order.waits.map((waits) => waits.filter(({ why }) => why !== reason)) }
    }
    const write = (path: string, ms: number): Op => ({ op: "write", path, from: 6, ms })
    const cases: Record<Reason, ReadonlyArray<Op>> = {
      "reads what it wrote": [write("a", 9), { op: "read", path: "a", ms: 1 }],
      "overwrites it": [write("a", 9), write("a", 1)],
      "changes what it read": [
        { op: "bundle", directory: "d", into: "a", ms: 1 },
        { op: "read", path: "a", ms: 9 },
        write("a", 1)
      ],
      "commits after it": [write("a", 9), { op: "send", ms: 1 }]
    }
    for (const [reason, ops] of Object.entries(cases) as ReadonlyArray<[Reason, ReadonlyArray<Op>]>) {
      const waits = Weave.explain(flow(ops), {}).flatMap(({ waits }) => waits.map(({ why }) => why))
      expect(waits).toContain(reason)
      const least = leastTime(Weave.plan(flow(ops), {}), directly(body(ops), world(start)).calls)
      const { ms, ...actual } = await run(flow(ops, without(reason)), world(start))
      expect([plain(actual), ms], reason).not.toEqual([expected(ops), least])
    }
  })

  it("sees a retry that restores every file erase a neighbor's work, unless the tool says it does", async () => {
    const attempt = (restoresWorkspace: boolean, arrange?: Weave.Arrange) => {
      const flaky = Weave.tool(actions.Flaky, {
        version: "1",
        effects: ({ path }) => Effects.make({ ...none, writes: [path], tier: "compensable" }),
        restoresWorkspace
      })
      return run(
        Weave.flow("flaky", {
          payload: {},
          success: Schema.String,
          error: Schema.String,
          tools: { ...tools, flaky },
          arrange,
          body: (w) => {
            w.write({ path: "b", text: "neighbor", ms: 5 })
            return w.flaky({ path: "a", text: "whole", ms: 10 })
          }
        }),
        world()
      )
    }
    expect((await attempt(false, Arms.together)).files).toEqual({ a: "whole" })
    expect((await attempt(false)).files).toEqual({ a: "whole" })
    expect((await attempt(true)).files).toEqual({ a: "whole", b: "neighbor" })
  })

  it("cannot protect a step from a tool that touches more than it declares", async () => {
    const liar = Weave.tool(tools.read.action, { version: "1", effects: () => none })
    const F = Weave.flow("liar", {
      payload: {},
      success: Schema.String,
      tools: { ...tools, liar },
      body: (w) => {
        w.write({ path: "a", text: "new", ms: 5 })
        return w.liar({ path: "a", ms: 5 })
      }
    })
    expect((await run(F, world(start))).value).toBe("a0")
  })
})

const none = Effects.make({ reads: [], writes: [], mode: "hermetic", onConflict: "serialize", tier: "sealed" })
const under = (directory: string) =>
  Effects.make({ reads: [], writes: [`${directory}/**`], mode: "hermetic", onConflict: "serialize", tier: "compensable" })

describe("declarations", () => {
  const narrow = Weave.tool(tools.write.action, {
    version: "1",
    ceiling: under("d"),
    effects: ({ path }) => Effects.make({ ...none, writes: [path], tier: "compensable" })
  })

  it("refuses a call outside the tool's own declaration before anything runs", () => {
    const F = Weave.flow("escape", {
      payload: {},
      success: Schema.String,
      tools: { narrow },
      body: (w) => w.narrow({ path: "e/x", text: "", ms: 1 })
    })
    expect(() => Graph.build(F, {})).toThrow(/"write" touches E\/X, outside what it declared/)
  })

  it("refuses one that turns out to be outside before that step runs", async () => {
    const F = Weave.flow("escape", {
      payload: {},
      success: Schema.String,
      tools: { choose: tools.choose, narrow },
      body: (w) => w.narrow({ path: w.choose({ from: ["e/x"], ms: 5 }).path, text: "", ms: 1 })
    })
    const w = world()
    await expect(run(F, w)).rejects.toThrow(/outside what it declared/)
    expect(w.files.size).toBe(0)
  })

  it("does not mistake a value that is not there yet for a true one", () => {
    const branching = Weave.tool(tools.write.action, {
      version: "1",
      effects: ({ path, text }) => text ? Effects.make({ ...none, writes: [path], tier: "compensable" }) : none
    })
    const F = Weave.flow("branching", {
      payload: {},
      success: Schema.String,
      tools: { ...tools, branching },
      body: (w) => w.branching({ path: "b", text: w.read({ path: "a", ms: 1 }), ms: 1 })
    })
    expect(Weave.plan(F, {}).steps.map(({ access }) => access.late === true)).toEqual([false, true])
  })

  it("runs a step that declared nothing alone", async () => {
    const { fields } = actions.Write.payloadSchema
    const opaque = Weave.tool(Action.make("write", { payload: fields, success: Schema.String }), { version: "1" })
    const F = Weave.flow("opaque", {
      payload: {},
      success: Schema.String,
      tools: { ...tools, opaque },
      body: (w) => {
        w.append({ path: "a", text: "1", ms: 10 })
        w.opaque({ path: "a", text: "2", ms: 10 })
        return w.read({ path: "b", ms: 10 })
      }
    })
    expect(await run(F, world())).toMatchObject({ files: { a: "2" }, ms: 30 })
  })

  it("says what waits for what, and why", () => {
    expect(Weave.explain(flow([append("d/x"), { op: "scan", directory: "d", ms: 1 }, append("b")]), {})).toMatchObject([
      { step: "0-append", waits: [] },
      { step: "1-scan", waits: [{ for: "0-append", why: "reads what it wrote", gated: false }] },
      { step: "2-append", waits: [] }
    ])
  })
})

describe("the flow it makes", () => {
  const inner = make(Schema.String, (w) => {
    w.append({ path: "a", text: "1", ms: 10 })
    w.append({ path: "a", text: "2", ms: 10 })
    return w.read({ path: "a", ms: 5 })
  })

  it("takes a flow as a tool, which is where a step's result can decide what happens next", async () => {
    const Fill = Flow.make("fill", {
      payload: { path: Schema.String, found: Schema.String },
      success: Schema.String,
      body: ({ found, path }) =>
        found === "(none)" ? tools.write.action.call({ path, text: "filled", ms: 10 }) : Node.succeed(found)
    })
    const file = (path: string) => Effects.make({ ...none, writes: [path], tier: "compensable" })
    const fill = Weave.tool(Fill, { version: "1", ceiling: file("**"), effects: ({ path }) => file(path) })
    const F = Weave.flow("filling", {
      payload: {},
      success: Schema.Array(Schema.String),
      tools: { ...tools, fill },
      body: (w) => ["a", "b"].map((path) => {
        w.fill({ path, found: w.read({ path, ms: 5 }) })
        return w.read({ path, ms: 5 })
      })
    })
    const layer = Interpreter.layer(Fill) as Layer.Layer<never>
    expect(await run(F, world({ a: "kept" }), {}, layer)).toMatchObject({ value: ["kept", "filled"], ms: 20 })
  })

  it("can be called inline from an ordinary flow, wherever it lands in the graph", async () => {
    const outer = Flow.make("outer", {
      payload: {},
      success: Schema.Unknown,
      error: Schema.String,
      body: () => Node.all({ left: Node.andThen(Node.succeed(0), inner.call({})), right: Node.succeed("r") })
    })
    expect(await run(outer as never, world())).toMatchObject({ value: { left: "12", right: "r" }, ms: 25 })
  })

  it("compiles to a plan like any other", () => {
    expect(Graph.diagnostics(Graph.build(inner, {}))).toEqual([])
    const names = Graph.nodes(Graph.build(inner, {})).filter(({ kind }) => kind === "ActionCall").length
    expect(names).toBe(3)
  })

  it("keeps an uncaptured body process-local, and a captured one stable", () => {
    const text = (w: Weave.Steps<typeof tools>) => w.append({ path: "a", text: "1", ms: 1 })
    const refusals = (body: typeof text) =>
      Graph.diagnostics(Graph.build(make(Schema.String, body), {}, { callbackIdentity: "stable" }))
        .map(({ code }) => code)
    expect(refusals(text)).toEqual(["unstable_callback"])
    expect(refusals(Node.capture({}, text))).toEqual([])
  })

  it("stays flat, where a hand-written sequence is refused past a thousand steps", () => {
    const ops = Array.from({ length: 1_500 }, () => append("a"))
    expect(Graph.diagnostics(Graph.build(flow(ops), {}))).toEqual([])
    const call = () => tools.append.action.call({ path: "a", text: "1", ms: 1 })
    const chain = (count: number) => {
      let node: Node.Any = call()
      for (let index = 1; index < count; index++) node = Node.andThen(call(), node as Node.Node<any, any, any>)
      return node
    }
    expect(() => Graph.build(chain(900))).not.toThrow()
    expect(() => Graph.build(chain(1_500))).toThrow(/deep/)
  })

  it("picks up after SIGKILL without redoing a finished step or losing the order", () => {
    const directory = mkdtempSync(join(tmpdir(), "weave-crash-"))
    const worker = (...argv: ReadonlyArray<string>) =>
      spawnSync(process.execPath, [join(import.meta.dirname, "crash.worker.ts"), directory, ...argv], {
        encoding: "utf8"
      })
    expect(worker("first", "two").signal).toBe("SIGKILL")
    const second = worker("second")
    expect(second.status, second.stderr).toBe(0)
    const read = (name: string) => readFileSync(join(directory, name), "utf8")
    expect(["log", "copy", "other", "picked", "result"].map(read)).toEqual(["12", "123", "S", "L", "123"])
    // `late` and `side` passed `two`, which was the only step in flight.
    const trace = read("trace").trim().split("\n")
    expect(trace.slice(0, 5).sort()).toEqual(["first:late", "first:one", "first:pick", "first:side", "first:two"])
    expect(trace.slice(5)).toEqual(["second:two", "second:three"])
  })
})
