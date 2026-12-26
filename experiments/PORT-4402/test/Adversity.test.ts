import type * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { spawnSync } from "node:child_process"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import type { Departure, Receipt, Service } from "../src/Handoff.ts"
import type { HandoffError } from "../src/HandoffError.ts"
import { type Host, open, parked, until } from "./fixtures/host.ts"
import * as Release from "./fixtures/release.ts"

const opened: Array<Host> = []
const start = (directory: string, name: string, stepMs = 5) => {
  const host = open({ directory, name, stepMs })
  opened.push(host)
  return host
}
afterEach(async () => {
  await Promise.all(opened.splice(0).map((host) => host.close()))
})
const fresh = () => mkdtempSync(join(process.env["HANDOFF_TMP"] ?? tmpdir(), "handoff-"))
const interrupted = (exit: Exit.Exit<unknown, unknown>) => Exit.isFailure(exit) && JSON.stringify(exit).includes("Interrupt")
const once = { gather: 1, draft: 1, review: 1, announce: 1, publish: 1, summary: 1 }

/** Runs one operation in its own process and lets it die at `killAt`. */
const killed = (host: Host, killAt: string, operation: "depart" | "adopt", to: string, file: string, within = 5000) => {
  const result = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", fileURLToPath(new URL("fixtures/mover.ts", import.meta.url)), JSON.stringify(host.site), killAt, operation, to, file, String(within)], { encoding: "utf8" })
  if (result.signal !== "SIGKILL") throw new Error(`expected a kill at ${killAt}: ${result.stderr}`)
}

describe("the mover is killed with SIGKILL", () => {
  it.each([
    { point: "depart:before-commit", then: "the run never left", departed: false },
    { point: "depart:after-commit", then: "the capsule is exported again", departed: true },
    { point: "adopt:rows-written", then: "nothing arrived", departed: true },
    { point: "adopt:after-commit", then: "it arrived, and the repeat says so", departed: true }
  ])("at $point: $then", async ({ point, departed }) => {
    const directory = fresh()
    const [laptop, cloud] = [start(directory, "laptop"), start(directory, "cloud")]
    const to = await cloud.move((handoff) => handoff.address)
    const file = `${directory}/capsule.json`
    void laptop.execute(Release.Gated, "run")
    await parked(laptop, "run")
    if (point.startsWith("depart")) killed(laptop, point, "depart", to, file)
    else {
      writeFileSync(file, (await laptop.move((handoff) => handoff.depart({ runId: "run", to }))).capsule)
      killed(cloud, point, "adopt", to, file)
    }
    expect(await laptop.holds("run")).toBe(!departed)
    expect(await cloud.holds("run")).toBe(point === "adopt:after-commit")
    // Whoever resumes needs no memory of what happened: ask the origin, then send.
    const sent = await laptop.move((handoff) => departed ? handoff.export("run") : handoff.depart({ runId: "run", to }))
    expect(await cloud.move((handoff) => handoff.adopt(sent.capsule))).toMatchObject({ fresh: point !== "adopt:after-commit" })
    await cloud.approve(Release.Gated, "run")
    expect(Exit.isSuccess(await cloud.execute(Release.Gated, "run"))).toBe(true)
    expect(Release.bodies(`${directory}/effects.log`)).toEqual(once)
  })

  it("while it waits for a step: the engine finishes the run at home by itself", async () => {
    const directory = fresh()
    const [laptop, cloud] = [start(directory, "laptop", 700), start(directory, "cloud")]
    const to = await cloud.move((handoff) => handoff.address)
    void laptop.execute(Release.Release, "run")
    await until("the first step", () => Release.bodies(`${directory}/effects.log`)["gather"] === 1)
    killed(laptop, "depart:asked", "depart", to, `${directory}/capsule.json`, 1000)
    await until("the run to finish", async () =>
      (await laptop.query("SELECT 1 FROM flows_runs WHERE run_id = 'run' AND status = 'completed'")).length === 1, 50_000)
    expect(Release.bodies(`${directory}/effects.log`)).toEqual(once)
  })
})

/** mulberry32, so a failing sequence can be named and replayed. */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

/**
 * Three hosts, one run, and any order of moves, repeats, refusals and work.
 * Work is attempted on any host that ever had the run, whether or not it still
 * does. (On one that never had it, executing the id would start a new run, as
 * it does today.)
 */
const wander = async (seed: number, options: { readonly fenced: boolean }) => {
  const next = random(seed)
  const pick = <A>(values: ReadonlyArray<A>): A => values[Math.floor(next() * values.length)]!
  const directory = fresh()
  const hosts = ["a", "b", "c"].map((name) => start(directory, name, 1))
  const addresses = await Promise.all(hosts.map((host) => host.move((handoff) => handoff.address)))
  if (!options.fenced) {
    for (const host of hosts) {
      const triggers = await host.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%_moved_%'")
      for (const { name } of triggers) await host.query(`DROP TRIGGER ${name}`)
    }
  }
  const file = `${directory}/effects.log`
  void hosts[0]!.execute(Release.Relay, "run")
  await parked(hosts[0]!, "run")
  const sent: Array<Departure> = []
  const declined: Array<Receipt> = []
  const count = { moved: 0, repeated: 0, refused: 0, worked: 0, strayed: 0, idle: 0, holders: 1 }
  const holders = () => Promise.all(hosts.map((host) => host.holds("run")))
  const attempt = <A>(host: Host, use: (moves: Service) => Effect.Effect<A, HandoffError>) =>
    host.move(use).catch(() => void count.refused++)

  const work = async (host: Host) => {
    const done = Object.keys(Release.bodies(file)).length
    const leg = Release.legs[done]
    if (leg === undefined || (await host.query("SELECT 1 FROM flows_runs WHERE run_id = 'run'")).length === 0) return
    const held = await host.holds("run")
    await host.approve(Release.Relay, "run", leg)
    const settled = host.execute(Release.Relay, "run")
    const ran = () => Object.keys(Release.bodies(file)).length > done
    await Promise.race([until("the leg", ran, 2000).catch(() => {}), settled.then(() => {})])
    if (!ran()) return void count.idle++
    if (held) count.worked++
    else count.strayed++
    await Promise.race([settled, parked(host, "run")])
  }
  const depart = async (from: Host, to: string) => {
    const left = await attempt(from, (moves) => moves.depart({ runId: "run", to, within: 200 }))
    if (left !== undefined) sent.push(left)
  }
  const deliver = async (host: Host, capsule: string) => {
    const answer = await attempt(host, (moves) => moves.adopt(capsule))
    if (answer?.state === "declined") declined.push(answer)
    else if (answer !== undefined) count[answer.fresh ? "moved" : "repeated"]++
  }
  const reclaim = (host: Host, receipt: Receipt) => attempt(host, (moves) => moves.reclaim(receipt))
  const anything = [
    () => work(pick(hosts)),
    () => depart(pick(hosts), pick(addresses)),
    async () => { if (sent.length > 0) await deliver(pick(hosts), pick(sent).capsule) },
    async () => {
      if (sent.length === 0) return
      const answer = await attempt(pick(hosts), (moves) => moves.decline(pick(sent).capsule))
      if (answer?.state === "declined") declined.push(answer)
    },
    async () => { if (declined.length > 0) await reclaim(pick(hosts), pick(declined)) }
  ]
  /** The step that makes progress from here, so that moves complete between the accidents. */
  const forward = async () => {
    const at = (await holders()).indexOf(true)
    if (at >= 0) return next() < 0.3 ? work(hosts[at]!) : depart(hosts[at]!, addresses[(at + 1 + Math.floor(next() * 2)) % 3]!)
    const last = sent.at(-1)!
    const no = declined.find((receipt) => receipt.digest === last.digest)
    if (no === undefined) await deliver(hosts[addresses.indexOf(JSON.parse(last.capsule).to)]!, last.capsule)
    else for (const host of hosts) await reclaim(host, no)
  }
  const steps = 30
  for (let step = 0; step < steps; step++) {
    await (next() < 0.4 ? forward() : pick(anything)())
    count.holders = Math.max(count.holders, (await holders()).filter(Boolean).length)
  }
  return { count, hosts, holders, forward, work, bodies: () => Release.bodies(file) }
}

const seeds = Array.from({ length: Number(process.env["HANDOFF_SEEDS"] ?? 6) }, (_, index) => index + 1)

describe("any order of moves, repeats, refusals and work", () => {
  it.each(seeds)("keeps one holder and loses nothing (seed %i)", async (seed) => {
    const { count, hosts, holders, forward, work, bodies } = await wander(seed, { fenced: true })
    if (process.env["HANDOFF_COUNTS"]) console.log(seed, JSON.stringify(count))
    expect(count).toMatchObject({ holders: 1, strayed: 0 })
    // Whatever state that left, carrying on finishes the run.
    for (let round = 0; Object.keys(bodies()).length < 4 && round < 12; round++) {
      const at = (await holders()).indexOf(true)
      await (at >= 0 ? work(hosts[at]!) : forward())
    }
    expect(bodies()).toEqual({ "leg-1": 1, "leg-2": 1, "leg-3": 1, "leg-4": 1 })
  })

  it.each(seeds)("bounces a working run between hosts without repeating or cutting a step (seed %i)", async (seed) => {
    const next = random(seed)
    const directory = fresh()
    const hosts = [start(directory, "a", 40), start(directory, "b", 40)]
    const addresses = await Promise.all(hosts.map((host) => host.move((handoff) => handoff.address)))
    const bodies = () => Release.bodies(`${directory}/effects.log`)
    let [at, hops, cut] = [0, 0, 0]
    void hosts[0]!.execute(Release.Listening, "run")
    await until("the first step", () => bodies()["gather"] === 1)
    while (bodies()["summary"] === undefined && hops < 12) {
      await new Promise((resolve) => setTimeout(resolve, next() * 150))
      const left = await hosts[at]!.move((handoff) => handoff.depart({ runId: "run", to: addresses[1 - at]! }))
      at = 1 - at
      hops++
      cut += left.interrupted
      await hosts[at]!.move((handoff) => handoff.adopt(left.capsule))
      void hosts[at]!.execute(Release.Listening, "run")
    }
    await hosts[at]!.approve(Release.Listening, "run")
    // A run that comes home within milliseconds can meet the engine still ending its last
    // drive of it. The caller then sees an interrupt, and the engine's own sweep goes on.
    const ended = hosts[at]!.execute(Release.Listening, "run")
    await until("the run to finish", async () =>
      (await hosts[at]!.query("SELECT 1 FROM flows_runs WHERE run_id = 'run' AND status = 'completed'")).length === 1, 50_000)
    const exit = await ended
    expect(Exit.isSuccess(exit) || interrupted(exit)).toBe(true)
    if (process.env["HANDOFF_COUNTS"]) console.log(`bounce ${seed} hops ${hops}`)
    expect({ cut, bodies: bodies() }).toEqual({ cut: 0, bodies: once })
  })

  it("negative control: without the fence the same sequences run a step the run had left", async () => {
    let strayed = 0
    for (const seed of seeds) {
      strayed += (await wander(seed, { fenced: false })).count.strayed
      if (strayed > 0) break
    }
    expect(strayed).toBeGreaterThan(0)
  }, 120_000)
})
