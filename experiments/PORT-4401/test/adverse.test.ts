/**
 * What the network and the two machines do to a wait. Each case states what
 * the courier must do and, on the same bench, what the package does today: the
 * baseline's failure is the control that shows the case can fail.
 */
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { Courier } from "../src/Caller.ts"
import * as Lab from "../src/lab.ts"
import * as World from "../src/world.ts"
import { outcome, parked, releaseAll, row, site, type Site } from "./support.ts"

/** Parks a parent on a held child, does `then` to the world, releases the child and reports both ends. */
const across = (design: World.Design, then: (at: Site) => Effect.Effect<unknown>, idleMs?: number) =>
  site(design, (at) =>
    Effect.gen(function*() {
      yield* World.start(at.caller, World.Parent, { id: "gate:1" }, "p")
      yield* parked(at)
      if (design === "courier") {
        yield* World.until("the parent parked", Effect.map(row(at.caller, "p"), (it) => it?.waiting === "event"))
      }
      yield* then(at)
      if ((yield* row(at.caller, "p"))?.status === "failed") return { parent: "failed", runs: 1 }
      yield* releaseAll(at)
      const parent = yield* World.settledRow(at.caller, "p", 25_000)
      return { parent: parent.status, runs: (yield* World.rows(at.holder)).length }
    }), idleMs === undefined ? {} : { idleMs })

const pause = (ms: number) => () => Effect.sleep(ms)

describe("a wait longer than a proxy's idle timeout", () => {
  it("today: the first 504 page fails the parent", async () => {
    expect((await across("proxy", pause(1_500), 700)).parent).toBe("failed")
  })
  it.each(["patient", "courier"] as const)("%s: the parent completes", async (design) => {
    expect(await across(design, pause(1_500), 700)).toEqual({ parent: "completed", runs: 1 })
  })
})

describe("the holder behind a load balancer with no healthy target", () => {
  const outage = (at: Site) =>
    Effect.gen(function*() {
      at.net.down = true
      yield* at.restartHolder()
      yield* Effect.sleep(800)
      at.net.down = false
    })
  it("today: the restart fails the parent", async () => {
    expect((await across("proxy", outage)).parent).toBe("failed")
  })
  it.each(["patient", "courier"] as const)("%s: a holder restart is only a delay", async (design) => {
    expect(await across(design, outage)).toEqual({ parent: "completed", runs: 1 })
  })
})

describe("the holder is gone after it answered, and the parent replays", () => {
  const afterwards = (design: World.Design) =>
    site(design, (at) =>
      Effect.gen(function*() {
        yield* World.start(at.caller, World.Gated, { id: "ok:1" }, "p")
        yield* World.until("the approval", Effect.map(row(at.caller, "p"), (it) => it?.waiting === "event"))
        yield* World.until("the child done", Effect.map(World.rows(at.holder), ([child]) =>
          child?.status === "completed"))
        yield* Effect.sleep(500)
        at.net.down = true
        const before = at.net.requests
        yield* World.release(at.caller, World.Gated, "p", "approved")
        yield* World.settledRow(at.caller, "p", 4_000).pipe(Effect.catchCause(() => Effect.void))
        return { status: (yield* row(at.caller, "p"))?.status, asked: at.net.requests - before }
      }))
  it("today: a finished child's lost holder fails the parent", async () => {
    expect((await afterwards("proxy")).status).toBe("failed")
  })
  it("patient: the parent waits for a machine it no longer needs", async () => {
    const seen = await afterwards("patient")
    expect(["running", "suspended"]).toContain(seen.status)
    expect(seen.asked).toBeGreaterThan(1)
  })
  it("courier: the answer is already here, and nothing is asked", async () => {
    expect(await afterwards("courier")).toEqual({ status: "completed", asked: 0 })
  })
})

describe("courier: either side stops while the run waits", () => {
  it("the caller is off when the child finishes", async () => {
    const seen = await across("courier", (at) => at.restartCaller(releaseAll(at).pipe(
      Effect.andThen(Effect.sleep(300)),
      // One more parked run for `across` to release, so the shared ending still applies.
      Effect.andThen(World.start(at.holder, World.Remote, { id: "gate:other" }, "other"))
    )))
    expect(seen).toEqual({ parent: "completed", runs: 2 })
  })

  it("the caller starts with the holder unreachable, and the call is already durable", () =>
    site("courier", (at) =>
      Effect.gen(function*() {
        at.net.down = true
        yield* World.start(at.caller, World.Parent, { id: "ok:1" }, "p")
        yield* World.until("the parent parked", Effect.map(row(at.caller, "p"), (it) => it?.waiting === "event"))
        yield* at.restartCaller()
        expect(yield* World.rows(at.holder)).toEqual([])
        at.net.down = false
        expect((yield* World.settledRow(at.caller, "p")).status).toBe("completed")
        expect(at.holder.ran.get("ok:1")).toBe(1)
      })))

  it("the holder lost its database: the caller sends what it is still owed", async () => {
    expect(await across("courier", (at) => at.restartHolder({ wiped: true }))).toEqual({ parent: "completed", runs: 1 })
  })

  it("answers to both requests are lost after the holder handled them", () =>
    site("courier", (at) =>
      Effect.gen(function*() {
        at.net.lose = 3
        const started = yield* World.start(at.caller, World.Parent, { id: "ok:1" }, "p")
        expect(yield* outcome(started)).toBe("ok \"parent saw ok:1 on holder\"")
        expect(at.net.lose).toBe(0)
        expect(at.holder.ran.get("ok:1")).toBe(1)
      })))
})

describe("a connection that dies without saying so, as when a laptop sleeps", () => {
  const unseen = (design: World.Design) =>
    site(design, (at) =>
      Effect.gen(function*() {
        at.net.silent = true
        yield* World.start(at.caller, World.Parent, { id: "ok:1" }, "p")
        yield* World.until("a request swallowed", Effect.sync(() => at.net.requests > 0))
        at.net.silent = false
        yield* World.settledRow(at.caller, "p", 5_000).pipe(Effect.catchCause(() => Effect.void))
        return (yield* row(at.caller, "p"))?.status
      }))
  it.each(["proxy", "patient"] as const)("%s: the parent still waits on it after 5 s", async (design) => {
    expect(await unseen(design)).toBe("running")
  })
  it("courier: the link notices and asks again", async () => {
    expect(await unseen("courier")).toBe("completed")
  })
})

describe("the holder refuses this caller for a while, as when a token expires", () => {
  const refused = (design: World.Design) =>
    site(design, (at) =>
      Effect.gen(function*() {
        Object.assign(at.net, { down: true, status: 401 })
        yield* World.start(at.caller, World.Parent, { id: "ok:1" }, "p")
        yield* Effect.sleep(1_000)
        const seen = design === "courier"
          ? yield* World.on(at.caller)(Effect.flatMap(Courier, (courier) => Effect.all([courier.waits, courier.links])))
          : undefined
        at.net.down = false
        return { seen, status: (yield* World.settledRow(at.caller, "p")).status }
      }))
  it("today: it fails the parent at once", async () => {
    expect((await refused("proxy")).status).toBe("failed")
  })
  it("patient: it is a delay", async () => {
    expect((await refused("patient")).status).toBe("completed")
  })
  it("courier: the parent waits, and an operator can see on whom and why", async () => {
    const { seen, status } = await refused("courier")
    expect(status).toBe("completed")
    expect(seen![0]).toMatchObject([{ target: "holder", operation: "lab/Remote", parent: "p", state: "unsent" }])
    expect(seen![1][0]!.lastError).toContain("RpcClientError")
  })
})

describe("a caller that resumes two runs at a time, as the browser client does, restarts", () => {
  /**
   * Two runs wait on the holder and a third was cut off at a step that needs nobody. The sweep resumes in run id
   * order, so ids decide who is first; these put the waits there.
   */
  const third = (design: World.Design) =>
    site(design, (at) =>
      Effect.gen(function*() {
        yield* World.start(at.caller, World.Parent, { id: "gate:1" }, "0-wait-1")
        yield* World.start(at.caller, World.Parent, { id: "gate:2" }, "0-wait-2")
        yield* parked(at, 2)
        yield* Effect.sleep(500)
        yield* World.start(at.caller, World.LocalParent, { id: "slow:mine" }, "z")
        yield* World.until("the third running", Effect.map(row(at.caller, "z"), (it) => it !== undefined))
        yield* Effect.sleep(200)
        yield* at.restartCaller()
        yield* World.settledRow(at.caller, "z", 8_000).pipe(Effect.catchCause(() => Effect.void))
        const status = (yield* row(at.caller, "z"))?.status
        yield* releaseAll(at)
        return { status, afterRelease: (yield* World.settledRow(at.caller, "z", 20_000)).status }
      }), { engine: Lab.durableLikeBrowser, idleMs: 60_000 })
  it.each(["proxy", "patient"] as const)("%s: the waits hold both turns, the third stands still", async (design) => {
    const seen = await third(design)
    expect(seen.status).not.toBe("completed")
    expect(seen.afterRelease).toBe("completed")
  })
  it("courier: a parked run takes no turn, and the third completes", async () => {
    expect((await third("courier")).status).toBe("completed")
  })
})

describe("a cancelled parent takes its placed child with it", () => {
  const cancelled = (design: World.Design, outageMs: number) =>
    site(design, (at) =>
      Effect.gen(function*() {
        yield* World.start(at.caller, World.Parent, { id: "gate:1" }, "p")
        const [child] = yield* parked(at)
        yield* Effect.sleep(300)
        at.net.down = outageMs > 0
        yield* World.runtime(at.caller).interrupt(World.Parent, "p")
        yield* Effect.sleep(outageMs)
        at.net.down = false
        yield* World.settledRow(at.caller, "p").pipe(Effect.catchCause(() => Effect.void))
        yield* World.settledRow(at.holder, child!.id, 3_000).pipe(Effect.catchCause(() => Effect.void))
        return { parent: (yield* row(at.caller, "p"))?.status, child: (yield* row(at.holder, child!.id))?.status }
      }))
  it.each(World.designs)("%s: with the holder reachable", async (design) => {
    expect(await cancelled(design, 0)).toEqual({ parent: "cancelled", child: "cancelled" })
  })
  it("today: a cancel sent during an outage is lost and the child stays", async () => {
    expect((await cancelled("proxy", 500)).child).toBe("suspended")
  })
  it("patient: it outlasts an outage shorter than the engine's five seconds for a cancel, and no other", async () => {
    expect((await cancelled("patient", 500)).child).toBe("cancelled")
    expect((await cancelled("patient", 7_000)).child).toBe("suspended")
  })
  it.each([500, 7_000])("courier: the cancel arrives when the holder is back after %i ms", async (outageMs) => {
    expect(await cancelled("courier", outageMs)).toEqual({ parent: "cancelled", child: "cancelled" })
  })

  it("courier: cancelled before the call ever left, the holder never hears of it", () =>
    site("courier", (at) =>
      Effect.gen(function*() {
        at.net.down = true
        yield* World.start(at.caller, World.Parent, { id: "ok:1" }, "p")
        yield* World.until("the parent parked", Effect.map(row(at.caller, "p"), (it) => it?.waiting === "event"))
        yield* World.runtime(at.caller).interrupt(World.Parent, "p")
        yield* World.until("cancelled", Effect.map(row(at.caller, "p"), (it) => it?.status === "cancelled"))
        yield* Effect.sleep(400)
        at.net.down = false
        yield* Effect.sleep(800)
        expect(yield* World.rows(at.holder)).toEqual([])
      })))
})
