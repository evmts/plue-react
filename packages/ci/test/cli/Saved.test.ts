import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { setTimeout as wait } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { runSaved } from "../../src/cli/Saved.ts"
import example from "../fixtures/replay-report.example.json" with { type: "json" }
import {
  bin,
  changed,
  commit,
  compilerCaches,
  git,
  head,
  passingJustfile,
  remove,
  snapshot,
  spawn,
  temporary,
  temporaryHome
} from "./repo.ts"

const made: Array<string> = []
afterEach(() => {
  vi.restoreAllMocks()
  made.splice(0).forEach(remove)
})

const fixture = () => {
  const home = temporaryHome()
  const root = temporary("saved-repo")
  made.push(home, root)
  git(root, "init", "--quiet", "--initial-branch=main")
  commit(root, "only true", { justfile: passingJustfile })
  const state = join(home, "state")
  const env = {
    ...compilerCaches,
    PATH: process.env["PATH"],
    TMPDIR: process.env["TMPDIR"],
    HOME: home,
    XDG_STATE_HOME: state,
    // Only our synthetic, local justfile running true. The production command never adds this opt-in.
    SMITHERS_CI_ALLOW_UNCONFINED: "1",
    SMITHERS_CI_TEST_VALUE: "must-never-reach-the-journal"
  }
  const base = join(state, "smithers-ci", "runs", createHash("sha256").update(realpathSync(root)).digest("hex"))
  const run = async (...args: Array<string>) => {
    const result = await spawn(bin, [...args, "--json"], root, env)
    expect(result.code, result.stderr).toBe(0)
    return JSON.parse(result.stdout)
  }
  // Keep the real CLI checks at both boundaries, but wait for the worker's
  // atomic receipt between them. Starting a new CLI on every tick can starve
  // the worker, especially when several replay suites share a runner.
  const settled = async (id: string, attempt: number, budgetMs: number) => {
    const first = await run("status", id)
    expect(first.attempt).toBe(attempt)
    const done = join(base, id, String(attempt), "done.json")
    if (first.code !== null) {
      expect(existsSync(done)).toBe(true)
      return first
    }
    const deadline = performance.now() + budgetMs
    while (!existsSync(done) && performance.now() < deadline) await wait(100)
    const last = await run("status", id)
    expect(last.attempt).toBe(attempt)
    expect(existsSync(done), JSON.stringify(last)).toBe(true)
    return last
  }
  return { home, root, env, state, base, run, settled }
}

describe("private saved benchmarks", () => {
  it("refuses malformed IDs and plan flags before reading or creating any state", async () => {
    const { root, env, state } = fixture()
    const stderr = vi.spyOn(console, "error").mockImplementation(() => {})
    for (let seed = 0; seed < 200; seed++) {
      // Insert one invalid character at every possible position, in all four verbs.
      const hex = createHash("sha256").update(String(seed)).digest("hex").slice(0, 32)
      const offset = seed % 32
      const marker = [".", "/", "\\", " ", "\u0000", "\n", ";", "\u001b", "Ｆ"][seed % 9]!
      const id = hex.slice(0, offset) + marker + hex.slice(offset + 1)
      const verb = ["resume", "status", "report", "stop"][seed % 4]!
      expect(await runSaved([verb, id], root, env)).toBe(2)
      expect(await runSaved(["bench", "--background", "--commits", String(101 + seed)], root, env)).toBe(2)
    }
    for (const extra of [["--out", "bad"], ["--commits", "0"], ["--background"], ["--commits", "3 && exit"]]) {
      expect(await runSaved(["bench", "--background", ...extra], root, env)).toBe(2)
    }
    expect(stderr).toHaveBeenCalledTimes(404)
    expect(existsSync(state)).toBe(false)
  })
  it("rejects a state directory inside the checkout or redirected through a symlink", async () => {
    const { root, env, state } = fixture()
    const before = snapshot(root)
    vi.spyOn(console, "error").mockImplementation(() => {})
    expect(await runSaved(["bench", "--background"], root, { ...env, XDG_STATE_HOME: join(root, "state") })).toBe(2)
    mkdirSync(state)
    symlinkSync(root, join(state, "smithers-ci"))
    expect(await runSaved(["bench", "--background"], root, env)).toBe(2)
    expect(changed(before, snapshot(root))).toEqual([])
  })
  it("requests ten measured commits by default for a background benchmark", async () => {
    const { run } = fixture()
    const started = await run("bench", "--background")
    const stopped = await run("stop", started.id)
    expect(started.commits).toBe(10)
    expect(stopped.commits).toBe(10)
  }, 65000)
  it("recovers a plan-only launch despite damaged neighbors, and admits one of four simultaneous retries", async () => {
    const { root, env, base, run } = fixture()
    const original = await run("bench", "--background", "--commits", "1")
    await run("stop", original.id)
    const id = "d".repeat(32)
    const broken = "e".repeat(32)
    const dir = join(base, id)
    mkdirSync(dir, { mode: 0o700 })
    mkdirSync(join(base, broken), { mode: 0o700 })
    const plan = readFileSync(join(base, original.id, "plan.json"))
    writeFileSync(join(dir, "plan.json"), plan, { mode: 0o600 })
    const listed = await spawn(bin, ["report", "list", "--json"], root, env)
    expect(listed.code).toBe(0)
    expect(listed.stderr).toContain(broken)
    expect(JSON.parse(listed.stdout)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: original.id, state: "stopped" }),
      expect.objectContaining({ id, state: "interrupted", attempt: 0 })
    ]))
    const resume = () => spawn(bin, ["resume", id, "--json"], root, env)
    const path = join(dir, "lease.sqlite")
    writeFileSync(path, "", { mode: 0o600 })
    const lease = new DatabaseSync(path)
    try {
      lease.exec("BEGIN IMMEDIATE")
      const busy = await resume()
      expect(busy.code, busy.stderr).toBe(2)
      expect(busy.stderr).toContain("already running")
      expect(existsSync(join(dir, "1"))).toBe(false)
    } finally {
      lease.close()
    }
    const outcomes = await Promise.all(Array.from({ length: 4 }, resume))
    const stopped = await run("stop", id)
    expect(stopped).toMatchObject({ attempt: 1, state: "stopped" })
    expect(outcomes.map((result) => result.code).sort()).toEqual([0, 2, 2, 2])
    expect(existsSync(join(dir, "2"))).toBe(false)
  }, 90000)
  it("keeps the original report if HEAD moves after the worker has captured its history", async () => {
    const { root, run, base } = fixture()
    commit(root, "second", { "second.txt": "included" })
    const pinned = git(root, "rev-parse", "HEAD").trim()
    const { id } = await run("bench", "--background", "--commits", "2")
    const folder = join(base, id, "1")
    for (
      let n = 0;
      n < 1200 && !existsSync(join(folder, "pair-1.json")) && !existsSync(join(folder, "done.json"));
      n++
    ) {
      await wait(100)
    }
    expect(existsSync(join(folder, "pair-1.json"))).toBe(true)
    commit(root, "after the snapshot", { "later.txt": "not replayed" })
    for (let n = 0; n < 1200 && !existsSync(join(folder, "done.json")); n++) await wait(100)
    expect(await run("status", id)).toMatchObject({ state: "complete", head: pinned, completedPairs: 2 })
    const report = await run("report", id)
    expect(report.commits.at(-1).commit).toBe(pinned)
    // Both commits were measured. The later checkout change cannot supply the missing warmup.
    expect(report.cold).toBeDefined()
    expect(report.comparison).toBeNull()
  }, 260000)
  it.runIf(process.platform === "darwin")(
    "keeps a controller's strict isolation requirement across the worker boundary",
    async () => {
      const { root, env, settled } = fixture()
      const strict = { ...env, SMITHERS_CI_REQUIRE_JAIL: "1" }
      const worker = await spawn(bin, ["bench", "--background", "--commits", "1", "--json"], root, strict)
      expect(worker.code, worker.stderr).toBe(0)
      const { id } = JSON.parse(worker.stdout)
      const status = await settled(id, 1, 30_000)
      expect(status).toMatchObject({ code: 4, completedPairs: 0, state: "failed" })
      expect(status.reason).toContain("Strict replay requires Linux")
      expect((await spawn(bin, ["resume", id], root, env)).code).toBe(2)
    },
    90000
  )
  it("stops idempotently, rejects a changed plan and resumes from an unchanged revision", async () => {
    const { root, env, base, run, settled } = fixture()
    const warmup = git(root, "rev-parse", "HEAD").trim()
    commit(root, "measured revision", { "measured.txt": "included" })
    const before = snapshot(root)
    expect(await run("report", "list")).toEqual([])
    expect(existsSync(base)).toBe(false)
    const { id } = await run("bench", "--background", "--commits", "1")
    const initial = join(base, id, "1")
    expect(await run("stop", id)).toMatchObject({ state: "stopped", code: 143 })
    expect(await runSaved(["stop", id], root, env)).toBe(0)
    expect(await run("status", id)).toMatchObject({ state: "stopped", attempt: 1 })
    expect((await spawn(bin, ["report", id], root, env)).code).toBe(2)
    expect((await spawn(bin, ["resume", id], root, { ...env, SMITHERS_CI_ALLOW_UNCONFINED: "" })).code).toBe(2)
    expect(await run("resume", id)).toMatchObject({ attempt: 2, commits: 1 })
    expect((await spawn(bin, ["resume", id], root, env)).code).toBe(2)
    const status = await settled(id, 2, 120_000)
    expect(status).toMatchObject({ state: "complete", code: 0, completedPairs: 1 })
    expect(await run("report", "list")).toMatchObject([{ id, state: "complete", attempt: 2 }])
    const report = await run("report", id)
    expect(report.firstRun.commit).toBe(warmup)
    expect(report.comparison).toMatchObject({ commits: 1, normalMedianMs: report.commits[0].normal.wallMs })
    expect(existsSync(join(initial, "stop"))).toBe(true)
    const latest = join(base, id, "2")
    expect(JSON.parse(readFileSync(join(latest, "pair-1.json"), "utf8"))).toEqual(report.commits[0])
    expect(statSync(latest).mode & 0o077).toBe(0)
    for (const file of readdirSync(latest)) {
      expect(readFileSync(join(latest, file)).includes(env.SMITHERS_CI_TEST_VALUE)).toBe(false)
    }
    expect(changed(before, snapshot(root))).toEqual([])
    // An exited worker is never killed by a pid supplied in its state.
    writeFileSync(join(latest, "owner"), String(process.pid))
    expect(await run("stop", id)).toMatchObject({ state: "complete", attempt: 2 })
    writeFileSync(join(latest, "report.json"), JSON.stringify({ ...report, speedup: 9000 }))
    const changedReport = await spawn(bin, ["report", id], root, env)
    expect(changedReport.code).toBe(2)
    expect(changedReport.stderr).toContain("Saved report changed")
    const next = await run("bench", "--background", "--commits", "1")
    expect(await run("stop", next.id)).toMatchObject({ state: "stopped" })
    commit(root, "changed revision", { "other.txt": "new" })
    const stale = await spawn(bin, ["resume", next.id], root, env)
    expect(stale.code).toBe(2)
    expect(stale.stderr).toContain("revision or execution plan changed")
  }, 240000)
})

describe("saved benchmark recovery", () => {
  // Seed private files at durable boundaries without depending on worker timing.
  const journal = () => {
    const repo = fixture()
    const id = "b".repeat(32)
    const dir = join(repo.base, id)
    const folder = join(dir, "1")
    const revision = head(repo.root)
    const write = (file: string, text: string) => writeFileSync(join(folder, file), text, { mode: 0o600 })
    const plan = { head: revision, plan: "a".repeat(64), commits: 2 }
    const path = join(dir, "plan.json")
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    writeFileSync(path, JSON.stringify(plan), { mode: 0o600 })
    return { ...repo, id, folder, revision, write, plan, path }
  }

  it("keeps progress private, detects a missed heartbeat and prefers the last receipt over liveness", async () => {
    const { base, root, env, run, id, folder, revision, write } = journal()
    const short = revision.slice(0, 7)
    const progress = `smithers-ci: 1/2 ${short} normal`
    write("owner", String(process.pid))
    write("pulse", "1")
    write(
      "progress",
      [
        "smithers-ci: 1/2 " + short + " baseline",
        "x".repeat(4200),
        progress,
        "smithers-ci: 1/2 " + short + " normal " + env.SMITHERS_CI_TEST_VALUE,
        "partial line"
      ].join("\n")
    )
    write("pair-1.json", JSON.stringify(example.commits[0]))
    write("pair-2.json.partial", "{")
    const pulse = join(folder, "pulse")
    utimesSync(pulse, 1, 1)
    expect(await run("status", id)).toMatchObject({
      id,
      state: "unknown",
      progress,
      attempt: 1,
      completedPairs: 1,
      code: null
    })
    const list = await spawn(bin, ["report", "list"], root, env)
    expect(list.code, list.stderr).toBe(0)
    expect(list.stdout).toContain(`${id} · unknown · ${revision.slice(0, 8)} · 1/2 compared`)
    expect(list.stdout).toContain(`\n${progress}\nCheck back with smithers-ci status ${id}\n`)
    expect(list.stdout + list.stderr).not.toContain(env.SMITHERS_CI_TEST_VALUE)
    write("pulse", String(Date.now()))
    expect(await run("status", id)).toMatchObject({ state: "running", progress })
    expect(await runSaved(["report", "list"], root, env)).toBe(0)
    write("stop", "true")
    expect(await run("status", id)).toMatchObject({ state: "stopping" })
    write("owner", "0")
    expect(await run("status", id)).toMatchObject({ state: "interrupted", completedPairs: 1 })
    write("done.json", JSON.stringify({ state: "stopped", code: 143, at: Date.now() }))
    const before = snapshot(base)
    expect(await runSaved(["stop", id], root, env)).toBe(0)
    expect(await run("report", "list")).toMatchObject([{ id, state: "stopped", code: 143, completedPairs: 1 }])
    expect(changed(before, snapshot(base))).toEqual([])
  })

  it("preserves the last supported attempt instead of launching a worker with an unreadable generation", async () => {
    const { root, base, env, run, id, path } = journal()
    const original = await run("bench", "--background", "--commits", "1")
    await run("stop", original.id)
    writeFileSync(path, readFileSync(join(base, original.id, "plan.json")))
    const dir = join(base, id)
    const last = join(dir, "99999999")
    mkdirSync(last, { mode: 0o700 })
    writeFileSync(join(last, "done.json"), JSON.stringify({ state: "stopped", code: 143, at: Date.now() }), {
      mode: 0o600
    })
    const before = snapshot(dir)
    const status = await run("status", id)
    expect(status).toMatchObject({ attempt: 99999999, state: "stopped" })
    const refused = await spawn(bin, ["resume", id, "--json"], root, env)
    expect(refused.code, refused.stdout).toBe(2)
    expect(JSON.parse(refused.stderr)).toEqual({ error: "Attempt limit reached. Start a new benchmark." })
    expect(existsSync(join(dir, "100000000"))).toBe(false)
    expect(snapshot(dir)).toEqual(before)
    expect(await run("status", id)).toEqual(status)
  })

  it("rejects delayed workers, then records a changed revision without starting a replay", async () => {
    const { base, root, env, run, id, path, write } = journal()
    const worker = fileURLToPath(new URL("../../src/cli/Saved.ts", import.meta.url))
    // Use a real pin, but keep the stopped attempt separate. It must not depend on whether
    // cancellation beats a fast background replay.
    const original = await run("bench", "--background", "--commits", "1")
    await run("stop", original.id)
    const dir = join(base, id)
    writeFileSync(path, readFileSync(join(base, original.id, "plan.json")))
    write("done.json", JSON.stringify({ state: "stopped", code: 143, at: Date.now() }))
    expect(await run("status", id)).toMatchObject({ state: "stopped", attempt: 1 })
    const { head: pinned, plan } = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"))
    const first = snapshot(join(dir, "1"))
    const lease = join(dir, "lease.sqlite")
    const other = join(dir, "lease-copy")
    writeFileSync(lease, "", { mode: 0o600 })
    linkSync(lease, other)
    const refused = await spawn(bin, ["resume", id, "--json"], root, env)
    expect(refused.code).toBe(2)
    expect(JSON.parse(refused.stderr)).toEqual({ error: "Saved lease is not private." })
    expect(existsSync(join(dir, "2"))).toBe(false)
    remove(other)
    // A controller reserved attempt 2 but exited before handing it to the worker.
    const folder = join(dir, "2")
    mkdirSync(folder, { mode: 0o700 })
    const start = (attempt: string, digest: string) =>
      spawn("--import", [import.meta.resolve("vibelang/register"), worker, "--worker", id, attempt, digest], root, env)
    expect((await start("1", plan)).code).toBe(2)
    expect((await start("02", plan)).code).toBe(2)
    expect((await start("2", "wrong-plan")).code).toBe(2)
    expect(readdirSync(folder)).toEqual([])
    // Even with the correct generation and plan, a delayed duplicate must
    // leave the attempt alone once another worker has claimed it.
    const owner = join(folder, "owner")
    writeFileSync(owner, String(process.pid), { mode: 0o600 })
    const claimed = snapshot(folder)
    expect((await start("2", plan)).code).toBe(2)
    expect(snapshot(folder)).toEqual(claimed)
    remove(owner)
    commit(root, "changed before handoff", { "later.txt": "new checkout" })
    const before = snapshot(root)
    const stale = await start("2", plan)
    expect(stale.code, stale.stderr).toBe(4)
    expect(stale.stdout).toBe("")
    expect(await run("status", id)).toMatchObject({
      id,
      head: pinned,
      state: "stale",
      attempt: 2,
      completedPairs: 0,
      code: 4,
      reason: "The revision or execution plan changed. Start a new benchmark."
    })
    const receipt = snapshot(folder)
    expect((await start("2", plan)).code).toBe(2)
    expect(await runSaved(["resume", id], root, env)).toBe(2)
    expect(await runSaved(["report", id, "--json"], root, env)).toBe(2)
    expect(existsSync(join(dir, "3"))).toBe(false)
    expect(snapshot(folder)).toEqual(receipt)
    expect(snapshot(join(dir, "1"))).toEqual(first)
    expect(changed(before, snapshot(root))).toEqual([])
  })

  it("returns the saved mismatch in both formats and refuses an invalid report even with its checksum", async () => {
    const { base, root, env, run, id, revision, write } = journal()
    const before = snapshot(root)
    const commits = example.commits.map((row, index) => ({ ...row, commit: index === 1 ? revision : row.commit }))
    const report = { ...example, commits }
    const save = (value: unknown) => {
      const bytes = JSON.stringify(value)
      const checksum = createHash("sha256").update(bytes).digest("hex")
      write("report.json", bytes)
      write("done.json", JSON.stringify({ state: "mismatch", code: 1, at: Date.now(), checksum }))
    }
    commits.forEach((row, index) => write(`pair-${index + 1}.json`, JSON.stringify(row)))
    save(report)
    expect(await run("status", id)).toMatchObject({
      state: "mismatch",
      code: 1,
      completedPairs: 2,
      head: revision
    })
    const json = await spawn(bin, ["report", id, "--json"], root, env)
    expect(json.code, json.stderr).toBe(1)
    expect(JSON.parse(json.stdout)).toEqual(report)
    const printed = await spawn(bin, ["report", id], root, env)
    expect(printed.code, printed.stderr).toBe(1)
    expect(printed.stdout).toContain(`Saved revision ${revision.slice(0, 12)} · attempt 1`)
    expect(printed.stdout).toMatch(/fast +\/\/packages\/core:test +fail → skipped/)
    expect(await runSaved(["resume", id], root, env)).toBe(2)
    expect(existsSync(join(base, id, "2"))).toBe(false)

    save({ ...report, commits: null })
    const refused = await spawn(bin, ["report", id, "--json"], root, env)
    expect(refused.code).toBe(2)
    expect(refused.stdout).toBe("")
    expect(JSON.parse(refused.stderr)).toEqual({ error: "Invalid saved report." })
    save(report)
    expect(await runSaved(["report", id], root, env)).toBe(1)
    expect(changed(before, snapshot(root))).toEqual([])
  })

  it("isolates broken plans and receipts from listing, and reads the restored attempt without retrying it", async () => {
    const { root, base, env, run, id, plan, path, write } = journal()
    const end = { state: "failed", code: 4, at: Date.now() }
    write("done.json", JSON.stringify(end))
    for (
      const damaged of [
        "{",
        ...[{ commits: 0 }, { commits: 101 }, { commits: 1.5 }, { head: "abc" }, { plan: "" }]
          .map((fields) => JSON.stringify({ ...plan, ...fields }))
      ]
    ) {
      writeFileSync(path, damaged)
      expect(await runSaved(["status", id, "--json"], root, env)).toBe(2)
    }
    writeFileSync(path, JSON.stringify(plan))
    for (const damaged of ["{", JSON.stringify({ ...end, code: 0.5 }), JSON.stringify({ ...end, state: "partial" })]) {
      write("done.json", damaged)
      expect(await runSaved(["status", id], root, env)).toBe(2)
    }
    const before = snapshot(base)
    expect(await runSaved(["report", "list"], root, env)).toBe(0)
    const list = await spawn(bin, ["report", "list", "--json"], root, env)
    expect(list.code).toBe(0)
    expect(JSON.parse(list.stdout)).toEqual([])
    expect(JSON.parse(list.stderr)).toMatchObject({ id, warning: expect.stringContaining("Could not read") })
    expect(snapshot(base)).toEqual(before)
    write("done.json", JSON.stringify(end))
    expect(await run("report", "list")).toMatchObject([{
      id,
      attempt: 1,
      state: "failed",
      code: 4,
      reason: "Replay failed. Inspect the private progress log."
    }])
  })

  it("keeps an interrupted run private to its checkout and readable again once file permissions are restored", async () => {
    const { root, home, base, env, run, id, path, write } = journal()
    write("owner", "0")
    const other = fixture()
    expect(await runSaved(["status", id], home, env)).toBe(2)
    const missing = await spawn(bin, ["status", id, "--json"], other.root, env)
    expect(missing.code).toBe(2)
    expect(JSON.parse(missing.stderr)).toEqual({ error: "No such benchmark in this checkout." })
    expect(await runSaved(["report", "list"], other.root, env)).toBe(0)
    const before = snapshot(base)
    chmodSync(path, 0o644)
    const publicPlan = await spawn(bin, ["status", id, "--json"], root, env)
    expect(publicPlan.code).toBe(2)
    expect(publicPlan.stdout).toBe("")
    expect(JSON.parse(publicPlan.stderr)).toEqual({ error: "Saved file is not private." })
    chmodSync(path, 0o600)
    expect(await run("status", id)).toMatchObject({ state: "interrupted", id, attempt: 1 })
    expect(snapshot(base)).toEqual(before)
  })
})
