import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import { afterEach, describe, expect, it, vi } from "vitest"
import { FailureCode, type Runner } from "../../src/contract.ts"
import { make, type Page } from "../../src/ui/page.ts"
import { manualBridge, manualRunner } from "./runners.ts"

const code = "abcdefghjkmn"
const examples = [
  { id: "one", title: "One", prompt: "First." },
  { id: "two", title: "Two", prompt: "Second." }
] as const

let scope: Scope.Closeable | undefined
afterEach(async () => {
  if (scope !== undefined) await Effect.runPromise(Scope.close(scope, Exit.void))
  scope = undefined
})

const setUp = async (options: { readonly demo?: Runner; readonly release?: Effect.Effect<void> } = {}) => {
  const demo = manualRunner("demo", options.release)
  const bridge = manualBridge(options)
  let runs = 0
  scope = Effect.runSync(Scope.make())
  const page = await Effect.runPromise(
    make({ demo: options.demo ?? demo.runner, connect: bridge.connect, examples, id: () => `run-${++runs}` }).pipe(Scope.provide(scope))
  )
  return { page, demo, bridge }
}

const run = (page: Page) => page.state().run
const settled = (page: Page, status: string) => vi.waitFor(() => expect(run(page).status).toBe(status))

const connect = async ({ bridge, page }: Awaited<ReturnType<typeof setUp>>, typed = code) => {
  const before = bridge.targets.length
  page.open()
  page.type(typed)
  page.connect()
  await vi.waitFor(() => expect(bridge.targets).toHaveLength(before + 1))
  bridge.accept("agent")
  await vi.waitFor(() => expect(page.state().agent).toEqual({ name: "agent" }))
}

describe("a demo run", () => {
  it("runs the chosen example, from the press", async () => {
    const { demo, page } = await setUp()
    page.select("two")
    page.run()
    expect(run(page)).toMatchObject({ status: "running", id: "run-1", source: "demo", prompt: "Second." })
    await vi.waitFor(() => expect(demo.requests).toEqual([{ id: "run-1", example: "two", prompt: "Second." }]))
    demo.say({ type: "text", text: "Yes." }, { type: "done", output: "Yes." })
    await settled(page, "done")
    expect(run(page).entries).toEqual([{ kind: "text", text: "Yes." }])
    await vi.waitFor(() => expect(demo.released).toEqual(["run-1"]))
  })

  it("runs one at a time, and holds the choice while it runs", async () => {
    const { demo, page } = await setUp()
    page.run()
    page.run()
    page.select("two")
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    expect(demo.requests).toHaveLength(1)
    expect(page.state().example.id).toBe("one")
  })

  it("starts afresh with another example, and ignores one it doesn't have", async () => {
    const { demo, page } = await setUp()
    page.run()
    await vi.waitFor(() => expect(demo.requests).toHaveLength(1))
    demo.say({ type: "failed", code: "limit_time", retryable: true })
    await settled(page, "failed")
    page.select("three")
    expect(run(page).status).toBe("failed")
    page.select("two")
    expect(run(page).status).toBe("idle")
  })

  it.each(FailureCode.literals)("ends with %s and can run again", async (failure) => {
    const { demo, page } = await setUp()
    page.run()
    await vi.waitFor(() => expect(demo.requests).toHaveLength(1))
    demo.say({ type: "failed", code: failure, retryable: false })
    await settled(page, "failed")
    expect(run(page).failure).toBe(failure)
    page.run()
    expect(run(page)).toMatchObject({ status: "running", failure: null, entries: [] })
    await vi.waitFor(() => expect(demo.requests).toHaveLength(2))
    demo.say({ type: "done", output: "" })
    await settled(page, "done")
  })
})

describe("stop", () => {
  it("counts at once and lets the runner go", async () => {
    const { demo, page } = await setUp()
    page.stop()
    expect(run(page).status).toBe("idle")
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    page.stop()
    expect(run(page).status).toBe("cancelled")
    await vi.waitFor(() => expect(demo.released).toEqual(["run-1"]))
    page.stop()
    expect(run(page).status).toBe("cancelled")
  })

  it("wins over an answer that was on its way", async () => {
    const { demo, page } = await setUp()
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    demo.say({ type: "text", text: "late" }, { type: "done", output: "late" })
    page.stop()
    await vi.waitFor(() => expect(demo.released).toEqual(["run-1"]))
    expect(run(page)).toMatchObject({ status: "cancelled", entries: [] })
  })

  it("comes too late for a run that has ended", async () => {
    const { demo, page } = await setUp()
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    demo.say({ type: "done", output: "" })
    await settled(page, "done")
    page.stop()
    expect(run(page).status).toBe("done")
  })

  it("in the same moment as the press still lets the runner go", async () => {
    const { demo, page } = await setUp()
    page.run()
    page.stop()
    expect(run(page).status).toBe("cancelled")
    await vi.waitFor(() => expect(demo.released).toEqual(demo.requests.map(({ id }) => id)))
  })

  it("then Run again waits for the last run to let go, however often it is pressed", async () => {
    const held = Deferred.makeUnsafe<void>()
    const { demo, page } = await setUp({ release: Deferred.await(held) })
    page.run()
    await vi.waitFor(() => expect(demo.requests).toHaveLength(1))
    page.stop()
    page.run()
    page.stop()
    page.run()
    expect(run(page)).toMatchObject({ status: "running", id: "run-3", started: false })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(demo.requests).toHaveLength(1)
    Effect.runSync(Deferred.succeed(held, undefined))
    await vi.waitFor(() => expect(demo.requests.map(({ id }) => id)).toEqual(["run-1", "run-3"]))
    expect(demo.released).toEqual(["run-1"])
  })

  it("leaves the next run alone when an event of the last one turns up in it", async () => {
    const { demo, page } = await setUp()
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    page.stop()
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    demo.say({ type: "text", id: "run-1", text: "old" }, { type: "done", id: "run-1", output: "old" }, { type: "text", text: "new" })
    await vi.waitFor(() => expect(run(page).entries).toEqual([{ kind: "text", text: "new" }]))
    expect(run(page).status).toBe("running")
  })
})

describe("a runner that breaks the contract", () => {
  it("still ends the run when its stream stops without an end", async () => {
    const { demo, page } = await setUp()
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    demo.hangUp()
    await settled(page, "failed")
    expect(run(page).failure).toBe("protocol")
  })

  it("is let go when it says something out of order", async () => {
    const { demo, page } = await setUp()
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    demo.say({ type: "result", call: "x", ok: true, output: "" })
    await settled(page, "failed")
    expect(run(page).failure).toBe("protocol")
    await vi.waitFor(() => expect(demo.released).toEqual(["run-1"]))
  })

  it("can't run when it crashes, at once or later", async () => {
    const broken = await setUp({
      demo: {
        source: "demo",
        run: () => {
          throw new Error("no workers here")
        }
      }
    })
    broken.page.run()
    await settled(broken.page, "failed")
    expect(run(broken.page).failure).toBe("unavailable")

    const { bridge, demo, page } = await setUp()
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    demo.crash()
    await settled(page, "failed")
    expect(run(page).failure).toBe("unavailable")

    await connect({ bridge, demo, page })
    page.write("Hello.")
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    bridge.local.crash()
    await settled(page, "failed")
    expect(run(page).failure).toBe("agent_failed")
  })

  it("ends the run when it interrupts itself", async () => {
    const { page } = await setUp({ demo: { source: "demo", run: () => Stream.fromEffect(Effect.interrupt) } })
    page.run()
    await settled(page, "failed")
    expect(run(page).failure).toBe("protocol")
  })
})

describe("connecting", () => {
  it("does nothing until the visitor asks, even with a link", async () => {
    const { bridge, page } = await setUp()
    page.connect()
    page.open(`27001.${code}`)
    expect(page.state().pairing).toEqual({ typed: `27001.${code}`, linked: true, connecting: false, failure: null })
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(bridge.targets).toEqual([])
    page.connect()
    await vi.waitFor(() => expect(bridge.targets).toEqual([{ port: 27_001, code }]))
  })

  it("sends nothing it can't read, and says so", async () => {
    const { bridge, page } = await setUp()
    page.open()
    page.type("  ")
    page.connect()
    expect(page.state().pairing).toMatchObject({ connecting: false, failure: null })
    page.type("not a code")
    page.connect()
    expect(page.state().pairing).toMatchObject({ connecting: false, failure: "bridge_refused" })
    page.type("not a cod")
    expect(page.state().pairing?.failure).toBeNull()
    expect(bridge.targets).toEqual([])
  })

  it.each(["bridge_unreachable", "bridge_refused", "agent_failed", "protocol"] as const)("shows %s in the dialog and can try again", async (failure) => {
    const { bridge, page } = await setUp()
    page.open()
    page.type(code)
    page.connect()
    page.connect()
    await vi.waitFor(() => expect(bridge.targets).toHaveLength(1))
    page.open("1.zzzzzzzzzzzz")
    expect(page.state().pairing).toMatchObject({ typed: code, connecting: true })
    bridge.refuse(failure)
    await vi.waitFor(() => expect(page.state().pairing).toEqual({ typed: code, linked: false, connecting: false, failure }))
    expect(page.state().agent).toBeNull()
    page.connect()
    await vi.waitFor(() => expect(bridge.targets).toHaveLength(2))
    bridge.accept()
    await vi.waitFor(() => expect(page.state()).toMatchObject({ agent: { name: "Fixture agent" }, pairing: null }))
  })

  it("is given up when the visitor closes the dialog", async () => {
    const { bridge, page } = await setUp()
    page.open()
    page.type(code)
    page.connect()
    await vi.waitFor(() => expect(bridge.targets).toHaveLength(1))
    page.close()
    page.close()
    await vi.waitFor(() => expect(bridge.log).toEqual(["abandoned"]))
    bridge.accept()
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(page.state()).toMatchObject({ agent: null, pairing: null })
    expect(bridge.open()).toBe(0)
  })

  it("stops the demo and starts afresh once it succeeds, not before", async () => {
    const { bridge, demo, page } = await setUp()
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    page.open()
    page.type(code)
    page.connect()
    await vi.waitFor(() => expect(bridge.targets).toHaveLength(1))
    expect(run(page).status).toBe("running")
    bridge.accept()
    await vi.waitFor(() => expect(page.state().agent).not.toBeNull())
    expect(run(page).status).toBe("idle")
    await vi.waitFor(() => expect(demo.released).toEqual(["run-1"]))
  })

  it("survives a connection that breaks in a way it shouldn't", async () => {
    scope = Effect.runSync(Scope.make())
    const page = await Effect.runPromise(
      make({ demo: manualRunner("demo").runner, connect: () => Effect.die(new Error("no sockets here")), examples }).pipe(Scope.provide(scope))
    )
    page.open()
    page.type(code)
    page.connect()
    await vi.waitFor(() => expect(page.state().pairing).toMatchObject({ connecting: false, failure: "bridge_unreachable" }))
  })
})

describe("a connected agent", () => {
  it("gets the message as typed, never an example, and none that is blank", async () => {
    const all = await setUp()
    const { bridge, demo, page } = all
    await connect(all)
    page.run()
    page.write(" \n")
    page.run()
    expect(run(page).status).toBe("idle")
    page.write(" Fix it.\n")
    page.run()
    await vi.waitFor(() => expect(bridge.local.requests).toEqual([{ id: "run-1", prompt: " Fix it.\n" }]))
    expect(demo.requests).toEqual([])
    bridge.local.say({ type: "done", output: "Fixed." })
    await settled(page, "done")
    expect(run(page)).toMatchObject({ source: "local", entries: [{ kind: "output", text: "Fixed." }] })
    expect(page.state().message).toBe(" Fix it.\n")
  })

  it("is let go on disconnect, run and all, without waiting for the run to clean up", async () => {
    const held = Deferred.makeUnsafe<void>()
    const all = await setUp({ release: Deferred.await(held) })
    const { bridge, page } = all
    await connect(all)
    page.open(`1.${code}`)
    expect(page.state().pairing).toBeNull()
    page.write("Go.")
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    page.disconnect()
    page.disconnect()
    expect(page.state()).toMatchObject({ agent: null, lost: false, run: { status: "idle" } })
    await vi.waitFor(() => expect(bridge.log).toEqual(["closed"]))
    expect(bridge.local.released).toEqual([])
    Effect.runSync(Deferred.succeed(held, undefined))
    await vi.waitFor(() => expect(bridge.local.released).toEqual(["run-1"]))
  })

  it("leaves a demo run started right after a disconnect alone", async () => {
    const all = await setUp()
    await connect(all)
    all.page.write("Go.")
    all.page.run()
    await vi.waitFor(() => expect(run(all.page).started).toBe(true))
    all.page.disconnect()
    all.page.run()
    await vi.waitFor(() => expect(run(all.page)).toMatchObject({ source: "demo", started: true }))
    await vi.waitFor(() => expect(all.bridge.log).toEqual(["closed"]))
    all.demo.say({ type: "done", output: "" })
    await settled(all.page, "done")
  })

  it("closes one connection before it opens the next", async () => {
    const all = await setUp()
    await connect(all)
    all.page.disconnect()
    await connect(all, `27001.${code}`)
    expect(all.bridge.open()).toBe(1)
    expect(all.bridge.log).toEqual(["closed"])
  })
})

describe("a lost connection", () => {
  it("is told while no run is on, and keeps what the last run said", async () => {
    const all = await setUp()
    const { bridge, page } = all
    await connect(all)
    page.write("Go.")
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    bridge.local.say({ type: "done", output: "Gone." })
    await settled(page, "done")
    bridge.lose()
    await vi.waitFor(() => expect(page.state()).toMatchObject({ agent: null, lost: true }))
    expect(run(page)).toMatchObject({ status: "done", entries: [{ text: "Gone." }] })
    await vi.waitFor(() => expect(bridge.open()).toBe(0))
    page.open()
    expect(page.state().lost).toBe(false)
  })

  it("ends the run on it, even when the runner says nothing", async () => {
    const all = await setUp()
    const { bridge, page } = all
    await connect(all)
    page.write("Go.")
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    bridge.lose()
    await vi.waitFor(() => expect(page.state()).toMatchObject({ agent: null, lost: true, run: { status: "failed", failure: "bridge_lost" } }), 3000)
  })

  it("lets the runner say why first", async () => {
    const all = await setUp()
    const { bridge, page } = all
    await connect(all)
    page.write("Go.")
    page.run()
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    bridge.lose()
    bridge.local.say({ type: "failed", code: "protocol", retryable: false })
    await vi.waitFor(() => expect(page.state()).toMatchObject({ agent: null, lost: true, run: { status: "failed", failure: "protocol" } }))
  })

  it("puts the page back on the demo", async () => {
    const all = await setUp()
    await connect(all)
    all.bridge.lose()
    await vi.waitFor(() => expect(all.page.state().lost).toBe(true))
    all.page.run()
    expect(all.page.state().lost).toBe(false)
    await vi.waitFor(() => expect(all.demo.requests).toHaveLength(1))
  })
})

describe("drawing", () => {
  it("draws many small pieces of text a few times, and every other change at once", async () => {
    const { demo, page } = await setUp()
    let draws = 0
    const unsubscribe = page.subscribe(() => draws++)
    page.run()
    expect(draws).toBeGreaterThan(0)
    await vi.waitFor(() => expect(run(page).started).toBe(true))
    draws = 0
    for (let index = 0; index < 1_000; index++) demo.say({ type: "text", text: "a" })
    await vi.waitFor(() => expect(run(page).entries).toEqual([{ kind: "text", text: "a".repeat(1_000) }]))
    await vi.waitFor(() => expect(draws).toBeGreaterThan(0))
    expect(draws).toBeLessThan(10)
    demo.say({ type: "text", text: "b" }, { type: "done", output: "" })
    await settled(page, "done")
    unsubscribe()
    const seen = draws
    page.select("two")
    expect(draws).toBe(seen)
  })
})

it("ends with its scope: the run stops and the connection closes", async () => {
  const all = await setUp()
  await connect(all)
  all.page.write("Go.")
  all.page.run()
  await vi.waitFor(() => expect(run(all.page).started).toBe(true))
  await Effect.runPromise(Scope.close(scope!, Exit.void))
  expect(all.bridge.open()).toBe(0)
  expect(all.bridge.local.released).toEqual(["run-1"])
})
