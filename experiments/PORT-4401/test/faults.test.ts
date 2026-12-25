/** Many faults in one life: a seeded sequence in process, then real SIGKILLs. */
import { Effect } from "effect"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import * as Lab from "../src/lab.ts"
import { launch } from "../src/process.ts"
import * as World from "../src/world.ts"
import { fast, row, site } from "./support.ts"

/** Mulberry32: a small seeded generator, so a failing sequence can be replayed. */
const seeded = (seed: number) => () => {
  seed = (seed + 0x6D2B79F5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
}
const kinds = ["ok", "gate", "fail"] as const
const expected = { ok: "completed", gate: "completed", fail: "failed" }

/** Up to 24 random events, then a healthy network: how every parent should have ended, and did. */
const life = (design: World.Design, seed: number, patienceMs = 25_000) =>
  site(design, (at) =>
    Effect.gen(function*() {
      const random = seeded(seed)
      const pick = (n: number) => Math.floor(random() * n)
      const should = new Map<string, string>()
      const release = Effect.gen(function*() {
        for (const row of yield* World.rows(at.holder)) {
          if (row.waiting === "event" && row.status === "suspended") {
            yield* World.release(at.holder, World.Remote, row.id)
          }
        }
      })
      const events: ReadonlyArray<Effect.Effect<unknown, unknown>> = [
        Effect.sync(() => at.net.down = !at.net.down),
        Effect.sync(() => at.net.lose = 1 + pick(3)),
        Effect.suspend(() => at.restartCaller()),
        Effect.suspend(() => at.restartHolder()),
        release
      ]
      for (let step = 0; step < 24; step++) {
        const kind = kinds[pick(3)]!
        const event = events[pick(8)]
        if (event !== undefined) yield* event
        else {
          yield* World.start(at.caller, World.Parent, { id: `${kind}:${step}` }, `p${step}`)
          should.set(`p${step}`, expected[kind])
          yield* World.until("the run recorded", Effect.map(row(at.caller, `p${step}`), (it) => it !== undefined))
        }
        yield* Effect.sleep(pick(120))
      }
      at.net.down = false
      const ended = Effect.gen(function*() {
        yield* release
        const rows = yield* World.rows(at.caller)
        return rows.every((row) => ["completed", "failed"].includes(row.status)) && rows
      })
      yield* World.until("every parent settled", ended, patienceMs).pipe(Effect.catchCause(() => Effect.void))
      return {
        should,
        did: new Map((yield* World.rows(at.caller)).map((row) => [row.id, row.status])),
        remoteRuns: (yield* World.rows(at.holder)).length
      }
    }))

describe("a random life of outages, lost answers and restarts", () => {
  // SEEDS=7,8,9 runs others.
  const seeds = process.env["SEEDS"]?.split(",").map(Number) ?? [1, 2, 3, 4, 5, 6]
  it.each(seeds)("courier, seed %i: every parent ends as it should, on one remote run each", async (seed) => {
    const { did, remoteRuns, should } = await life("courier", seed)
    expect(did).toEqual(should)
    expect(remoteRuns).toBe(should.size)
  }, 60_000)
  it("today: the same life ends parents that should have completed", async () => {
    const { did, should } = await life("proxy", 1, 5_000)
    expect([...should].filter(([id, status]) => status === "completed" && did.get(id) === "failed")).not.toEqual([])
  }, 60_000)
})

describe("both processes are killed again and again", () => {
  const alive = async (design: World.Design) => {
    const dir = mkdtempSync(join(tmpdir(), "courier-kill-"))
    const files = { caller: join(dir, "caller.sqlite"), holder: join(dir, "holder.sqlite") }
    let holder = await launch("holder", files.holder, "0")
    const net = await Lab.front(holder.port, 5_000)
    const call = () => launch("caller", files.caller, design, net.url, JSON.stringify(fast))
    let caller = await call()
    for (let round = 0; round < 3; round++) {
      await caller.ask({ do: "start", flow: "Parent", payload: { id: `ok:${round}` }, id: `ok-${round}` })
      await caller.ask({ do: "start", flow: "Parent", payload: { id: `gate:${round}` }, id: `gate-${round}` })
      // From "the row is not there yet" to "the answer is on its way back".
      await new Promise((resolve) => setTimeout(resolve, 60 + round * 90))
      await caller.kill()
      caller = await call()
      await holder.kill()
      holder = await launch("holder", files.holder, "0")
      net.target = holder.port
    }
    const deadline = Date.now() + 90_000
    while (true) {
      const remote: ReadonlyArray<World.Row> = await holder.ask({ do: "rows" })
      for (const row of remote) {
        if (row.status === "suspended" && row.waiting === "event") {
          await holder.ask({ do: "release", flow: "Remote", id: row.id })
        }
      }
      const rows: ReadonlyArray<World.Row> = await caller.ask({ do: "rows" })
      if (rows.every((row) => row.status === "completed" || row.status === "failed") || Date.now() > deadline) {
        await Promise.all([caller.kill(), holder.kill(), net.close()])
        return { rows, remote: await remote }
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  it("courier: every recorded parent completes on one remote run", async () => {
    const { remote, rows } = await alive("courier")
    expect(rows.length).toBeGreaterThanOrEqual(3)
    expect(rows.map((row) => row.status)).toEqual(rows.map(() => "completed"))
    expect(remote.length).toBe(rows.length)
    expect(new Set(remote.map((row) => row.id)).size).toBe(remote.length)
  }, 150_000)
})

describe("the checks above can fail", () => {
  it("a link that drops one settlement leaves exactly its parent waiting", () =>
    Effect.runPromise(
      Effect.gen(function*() {
        const { broken, holder } = yield* tampered((settled) => settled.slice(1))
        yield* World.start(broken, World.Parent, { id: "ok:1" }, "p")
        yield* World.until("the child done", Effect.map(World.rows(holder), (rows) => rows[0]?.status === "completed"))
        yield* Effect.sleep(1_000)
        const [parent] = yield* World.rows(broken)
        expect(parent).toMatchObject({ status: "suspended", waiting: "event" })
        yield* broken.close
        yield* holder.close
      }).pipe(Effect.provide(Lab.quiet)) as Effect.Effect<void>
    ))
  it("a link that swaps the answer is caught by the differential comparison", () =>
    Effect.runPromise(
      Effect.gen(function*() {
        const { broken, holder } = yield* tampered((settled) =>
          settled.map((done) => ({ ...done, exit: done.exit.replace("holder", "nobody") })))
        const started = yield* World.start(broken, World.Parent, { id: "ok:1" }, "p")
        const exit = yield* World.until("an exit", Effect.sync(() => World.peek(started)))
        expect(World.say(exit)).toBe("ok \"parent saw ok:1 on nobody\"")
        yield* broken.close
        yield* holder.close
      }).pipe(Effect.provide(Lab.quiet)) as Effect.Effect<void>
    ))

  type Settled = ReadonlyArray<{ readonly key: string; readonly seq: number; readonly exit: string }>
  /** A courier whose link hands on something other than what the holder said. */
  const tampered = (change: (settled: Settled) => Settled) =>
    Effect.gen(function*() {
      const dir = mkdtempSync(join(tmpdir(), "courier-broken-"))
      const holder = yield* World.holder(join(dir, "holder.sqlite"))
      const direct = Lab.connectTo(`http://127.0.0.1:${holder.port}/`)
      const broken = yield* World.callerOver(join(dir, "caller.sqlite"), {
        holder: (group) =>
          Effect.map(direct(group), (client: any) =>
            "Courier/Receive" in client
              ? {
                ...client,
                "Courier/Receive": (request: object) =>
                  Effect.map(client["Courier/Receive"](request), (got: any) => ({
                    ...got,
                    settled: change(got.settled)
                  }))
              }
              : client) as never
      })
      return { broken, holder }
    })
})
