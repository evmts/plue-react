import { ciViews } from "../worker/cloud/CiView.ts"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { Effect } from "effect"
import { expect, it, vi } from "vitest"
import { agentCi, checkCommand } from "../worker/cloud/AgentCi.ts"
import type { SandboxExecResponse } from "../src/protocol/Schemas.ts"

const repo = "acme/app"
const grant = { team: "a", repo, members: ["a", "b"], fundingId: "invoice-1", expiresAt: 4000000, netMicroUsd: 300000, overheadMicroUsd: 3000 }
const record = (fail = false): SandboxExecResponse => ({
  durationMs: 2000, exitCode: fail ? 1 : 0,
  output: JSON.stringify({
    ok: !fail, counts: { ran: fail ? 1 : 2, failed: fail ? 1 : 0, hit: 1, skipped: 0 },
    results: [
      { label: "//:lint", durationMs: 50, status: "ran" },
      { label: "//web:test", durationMs: 1500, status: fail ? "failed" : "ran" },
      { label: "//:install", durationMs: 80, status: "hit" },
    ],
  }),
})
function fixture(gate?: Promise<void>) {
  const db = new DatabaseSync(":memory:")
  const sql = { exec(query: string, ...args: unknown[]) {
    const rows = db.prepare(query).all(...args as SQLInputValue[])
    return { toArray: () => rows }
  } }
  const transaction = <A>(body: () => A) => {
    db.exec("BEGIN")
    try { const out = body(); db.exec("COMMIT"); return out }
    catch (e) { db.exec("ROLLBACK"); throw e }
  }
  let now = 10000
  let generation = 1
  const commands: string[] = []
  const work: Promise<void>[] = []
  let onExecute = () => {}
  const run = (grants: unknown = [grant]) => {
    const check = agentCi({ sql, plans: JSON.stringify(grants), now: () => now, transaction,
      active: box => box.startsWith("cloud-") && now < 3601000
        ? { owner: { id: box.slice(6), personId: box.slice(6) }, started: 1000, seconds: 3600 } : undefined,
      background: task => work.push(task),
    })
    return (person: string, key: string, outcome = record(), mount = repo, box = "cloud-" + person) =>
      Effect.runPromise(check(box, key, person, mount, () => Effect.succeed(generation), command => Effect.promise(async () => {
        onExecute()
        commands.push(command)
        await gate
        return outcome
      })))
  }
  return { db, run, commands, views: () => ciViews(sql, () => now), during: (callback: () => void) => { onExecute = callback }, edit: () => ++generation, settle: () => Promise.all(work), advance: (ms: number) => { now += ms } }
}

it("offloads once, polls across Hub restarts and shares only ordering within a paid team repository", async () => {
  const t = fixture()
  const run = t.run()
  const key = crypto.randomUUID()
  expect((await run("a", key, record(true))).exitCode).toBe(-1)
  await t.settle()
  const status = await t.run()("a", key)
  expect(status.exitCode).toBe(1)
  expect(JSON.parse(status.output)).toMatchObject({ targets: 3, failed: 1, failures: ["//web:test"] })
  expect(t.commands).toHaveLength(1)
  await run("b", crypto.randomUUID())
  await t.settle()
  expect(t.commands[1]).toContain("SMITHERS_CI_PRIORITY='//web:test'")
  expect(t.commands[1]).toContain("ci //... --jobs 2 --results-file")
  await t.run([{ ...grant, team: "other", fundingId: "invoice-2" }])("b", crypto.randomUUID())
  await t.run([{ ...grant, repo: "acme/lib", fundingId: "invoice-3" }])("a", crypto.randomUUID(), record(), "acme/lib")
  await t.settle()
  for (const command of t.commands.slice(2)) expect(command).toContain("SMITHERS_CI_PRIORITY=''")
})

it("refuses absent, expired, ambiguous or unpriced allocations and never wakes a machine", async () => {
  const t = fixture()
  for (const grants of [[], null, [{}], [grant, grant], [{ ...grant, expiresAt: 1 }], [{ ...grant, overheadMicroUsd: 0 }],
    [grant, { ...grant, fundingId: "duplicated-membership" }], [{ ...grant, netMicroUsd: 1 }]]) {
    await expect(t.run(grants)("a", crypto.randomUUID())).rejects.toThrow()
  }
  const run = t.run()
  await expect(run("c", crypto.randomUUID())).rejects.toThrow()
  await expect(run("a", crypto.randomUUID(), record(), "acme/lib")).rejects.toThrow()
  await expect(run("a", crypto.randomUUID(), record(), repo, "cloud-b")).rejects.toThrow()
  await expect(run("a", crypto.randomUUID(), record(), repo, "free")).rejects.toThrow()
  await expect(run("a", "invalid")).rejects.toThrow()
  t.advance(3584000)
  await expect(run("a", crypto.randomUUID())).rejects.toThrow()
  expect(t.commands).toEqual([])
})

it("prevents concurrent overspend and never refunds a failed or ambiguous attempt to the allocation", async () => {
  const t = fixture()
  const plans = [{ ...grant, netMicroUsd: 94200 }]
  const run = t.run(plans)
  const keys = [crypto.randomUUID(), crypto.randomUUID()]
  const results = await Promise.allSettled(keys.map((key, i) => run(i ? "b" : "a", key, record(true))))
  expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1)
  await t.settle()
  expect(t.db.prepare("SELECT reserved FROM sh_ci_budget").get()?.reserved).toBe(75360)
  await expect(t.run(plans)("a", crypto.randomUUID())).rejects.toThrow()
  await expect(t.run()("b", crypto.randomUUID())).rejects.toThrow()
  expect(t.commands).toHaveLength(1)
})

it("refuses success and learning from broken, partial and inconsistent receipts", async () => {
  for (const output of ["garbage", "{}", record(true).output, record().output.replace('"hit":1', '"hit":0'),
    record().output.replace("//web:test", "//:lint"), record().output.replace("//web:test", "//:bad;command")]) {
    const t = fixture()
    const run = t.run()
    const key = crypto.randomUUID()
    await run("a", key, { ...record(), output })
    await t.settle()
    expect((await run("a", key)).exitCode).toBe(2)
    expect(t.db.prepare("SELECT * FROM cloud_ci_classifier").all()).toEqual([])
  }
})

it("gives the machine only safe priority labels and caps execution at the funded time", () => {
  const command = checkCommand(repo, 73, ["//:lint", "//:bad;command", "//:bad\nvalue", "//:other"])
  expect(command).toContain("cd '/s/acme/app'")
  expect(command).toContain("timeout -k 5s 73s")
  expect(command).toContain("SMITHERS_CI_PRIORITY='//:lint\n//:other'")
  expect(command).not.toContain("bad")
})

it("cannot replay a past success after the mounted workspace changes", async () => {
  const t = fixture()
  const run = t.run()
  const key = crypto.randomUUID()
  await run("a", key)
  await t.settle()
  expect((await run("a", key)).exitCode).toBe(0)
  t.edit()
  expect((await run("a", key)).exitCode).toBe(2)
  expect(t.commands).toHaveLength(1)
})

it("rejects late or stale results and never learns from them", async () => {
  for (const interrupted of ["expired", "changed"]) {
    const t = fixture()
    const run = t.run()
    const key = crypto.randomUUID()
    t.during(() => interrupted === "expired" ? t.advance(916000) : t.edit())
    await run("a", key, record(true))
    await t.settle()
    expect((await run("a", key)).exitCode).toBe(2)
    expect(t.db.prepare("SELECT * FROM cloud_ci_classifier").all()).toEqual([])
  }
})

it("holds a single reservation across concurrent polls and withholds old receipts after a team change", async () => {
  let release!: () => void
  const t = fixture(new Promise<void>(resolve => { release = resolve }))
  const run = t.run()
  const key = crypto.randomUUID()
  expect((await run("a", key)).exitCode).toBe(-1)
  expect((await t.run()("a", key)).exitCode).toBe(-1)
  await expect(run("a", crypto.randomUUID())).rejects.toThrow("already running")
  release()
  await t.settle()
  expect((await run("a", key)).exitCode).toBe(0)
  const switched = t.run([{ ...grant, team: "other", fundingId: "invoice-2" }])
  expect((await switched("a", key)).exitCode).toBe(2)
  expect(t.commands).toHaveLength(1)
  expect(t.db.prepare("SELECT reserved FROM sh_ci_budget").get()?.reserved).toBe(75360)
})

it("shows only that box's pending plan and accepts the final verdict exclusively from the receipt", async () => {
  let release!: () => void
  const t = fixture(new Promise<void>(resolve => { release = resolve }))
  const id = crypto.randomUUID()
  await t.run()("a", id, record(true))
  const view = t.views()
  const run = String(t.db.prepare("SELECT run FROM sh_ci_runs").get()?.run)
  const upload = (box: string, body: string) => view.upload(box, run, new Request("https://hub/", {
    method: "POST", headers: { "content-length": String(Buffer.byteLength(body)) }, body,
  }))
  const plan = JSON.stringify({ plan: [{ label: "//:lint" }, { label: "//web:test", needs: ["//:lint"] }] }) + "\n"
  const pending = plan + JSON.stringify({ label: "//web:test", status: "hit", reason: "private diagnostics", stdout: "private" }) + "\n"
  expect(view.read("cloud-b", id).status).toBe(404)
  expect(view.read("cloud-a", crypto.randomUUID()).status).toBe(404)
  expect((await upload("cloud-b", pending)).status).toBe(404)
  expect((await upload("cloud-a", "bad\n")).status).toBe(400)
  expect((await upload("cloud-a", pending)).status).toBe(204)
  expect((await upload("cloud-a", plan)).status).toBe(204)
  const response = view.read("cloud-a", id)
  expect(response.headers.get("cache-control")).toContain("no-store")
  expect(await response.json()).toEqual({ id: run, title: "Workspace checks", durationMs: 0, status: "running",
    results: [{ label: "//:lint", status: "waiting" }, { label: "//web:test", needs: ["//:lint"], status: "hit" }] })
  release()
  await t.settle()
  expect((await upload("cloud-a", pending)).status).toBe(404)
  expect(await view.read("cloud-a", null).json()).toMatchObject({ status: "failed",
    results: expect.arrayContaining([{ label: "//web:test", needs: ["//:lint"], status: "failed", durationMs: 1500 }]) })
})

it("discards stale progress after a workspace edit", async () => {
  const t = fixture()
  const id = crypto.randomUUID()
  t.during(() => { t.edit() })
  await t.run()("a", id)
  await t.settle()
  expect(await t.views().read("cloud-a", id).json()).toMatchObject({ status: "interrupted", results: [] })
})

it("supports opt-in isolated SFS CoW views with mountinfo guard, EXIT cleanup, and strict viewId validation", () => {
  const command = checkCommand(repo, 90, ["//:lint"], {
    isolatedSfsView: {
      viewId: "ci-view-123",
      ctlUrl: "http://127.0.0.1:7781",
      mountRoot: "/s",
      includeDirty: true,
    },
  })
  expect(command).toContain("/proc/self/mountinfo")
  expect(command).toContain("fuse.sfs")
  expect(command).toContain("http://127.0.0.1:7781/ctl/views")
  expect(command).toContain("DELETE")
  expect(command).toContain("http://127.0.0.1:7781/ctl/views/ci-view-123")
  expect(command).toContain("trap cleanup EXIT")
  expect(command).toContain("cd '/s/.views/ci-view-123'")
  expect(command).toContain('"includeDirty":true')
  expect(() => checkCommand(repo, 90, [], { isolatedSfsView: { viewId: "../escape" } })).toThrow(/Invalid isolated SFS viewId/)
  expect(() => checkCommand(repo, 90, [], { isolatedSfsView: { viewId: "bad;cmd" } })).toThrow(/Invalid isolated SFS viewId/)
})


it("counts optional projection failures separately from authoritative CI results and interruptions", async () => {
  const lines: string[] = []
  const capture = vi.spyOn(console, "info").mockImplementation(line => { lines.push(String(line)) })
  try {
    const t = fixture()
    const run = t.run()
    // Real SQLite faults, without replacing the projection implementation.
    t.db.exec("CREATE TRIGGER reject_view BEFORE INSERT ON sh_ci_views BEGIN SELECT RAISE(FAIL, 'PRIVATE-MARKER'); END")
    const key = crypto.randomUUID()
    await run("a", key, record(true))
    await t.settle()
    expect((await run("a", key)).exitCode).toBe(1)
    t.during(() => t.edit())
    await run("a", crypto.randomUUID())
    await t.settle()
    const records = lines.map(line => JSON.parse(line))
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: "ci_view_start", category: "optional_failure" }),
      expect.objectContaining({ stage: "agent_ci", category: "customer_failure" }),
      expect.objectContaining({ stage: "agent_ci", category: "interrupted" }),
    ]))
    expect(lines.join()).not.toContain("PRIVATE-MARKER")
    expect(lines.join()).not.toContain(key)
    expect(records.filter(row => row.category === "customer_failure")).toHaveLength(1)
  } finally { capture.mockRestore() }
})
