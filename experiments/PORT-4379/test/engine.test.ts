import assert from "node:assert/strict"
import { describe, it } from "node:test"
import * as Engine from "../src/engine.ts"
import type { Footprint } from "../src/footprint.ts"
import { type Journal, memory } from "../src/journal.ts"
import { load, mutants } from "./mutants.ts"

const flow = (script: string): string => `\`\`\`flow\n${script}\n\`\`\``
const recovering = (context: ReadonlyArray<string>): boolean => context.some((line) => line.startsWith("[call_failed]"))

/** A key-value store and a mail server that ignores idempotency ids, with a log of everything that really ran. */
const shop = (state: Record<string, string> = {}) => {
  const ran: Array<string> = []
  const ids: Array<string> = []
  const failing = new Map<string, number>()
  const tool = (
    name: string,
    effects: ((p: any) => Footprint) | undefined,
    act: (p: any) => unknown,
    description = name
  ): Engine.Tool => ({
    name,
    description,
    capabilities: [],
    effects,
    run: async (payload, call) => {
      const line = `${name} ${Object.values(payload).join("=")}`
      const left = failing.get(line) ?? 0
      if (left > 0) {
        failing.set(line, left - 1)
        throw new Error("connection reset")
      }
      ran.push(line)
      ids.push(call.id)
      return act(payload)
    }
  })
  const tools = [
    tool("get", ({ k }) => ({ reads: [`/kv/${k}`], writes: [], tier: "sealed" }), ({ k }) => state[k] ?? ""),
    tool("set", ({ k }) => ({ reads: [], writes: [`/kv/${k}`], tier: "compensable" }), ({ k, v }) => void (state[k] = v)),
    tool(
      "both",
      () => ({ reads: [], writes: ["/kv/a", "/kv/b"], tier: "compensable" }),
      ({ v }) => void (state.a = state.b = v)
    ),
    tool("mail", ({ to }) => ({ reads: [], writes: [`/mail/${to}`], tier: "irreversible" }), () => "sent"),
    tool("sent", () => ({ reads: ["/mail/**"], writes: [], tier: "sealed" }), () => ran.filter((l) => l.startsWith("mail")).length)
  ]
  return { failing, ids, ran, state, tool, tools }
}

const go = (options: Partial<Engine.Options> & Pick<Engine.Options, "tools" | "author">, engine = Engine) =>
  engine.run({ goal: "g", journal: memory(), ...options })

describe("a failed step", () => {
  it("does not repeat finished work when the model rewrites the script", async () => {
    const { failing, ran, tools } = shop()
    failing.set("mail p3", 1)
    const result = await go({
      tools,
      author: async (context) =>
        flow(recovering(context)
          ? `await ctx.call("sent", {}); for (const to of ["p3", "p2", "p1"]) await ctx.call("mail", { to }); return done("ok")`
          : `for (const to of ["p1", "p2", "p3"]) await ctx.call("mail", { to }); return done("ok")`)
    })
    assert.equal(result._tag, "Done")
    assert.deepEqual(ran, ["mail p1", "mail p2", "sent ", "mail p3"])
  })

  it("tells the next author what is already done", async () => {
    const { failing, tools } = shop()
    failing.set("mail p2", 1)
    const contexts: Array<ReadonlyArray<string>> = []
    await go({
      tools,
      author: async (context) => {
        contexts.push(context)
        return flow(`for (const to of ["p1", "p2"]) await ctx.call("mail", { to }); return done()`)
      }
    })
    assert.deepEqual(contexts[1], ["g", `[done] mail {"to":"p1"} -> "sent"`, `[call_failed] "mail" failed: connection reset`])
  })

  it("sends the same thing twice when the script asks for it twice", async () => {
    const { ran, tools } = shop()
    await go({ tools, author: async () => flow(`for (let i = 0; i < 2; i++) await ctx.call("mail", { to: "p1" }); return done()`) })
    assert.deepEqual(ran, ["mail p1", "mail p1"])
  })

  it("gives a retried mail the id it had, even in a rewritten script", async () => {
    const seen: Array<string> = []
    let failures = 1
    const { tools } = shop()
    const mail: Engine.Tool = {
      ...tools.find(({ name }) => name === "mail")!,
      run: async (_, { id }) => {
        seen.push(id)
        if (failures-- > 0) throw new Error("timed out after sending")
        return "sent"
      }
    }
    await go({
      tools: [...tools.filter(({ name }) => name !== "mail"), mail],
      author: async (context) =>
        flow(`${recovering(context) ? `await ctx.call("get", { k: "a" }); ` : ""}await ctx.call("mail", { to: "p1" }); return done()`)
    })
    assert.equal(seen.length, 2)
    assert.equal(seen[0], seen[1])
  })

  it("does not trust a read when the script no longer makes the write that followed it", async () => {
    const { failing, ran, state, tools } = shop({ v: "1" })
    failing.set("mail p1", 1)
    const bump = `const v = Number(await ctx.call("get", { k: "v" })) + 1; await ctx.call("set", { k: "v", v: String(v) })`
    await go({
      tools,
      author: async (context) =>
        flow(recovering(context)
          ? `const v = await ctx.call("get", { k: "v" }); await ctx.call("set", { k: "note", v }); return done()`
          : `${bump}; await ctx.call("mail", { to: "p1" }); return done()`)
    })
    // The world is at 2 whatever the first read said, so the note must say 2.
    assert.deepEqual(state, { v: "2", note: "2" })
    assert.deepEqual(ran, ["get v", "set v=2", "get v", "set note=2"])
  })
})

/** A journal that loses power just before it can record that a `set` finished. */
const losingPower = (kept: Journal): Journal => ({
  events: kept.events,
  append: async (event) => {
    if (event.t === "settled" && event.name === "set") throw new Error("power cut")
    return kept.append(event)
  }
})

/** Loses power while a write is running, and comes back to a new goal that never asks for that write. */
const inflight = async (engine: typeof Engine): Promise<Record<string, string>> => {
  const { state, tools } = shop({ a: "old" })
  const kept = memory()
  const first = flow(`await ctx.call("get", { k: "a" }); await ctx.call("set", { k: "a", v: "new" }); return done()`)
  const second = flow(`const v = await ctx.call("get", { k: "a" }); await ctx.call("set", { k: "copy", v }); return done()`)
  await assert.rejects(go({ tools, author: async () => first, journal: losingPower(kept) }, engine), /power cut/)
  await go({ tools, author: async () => second, journal: kept, goal: "copy a", revise: true }, engine)
  return state
}

/** Reads two things, has both rewritten, and recovers with only the later of two writes to one of them. */
const beneath = async (engine: typeof Engine): Promise<Record<string, string>> => {
  const { failing, state, tools } = shop({ a: "0", b: "0" })
  failing.set("mail p1", 1)
  await go({
    tools,
    author: async (context) =>
      flow(recovering(context)
        ? `const b = await ctx.call("get", { k: "b" }); await ctx.call("set", { k: "a", v: "2" })
           await ctx.call("set", { k: "copy", v: b }); return done()`
        : `await ctx.call("get", { k: "b" }); await ctx.call("both", { v: "1" }); await ctx.call("set", { k: "a", v: "2" })
           await ctx.call("mail", { to: "p1" }); return done()`)
  }, engine)
  return state
}

const directed: Record<string, { readonly run: typeof inflight; readonly right: Record<string, string> }> = {
  inflight: { run: inflight, right: { a: "new", copy: "new" } },
  beneath: { run: beneath, right: { a: "2", b: "1", copy: "1" } }
}

describe("rules random programs rarely reach", () => {
  for (const [name, { right, run }] of Object.entries(directed)) {
    it(`${name}: the script never acts on what is no longer true`, async () => assert.deepEqual(await run(Engine), right))
    it(`${name}: fails without the rule`, async () => {
      const engine = await load(mutants.findIndex((mutant) => mutant.directed === name))
      assert.notDeepEqual(await run(engine), right)
    })
  }
})

describe("a write that was running when the power went", () => {
  it("stays in doubt when the next try is refused, because the first may have gone through", async () => {
    const { state, tools } = shop({ a: "old" })
    const journal = memory()
    const author = async (context: ReadonlyArray<string>) =>
      flow(recovering(context)
        ? `const v = await ctx.call("get", { k: "a" }); await ctx.call("set", { k: "copy", v }); return done()`
        : `await ctx.call("get", { k: "a" }); await ctx.call("set", { k: "a", v: "new" }); return done()`)
    await assert.rejects(go({ tools, author, journal: losingPower(journal) }), /power cut/)
    const refusing = tools.map((tool) =>
      tool.name === "set"
        ? { ...tool, run: async (p: any, call: Engine.Call) => {
          if (p.k === "a") throw new Engine.NotApplied("locked")
          return tool.run(p, call)
        } }
        : tool
    )
    await go({ tools: refusing, author, journal })
    assert.deepEqual(state, { a: "new", copy: "new" })
  })
})

describe("running at once", () => {
  /** Tools that only finish when `size` of them are running together, so a serial engine never finishes. */
  const barrier = (size: number, effects: (p: any) => Footprint): Engine.Tool => {
    let waiting: Array<() => void> = []
    return {
      name: "meet",
      description: "meet",
      capabilities: [],
      effects,
      run: () =>
        new Promise((resolve, reject) => {
          waiting.push(() => resolve("met"))
          if (waiting.length === size) for (const go of waiting.splice(0)) go()
          setTimeout(() => reject(new Error("alone")), 300).unref()
        })
    }
  }
  const script = flow(`return done(await Promise.all([0, 1, 2].map((i) => ctx.call("meet", { i }))))`)

  it("runs calls that touch different things together", async () => {
    const result = await go({
      tools: [barrier(3, ({ i }) => ({ reads: ["/shared"], writes: [`/x/${i}`] }))],
      author: async () => script
    })
    assert.deepEqual(result._tag === "Done" && result.value, ["met", "met", "met"])
  })

  it("keeps calls that touch the same thing, or say nothing, apart", async () => {
    for (const effects of [() => ({ reads: [], writes: ["/x"] }), undefined] as const) {
      const tool = barrier(3, effects as any)
      const result = await go({ tools: [{ ...tool, effects }], author: async () => script, maxAttempts: 1 })
      assert.equal(result._tag, "Park")
    }
  })
})

describe("a changed tool", () => {
  const script = flow(`const a = await ctx.call("get", { k: "a" }); await ctx.call("mail", { to: "p1" })
    await ctx.call("set", { k: "b", v: a + (await ctx.call("score", { k: "a" })) }); return done(await ctx.call("get", { k: "b" }))`)

  it("redoes only what it touched, and never a sent mail", async () => {
    const { ran, tool, tools } = shop({ a: "x" })
    const score = (version: string) =>
      tool("score", ({ k }) => ({ reads: [`/kv/${k}`], writes: [], tier: "sealed" }), () => version, `scores with ${version}`)
    const journal = memory()
    const options = { journal, author: async () => script }
    assert.equal((await go({ ...options, tools: [...tools, score("v1")] }) as any).value, "xv1")
    ran.length = 0
    const revised = await go({ ...options, tools: [...tools, score("v2")], revise: true })
    assert.equal((revised as any).value, "xv2")
    assert.equal(revised.stats.authored, 0)
    assert.deepEqual(ran, ["score a", "set b=xv2", "get b"])
  })
})

describe("a sub-agent", () => {
  const parent = flow(`const parts = await Promise.all(["a", "b"].map((k) =>
    ctx.call("agent", { goal: "fill " + k, reads: [], writes: ["/kv/" + k] }))); return done(parts.map((part) => part._tag))`)

  it("is confined to the part it was given", async () => {
    const { state, tools } = shop()
    const result = await go({
      tools,
      maxAttempts: 2,
      author: async ([goal]) => goal === "g" ? parent : flow(`await ctx.call("set", { k: "a", v: "${goal}" }); return done()`)
    })
    assert.deepEqual((result as any).value, ["Done", "Park"])
    assert.deepEqual(state, { a: "fill a" })
  })

  it("keeps its finished work when its sibling fails", async () => {
    const { failing, ran, tools } = shop()
    failing.set("set b=fill b", 1)
    await go({
      tools,
      author: async ([goal]) =>
        goal === "g" ? parent : flow(`await ctx.call("set", { k: "${goal!.at(-1)}", v: "${goal}" }); return done()`)
    })
    assert.deepEqual(ran.sort(), ["set a=fill a", "set b=fill b"])
  })
})

describe("what stops a run", () => {
  it("refuses a journal that belongs to another goal, unless told to revise it", async () => {
    const { ran, tools } = shop()
    const journal = memory()
    const author = async () => flow(`await ctx.call("mail", { to: "p1" }); return done()`)
    await go({ tools, author, journal })
    await assert.rejects(go({ tools, author, journal, goal: "another" }), Engine.Divergence)
    await go({ tools, author, journal, goal: "another", revise: true })
    assert.deepEqual(ran, ["mail p1"])
  })

  it("waits for approval without recording anything, then goes on from there", async () => {
    const { ran, tools } = shop()
    const guarded = tools.map((tool) => tool.name === "mail" ? { ...tool, capabilities: ["net:mail"] } : tool)
    const journal = memory()
    const options = {
      journal,
      tools: guarded,
      author: async () => flow(`await ctx.call("set", { k: "a", v: "1" }); await ctx.call("mail", { to: "p1" }); return done("ok")`)
    }
    assert.equal((await go({ ...options, authorize: () => "ask" }))._tag, "ApprovalWait")
    assert.deepEqual(ran, ["set a=1"])
    assert.equal((await go({ ...options, authorize: () => "allow" }))._tag, "Done")
    assert.deepEqual(ran, ["set a=1", "mail p1"])
  })

  it("parks when the model never writes a script, or the calls run out", async () => {
    const { tools } = shop()
    assert.equal((await go({ tools, maxAttempts: 3, author: async () => "no script here" }))._tag, "Park")
    const loop = flow(`for (let i = 0; ; i++) await ctx.call("set", { k: "a", v: String(i) })`)
    assert.equal((await go({ tools, maxCalls: 5, author: async () => loop }))._tag, "Park")
  })

  it("reports a model that is out of reach and resumes later", async () => {
    const { tools } = shop()
    const journal = memory()
    await assert.rejects(go({ tools, journal, author: async () => { throw new Error("503") } }), /503/)
    assert.equal((await go({ tools, journal, author: async () => flow("return done()") }))._tag, "Done")
  })
})
