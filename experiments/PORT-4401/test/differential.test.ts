/**
 * A placed child should end exactly as the same child ends on this engine.
 * Every case runs four ways: unplaced, and placed under each design.
 */
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import * as World from "../src/world.ts"
import { outcome, parked, row, site } from "./support.ts"

const both = (design: World.Design, id: string) =>
  site(design, (at) =>
    Effect.gen(function*() {
      const local = yield* World.start(at.caller, World.LocalParent, { id }, "local")
      const placed = yield* World.start(at.caller, World.Parent, { id }, "placed")
      return {
        local: yield* outcome(local),
        placed: yield* outcome(placed),
        ran: at.holder.ran.get(id),
        status: [(yield* row(at.caller, "local"))?.status, (yield* row(at.caller, "placed"))?.status]
      }
    }))

describe.each(World.designs)("%s: a placed child ends as a local one", (design) => {
  it.each(["ok:1", "ok:\u{1F4E6} \"quoted\"\n", "fail:out of stock"])("%s", async (id) => {
    const seen = await both(design, id)
    expect(seen.placed).toBe(seen.local)
    expect(seen.status[1]).toBe(seen.status[0])
    expect(seen.ran).toBe(1)
  })

  it("a defect stays a defect, redacted by FlowProxyServer", async () => {
    const seen = await both(design, "die:boom")
    expect(seen.local).toContain("died")
    expect(seen.placed).toContain("died")
    expect(seen.status).toEqual(["failed", "failed"])
  })

  it("the child's own run cancelled by its operator", () =>
    site(design, (at) =>
      Effect.gen(function*() {
        const local = yield* World.start(at.caller, World.LocalParent, { id: "gate:1" }, "local")
        const placed = yield* World.start(at.caller, World.Parent, { id: "gate:1" }, "placed")
        const [remote] = yield* parked(at)
        const child = yield* World.until("a local child", Effect.map(World.rows(at.caller), (rows) =>
          rows.find((row) => row.flow === World.Local._tag && row.status === "suspended")))
        yield* World.runtime(at.caller).interrupt(World.Local, child.id)
        yield* World.runtime(at.holder).interrupt(World.Remote, remote!.id)
        expect(yield* outcome(placed)).toBe(yield* outcome(local))
      })))

  it("a failed child cancels the sibling its parent was waiting for", () =>
    site(design, (at) =>
      Effect.gen(function*() {
        const pair = yield* World.start(at.caller, World.Pair, { a: "gate:a", b: "fail:b" }, "pair")
        expect(yield* outcome(pair)).toContain("\"why\":\"fail:b\"")
        yield* World.until("the sibling cancelled", Effect.map(World.rows(at.holder), (rows) =>
          rows.length === 2 && rows.some((row) => row.status === "cancelled")))
      })))

  it("two placed children at once both reach the holder before either answers", () =>
    site(design, (at) =>
      Effect.gen(function*() {
        const pair = yield* World.start(at.caller, World.Pair, { a: "gate:a", b: "gate:b" }, "pair")
        for (const run of yield* parked(at, 2)) yield* World.release(at.holder, World.Remote, run.id, "go")
        expect(yield* outcome(pair)).toBe("ok {\"a\":\"go\",\"b\":\"go\"}")
      })))

  it("a run started without waiting for it outlives the parent's interest in it", () =>
    site(design, (at) =>
      Effect.gen(function*() {
        yield* World.on(at.caller)(
          World.Remote.execute({ id: "gate:1" }, { executionId: "loose", discard: true }) as never
        )
        expect((yield* parked(at)).map((row) => row.id)).toEqual(["loose"])
        expect(yield* World.rows(at.caller)).toEqual([])
      })))

  it("two placed children at once, with a release between them", () =>
    site(design, (at) =>
      Effect.gen(function*() {
        const pair = yield* World.start(at.caller, World.Pair, { a: "gate:a", b: "ok:b" }, "pair")
        const [remote] = yield* parked(at)
        yield* World.release(at.holder, World.Remote, remote!.id, "a released")
        expect(yield* outcome(pair)).toBe("ok {\"a\":\"a released\",\"b\":\"ok:b on holder\"}")
        expect(at.holder.ran.get("ok:b")).toBe(1)
      })))

  it("a placed action runs on the holder and answers here", () =>
    site(design, (at) =>
      Effect.gen(function*() {
        expect(yield* outcome(yield* World.start(at.caller, World.Signs, { id: "ok:doc" }, "s1"))).toBe(
          "ok \"ok:doc on holder\""
        )
        expect(yield* outcome(yield* World.start(at.caller, World.Signs, { id: "fail:doc" }, "s2"))).toContain(
          "\"why\":\"fail:doc\""
        )
        expect(at.holder.ran.get("ok:doc")).toBe(1)
      })))

  it("one execution id asked with another payload is refused by the holder's engine", () =>
    site(design, (at) =>
      Effect.gen(function*() {
        const ask = (id: string) => World.start(at.caller, World.Remote, { id }, "same-id")
        expect(yield* outcome(yield* ask("ok:1"))).toBe("ok \"ok:1 on holder\"")
        expect(yield* outcome(yield* ask("ok:1"))).toBe("ok \"ok:1 on holder\"")
        expect(yield* outcome(yield* ask("ok:2"))).toContain("ExecutionIdentityConflict")
        expect(at.holder.ran.get("ok:2")).toBeUndefined()
      })))
})

describe("moving a run between designs", () => {
  it("a run parked under the proxy is picked up by the courier on the same remote run", () =>
    site("proxy", (at) =>
      Effect.gen(function*() {
        yield* World.start(at.caller, World.Parent, { id: "gate:1" }, "moved")
        const [before] = yield* parked(at)
        yield* at.caller.close
        at.caller = yield* World.caller(`${at.dir}/caller.sqlite`, "courier", at.net.url, { sweepMs: 100 })
        yield* World.runtime(at.caller).resume(World.Parent, "moved")
        const parent = yield* World.until("the parent parked", Effect.map(row(at.caller, "moved"), (it) =>
          it?.waiting === "event" ? it : undefined), 40_000)
        expect(parent.status).toBe("suspended")
        const after = yield* parked(at)
        expect(after.map((row) => row.id)).toEqual([before!.id])
        yield* World.release(at.holder, World.Remote, before!.id)
        expect((yield* World.settledRow(at.caller, "moved")).status).toBe("completed")
      })), 60_000)
})
