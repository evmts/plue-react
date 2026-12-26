import * as Exit from "effect/Exit"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { type Host, open, parked, type Site, until } from "./fixtures/host.ts"
import * as Release from "./fixtures/release.ts"

const opened: Array<Host> = []
const start = (site: Site) => {
  const host = open(site)
  opened.push(host)
  return host
}
afterEach(async () => {
  await Promise.all(opened.splice(0).map((host) => host.close()))
})

const once = { gather: 1, draft: 1, review: 1, announce: 1, publish: 1, summary: 1 }
const fresh = () => mkdtempSync(join(process.env["HANDOFF_TMP"] ?? tmpdir(), "handoff-"))

/** Two hosts that share no storage, and the log of what their steps did to the world. */
const pair = async (options: Partial<Site> = {}) => {
  const directory = fresh()
  const laptop = start({ directory, name: "laptop", ...options })
  const cloud = start({ ...options, directory, name: "cloud" })
  await laptop.query("SELECT 1")
  const to = await cloud.move((handoff) => handoff.address)
  const file = `${directory}/effects.log`
  return { laptop, cloud, to, bodies: () => Release.bodies(file), where: () => Release.effectsOf(file).filter((line) => line.phase === "begin").map((line) => `${line.host}:${line.step}`) }
}
const interrupted = (exit: Exit.Exit<unknown, unknown>) => Exit.isFailure(exit) && JSON.stringify(exit).includes("Interrupt")

describe("a run moves while it works", () => {
  it("stops at the step boundary and finishes on the other host, each step having run once", async () => {
    const { laptop, cloud, to, bodies, where } = await pair({ stepMs: 80 })
    const caller = laptop.execute(Release.Release, "run")
    await until("the second step", () => bodies()["draft"] === 1)
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to, label: "cloud" }))
    expect(left).toMatchObject({ hop: 1, runs: 1, interrupted: 0 })
    expect(interrupted(await caller)).toBe(true)
    expect(bodies()).toEqual({ gather: 1, draft: 1 })

    expect(await cloud.move((handoff) => handoff.adopt(left.capsule, { digest: left.digest })))
      .toMatchObject({ state: "adopted", hop: 1, fresh: true })
    const exit = await cloud.execute(Release.Release, "run")
    expect(Exit.isSuccess(exit)).toBe(true)
    expect(bodies()).toEqual(once)
    expect(where()).toEqual(["laptop:gather", "laptop:draft", "cloud:review", "cloud:announce", "cloud:publish", "cloud:summary"])
    // The new host shows the whole history; the old one shows where the run went.
    const steps = (await cloud.inspect("run")).steps.filter((step) => step.action !== null && step.kind === "ActionCall")
    expect(new Set(steps.map((step) => step.nodeId)).size).toBe(6)
    expect(steps.every((step) => step.status === "completed")).toBe(true)
    expect((await laptop.inspect("run")).run.waiting).toMatchObject({ reason: "moved" })
  })

  it("goes on at the destination by itself, where an engine is already running", async () => {
    const { laptop, cloud, to, bodies } = await pair({ stepMs: 80 })
    void laptop.execute(Release.Release, "run")
    await until("the second step", () => bodies()["draft"] === 1)
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    await cloud.move((handoff) => handoff.adopt(left.capsule))
    await until("the run to finish", async () =>
      (await cloud.query("SELECT 1 FROM flows_runs WHERE run_id = 'run' AND status = 'completed'")).length === 1, 50_000)
    expect(bodies()).toEqual(once)
  })

  it("ends with the rows an unmoved run ends with", async () => {
    const { laptop, cloud, to } = await pair({ stepMs: 30, token: "same" })
    const control = start({ directory: fresh(), name: "control", stepMs: 5, token: "same" })
    void laptop.execute(Release.Gated, "run")
    await parked(laptop, "run")
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    await cloud.move((handoff) => handoff.adopt(left.capsule))
    void control.execute(Release.Gated, "run")
    await parked(control, "run")
    const ends = await Promise.all([cloud, control].map(async (host) => {
      await host.approve(Release.Gated, "run")
      const exit = await host.execute(Release.Gated, "run")
      return {
        exit: JSON.stringify(exit),
        run: await host.query("SELECT status, json_extract(state_json, '$.result') AS result FROM flows_runs"),
        steps: await host.query("SELECT step_key_digest, attempt, state, outcome_json FROM flows_attempts ORDER BY step_key_digest, attempt"),
        waits: await host.query("SELECT flow_name, deferred_name, exit_json FROM flows_deferred_completions")
      }
    }))
    expect(ends[0]).toEqual(ends[1])
    expect(ends[0]!.exit).toContain("Success")
    expect(ends[0]!.steps.length).toBeGreaterThanOrEqual(6)
  })

  it("is refused without harm when a step outlasts the wait, or moves as a crash when asked", async () => {
    const { laptop, cloud, to, bodies } = await pair({ stepMs: 600 })
    const caller = laptop.execute(Release.Release, "run")
    await until("the first step", () => bodies()["gather"] === 1)
    expect(await laptop.refused((handoff) => handoff.depart({ runId: "run", to, within: 50 }))).toBe("busy")
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to, within: 0, whenBusy: "interrupt" }))
    expect(left.interrupted).toBe(1)
    await cloud.move((handoff) => handoff.adopt(left.capsule))
    expect(Exit.isSuccess(await cloud.execute(Release.Release, "run"))).toBe(true)
    expect(interrupted(await caller)).toBe(true)
    expect(bodies()).toEqual({ ...once, gather: 2 })
  })

  it("does not take an open wait for work, nor work for a wait: an agent that listens while it works moves twice", async () => {
    const { laptop, cloud, to, bodies, where } = await pair({ stepMs: 80 })
    const caller = laptop.execute(Release.Listening, "run")
    await until("the second step", () => bodies()["draft"] === 1)
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    expect(left.interrupted).toBe(0)
    expect(bodies()).toEqual({ gather: 1, draft: 1 })
    expect(interrupted(await caller)).toBe(true)
    await cloud.move((handoff) => handoff.adopt(left.capsule))
    // The second host journals the plan again, so its waits are on record twice.
    void cloud.execute(Release.Listening, "run")
    await until("the third step", () => bodies()["review"] === 1)
    const home = await laptop.move((handoff) => handoff.address)
    const back = await cloud.move((handoff) => handoff.depart({ runId: "run", to: home }))
    expect(back.interrupted).toBe(0)
    expect(bodies()).toEqual({ gather: 1, draft: 1, review: 1 })
    await laptop.move((handoff) => handoff.adopt(back.capsule))
    await laptop.approve(Release.Listening, "run")
    expect(Exit.isSuccess(await laptop.execute(Release.Listening, "run"))).toBe(true)
    expect(bodies()).toEqual(once)
    expect(where()).toEqual(["laptop:gather", "laptop:draft", "cloud:review", "laptop:announce", "laptop:publish", "laptop:summary"])
  })

  it("moves a parent whose child is at work", async () => {
    const { laptop, cloud, to, bodies } = await pair({ stepMs: 80 })
    void laptop.execute(Release.Parent, "run")
    await until("the child's second step", () => bodies()["draft"] === 1)
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    expect(left).toMatchObject({ runs: 2, interrupted: 0 })
    expect(bodies()).toEqual({ gather: 1, draft: 1 })
    await cloud.move((handoff) => handoff.adopt(left.capsule))
    void cloud.execute(Release.Parent, "run")
    const [child] = await cloud.query<{ child_id: string }>("SELECT child_id FROM flows_run_parents WHERE parent_id = 'run'")
    await cloud.approve(Release.Gated, child!.child_id)
    expect(Exit.isSuccess(await cloud.execute(Release.Parent, "run"))).toBe(true)
    expect(bodies()).toEqual(once)
  })

  it("leaves between the slices of a run whose lanes always overlap", async () => {
    const { laptop, cloud, to, bodies, where } = await pair({ stepMs: 100 })
    expect(await laptop.slice(Release.Lanes, "run", 120)).toMatchObject({ _tag: "Yielded" })
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    await cloud.move((handoff) => handoff.adopt(left.capsule))
    expect(Exit.isSuccess(await cloud.execute(Release.Lanes, "run"))).toBe(true)
    expect(Object.values(bodies())).toEqual([1, 1, 1, 1, 1, 1])
    expect(new Set(where().map((line) => line.split(":")[0]))).toEqual(new Set(["laptop", "cloud"]))
  })

  it("never interrupts a step whose repeat could duplicate an irreversible effect", async () => {
    const { laptop, to, bodies } = await pair({ stepMs: 250 })
    const caller = laptop.execute(Release.Release, "run")
    await until("the announcement", () => bodies()["announce"] === 1)
    expect(await laptop.refused((handoff) => handoff.depart({ runId: "run", to, within: 0, whenBusy: "interrupt" }))).toBe("busy")
    expect(Exit.isSuccess(await caller)).toBe(true)
    expect(bodies()).toEqual(once)
  })
})

describe("a run moves while it waits", () => {
  it("takes its approval on the new host and refuses a late one on the old", async () => {
    const { laptop, cloud, to, bodies, where } = await pair()
    void laptop.execute(Release.Gated, "run")
    await parked(laptop, "run")
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    await cloud.move((handoff) => handoff.adopt(left.capsule))
    expect(JSON.stringify(await laptop.approve(Release.Gated, "run"))).toContain("Failure")
    expect(await laptop.query("SELECT * FROM flows_deferred_completions")).toEqual([])
    expect(Exit.isSuccess(await cloud.approve(Release.Gated, "run"))).toBe(true)
    expect(Exit.isSuccess(await cloud.execute(Release.Gated, "run"))).toBe(true)
    expect(bodies()).toEqual(once)
    expect(where().slice(-2)).toEqual(["cloud:publish", "cloud:summary"])
  })

  it("keeps a timer's deadline", async () => {
    const { laptop, cloud, to, bodies } = await pair()
    void laptop.execute(Release.Timed, "run")
    await parked(laptop, "run", "timer")
    const due = await laptop.query("SELECT due_at_ms FROM flows_clock_deadlines")
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    await cloud.move((handoff) => handoff.adopt(left.capsule))
    expect(await cloud.query("SELECT due_at_ms FROM flows_clock_deadlines")).toEqual(due)
    expect(Exit.isSuccess(await cloud.execute(Release.Timed, "run"))).toBe(true)
    expect(Date.now()).toBeGreaterThanOrEqual(Number((due[0] as { due_at_ms: number }).due_at_ms))
    expect(bodies()).toEqual(once)
  })

  it("brings its child runs, and refuses to move a child alone", async () => {
    const { laptop, cloud, to, bodies } = await pair()
    void laptop.execute(Release.Parent, "run")
    await parked(laptop, "run")
    const [child] = await laptop.query<{ child_id: string }>("SELECT child_id FROM flows_run_parents WHERE parent_id = 'run'")
    expect(await laptop.refused((handoff) => handoff.depart({ runId: child!.child_id, to }))).toBe("not_root")
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    expect(left.runs).toBe(2)
    await cloud.move((handoff) => handoff.adopt(left.capsule))
    await cloud.approve(Release.Gated, child!.child_id)
    expect(Exit.isSuccess(await cloud.execute(Release.Parent, "run"))).toBe(true)
    expect(bodies()).toEqual(once)
  })

  it("brings the files its finished steps wrote", async () => {
    const { laptop, cloud, to, bodies } = await pair()
    void laptop.execute(Release.Packaged, "run")
    await parked(laptop, "run")
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    expect(left.bytes).toBeGreaterThan(Release.bundleBytes)
    await cloud.move((handoff) => handoff.adopt(left.capsule))
    await cloud.approve(Release.Packaged, "run")
    expect(JSON.stringify(await cloud.execute(Release.Packaged, "run"))).toContain(`upload:${Release.bundleBytes}`)
    expect(bodies()).toEqual({ bundle: 1, upload: 1 })
  })

  it("comes home with the work done elsewhere", async () => {
    const { laptop, cloud, to, where } = await pair()
    void laptop.execute(Release.Gated, "run")
    await parked(laptop, "run")
    const out = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    await cloud.move((handoff) => handoff.adopt(out.capsule))
    await cloud.approve(Release.Gated, "run")
    const back = await cloud.move((handoff) => handoff.address).then(() => laptop.move((handoff) => handoff.address))
    const home = await cloud.move((handoff) => handoff.depart({ runId: "run", to: back }))
    expect(home.hop).toBe(2)
    expect(await laptop.move((handoff) => handoff.adopt(home.capsule))).toMatchObject({ hop: 2, fresh: true })
    // The first hop's capsule is history on both sides now.
    expect(await cloud.refused((handoff) => handoff.adopt(out.capsule))).toBe("stale")
    expect(Exit.isSuccess(await laptop.execute(Release.Gated, "run"))).toBe(true)
    expect(where().slice(-2)).toEqual(["laptop:publish", "laptop:summary"])
  })
})

const postgres = process.env["HANDOFF_POSTGRES_URL"]
describe.skipIf(postgres === undefined)("between SQLite and PostgreSQL", () => {
  it("moves out, works there, stops at a step boundary there, and comes back", async () => {
    const { laptop, bodies, where } = await pair()
    const site = { directory: laptop.site.directory, name: "postgres", filename: `${postgres}?schema=handoff_${Date.now()}` }
    // One client at a time, so a single-session embedded server is enough to run this.
    const alone = async <A>(use: (cloud: Host) => Promise<A>, options?: { readonly engine: boolean }) => {
      const cloud = open(site, options)
      return use(cloud).finally(cloud.close)
    }
    const quietly = { engine: false }
    const go = async (host: Host, name: string) => {
      await host.approve(Release.Relay, "run", name)
      return host.execute(Release.Relay, "run")
    }
    const reaches = (name: string) => until(name, () => Release.effectsOf(`${site.directory}/effects.log`).some((line) => line.step === name && line.phase === "end"))
    await alone((cloud) => cloud.approve(Release.Relay, "nothing-yet"))
    const there = await alone((cloud) => cloud.move((handoff) => handoff.address), quietly)
    void laptop.execute(Release.Relay, "run")
    await parked(laptop, "run")
    void go(laptop, "leg-1")
    await reaches("leg-1")
    const out = await laptop.move((handoff) => handoff.depart({ runId: "run", to: there }))
    await alone(async (cloud) => {
      await cloud.move((handoff) => handoff.adopt(out.capsule))
      await cloud.query(`INSERT INTO flows_run_departing VALUES ('run', ${Date.now() + 600_000})`)
    }, quietly)
    // Asked to leave, the engine there starts no step; once the request is withdrawn it goes on.
    expect(interrupted(await alone((cloud) => go(cloud, "leg-2")))).toBe(true)
    expect(bodies()).toEqual({ "leg-1": 1 })
    await alone((cloud) => cloud.query("DELETE FROM flows_run_departing"), quietly)
    await alone(async (cloud) => {
      void cloud.execute(Release.Relay, "run")
      await reaches("leg-2")
      await new Promise((resolve) => setTimeout(resolve, 1500))
    })
    const here = await laptop.move((handoff) => handoff.address)
    const back = await alone((cloud) => cloud.move((handoff) => handoff.depart({ runId: "run", to: here })), quietly)
    await laptop.move((handoff) => handoff.adopt(back.capsule))
    void go(laptop, "leg-3")
    await reaches("leg-3")
    expect(Exit.isSuccess(await go(laptop, "leg-4"))).toBe(true)
    expect(where()).toEqual(["laptop:leg-1", "postgres:leg-2", "laptop:leg-3", "laptop:leg-4"])
  })
})

describe("messages get lost, repeated and reordered", () => {
  it("adopts a repeated capsule once and re-exports a lost one byte for byte", async () => {
    const { laptop, cloud, to, bodies } = await pair()
    void laptop.execute(Release.Gated, "run")
    await parked(laptop, "run")
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    expect(await laptop.refused((handoff) => handoff.depart({ runId: "run", to }))).toBe("wrong_state")
    const again = await laptop.move((handoff) => handoff.export("run"))
    expect(again.capsule).toBe(left.capsule)
    const answers = await Promise.all([left, again, left].map((sent) => cloud.move((handoff) => handoff.adopt(sent.capsule))))
    expect(answers.filter((answer) => answer.fresh)).toHaveLength(1)
    await cloud.approve(Release.Gated, "run")
    await cloud.execute(Release.Gated, "run")
    expect(await cloud.move((handoff) => handoff.adopt(left.capsule))).toMatchObject({ state: "adopted", fresh: false })
    expect(bodies()).toEqual(once)
  })

  it("lets the destination decline, after which only the origin can have the run", async () => {
    const { laptop, cloud, to, bodies, where } = await pair()
    void laptop.execute(Release.Gated, "run")
    await parked(laptop, "run")
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    const no = await cloud.move((handoff) => handoff.decline(left.capsule))
    expect(await cloud.move((handoff) => handoff.adopt(left.capsule))).toMatchObject({ state: "declined", fresh: false })
    expect(await laptop.refused((handoff) => handoff.reclaim({ ...no, state: "adopted" }))).toBe("wrong_state")
    await laptop.move((handoff) => handoff.reclaim(no))
    await laptop.approve(Release.Gated, "run")
    expect(Exit.isSuccess(await laptop.execute(Release.Gated, "run"))).toBe(true)
    expect(bodies()).toEqual(once)
    expect(where().slice(-1)).toEqual(["laptop:summary"])
  })

  it("refuses a capsule that is damaged, foreign, sent elsewhere, or about a run it already has", async () => {
    const { laptop, cloud, to } = await pair()
    void laptop.execute(Release.Gated, "run")
    await parked(laptop, "run")
    const left = await laptop.move((handoff) => handoff.depart({ runId: "run", to }))
    const damaged = left.capsule.replace("announce", "announcE")
    const adopt = (text: string, digest?: string) => cloud.refused((handoff) => handoff.adopt(text, { digest }))
    expect(await adopt(damaged, left.digest)).toBe("invalid_capsule")
    expect(await adopt(left.capsule.slice(0, -40))).toBe("invalid_capsule")
    const capsule = JSON.parse(left.capsule)
    const events = capsule.tables.find((table: { name: string }) => table.name === "flows_journal_events")
    events.rows[0][events.columns.indexOf("run_id")] = "someone-else"
    expect(await adopt(JSON.stringify(capsule))).toBe("invalid_capsule")
    expect(await adopt(JSON.stringify({ ...JSON.parse(left.capsule), to: "elsewhere" }))).toBe("wrong_destination")
    expect(await laptop.refused((handoff) => handoff.adopt(left.capsule))).toBe("wrong_destination")
    void cloud.execute(Release.Gated, "run")
    await parked(cloud, "run")
    expect(await adopt(left.capsule)).toBe("run_exists")
    expect(await laptop.refused((handoff) => handoff.depart({ runId: "nobody", to }))).toBe("not_found")
  })

  it("refuses what a capsule cannot carry, and leaves the run working", async () => {
    const { laptop, to, bodies } = await pair()
    void laptop.execute(Release.Migrated, "compensable")
    await parked(laptop, "compensable")
    expect(await laptop.refused((handoff) => handoff.depart({ runId: "compensable", to }))).toBe("workspace_bound")
    await laptop.approve(Release.Migrated, "compensable")
    expect(Exit.isSuccess(await laptop.execute(Release.Migrated, "compensable"))).toBe(true)
    expect(bodies()).toEqual({ migrate: 1, publish: 1, summary: 1 })
    void laptop.execute(Release.Gated, "extended")
    await parked(laptop, "extended")
    await laptop.query("CREATE TABLE flows_future_feature (run_id TEXT)")
    await laptop.query("INSERT INTO flows_future_feature VALUES ('extended')")
    expect(await laptop.refused((handoff) => handoff.depart({ runId: "extended", to }))).toBe("unsupported_state")
  })
})

describe("the host that was left", () => {
  it("cannot resume the run, even from an engine that knows nothing of the move", async () => {
    const { laptop, to, bodies } = await pair()
    void laptop.execute(Release.Gated, "run")
    await parked(laptop, "run")
    const frozen = () => laptop.query("SELECT * FROM flows_attempts UNION ALL SELECT * FROM flows_attempts")
    await laptop.move((handoff) => handoff.depart({ runId: "run", to, label: "cloud" }))
    const before = await frozen()
    const late = start({ directory: laptop.site.directory, name: "laptop" })
    const exits = await Promise.all([laptop, late].map((host) =>
      Promise.race([host.execute(Release.Gated, "run"), new Promise<"waiting">((resolve) => setTimeout(() => resolve("waiting"), 1500))])))
    for (const exit of exits) expect(exit === "waiting" || Exit.isFailure(exit)).toBe(true)
    expect(bodies()["publish"]).toBeUndefined()
    expect(await frozen()).toEqual(before)
    // Its other work is untouched.
    expect(Exit.isSuccess(await laptop.execute(Release.Release, "other"))).toBe(true)
  })
})
