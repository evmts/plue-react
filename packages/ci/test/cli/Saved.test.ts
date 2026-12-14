import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { afterEach, describe, expect, it, vi } from "vitest"
import { runSaved } from "../../src/cli/Saved.ts"
import { bin, changed, commit, git, passingJustfile, remove, snapshot, spawn, temporary } from "./repo.ts"

const made: Array<string> = []
afterEach(() => {
  vi.restoreAllMocks()
  made.splice(0).forEach(remove)
})

const fixture = () => {
  const home = temporary("saved-home")
  const root = temporary("saved-repo")
  made.push(home, root)
  git(root, "init", "--quiet", "--initial-branch=main")
  commit(root, "only true", { justfile: passingJustfile })
  const state = join(home, "state")
  const env = {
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
  return { home, root, env, state, base, run }
}

describe("private saved benchmarks", () => {
  it("refuses malformed IDs and plan flags before reading or creating any state", async () => {
    const { root, env, state } = fixture()
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true)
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
    vi.spyOn(process.stderr, "write").mockReturnValue(true)
    expect(await runSaved(["bench", "--background"], root, { ...env, XDG_STATE_HOME: join(root, "state") })).toBe(2)
    mkdirSync(state)
    symlinkSync(root, join(state, "smithers-ci"))
    expect(await runSaved(["bench", "--background"], root, env)).toBe(2)
    expect(changed(before, snapshot(root))).toEqual([])
  })
  it.runIf(process.platform === "darwin")(
    "keeps a controller's strict isolation requirement across the worker boundary",
    async () => {
      const { root, env, run } = fixture()
      const strict = { ...env, SMITHERS_CI_REQUIRE_JAIL: "1" }
      const worker = await spawn(bin, ["bench", "--background", "--commits", "1", "--json"], root, strict)
      expect(worker.code, worker.stderr).toBe(0)
      const { id } = JSON.parse(worker.stdout)
      let status = await run("status", id)
      for (let n = 0; n < 120 && status.code === null; n++) {
        await wait(250)
        status = await run("status", id)
      }
      expect(status).toMatchObject({ code: 4, completedPairs: 0, state: "failed" })
      expect(status.reason).toContain("Strict replay requires Linux")
      expect((await spawn(bin, ["resume", id], root, env)).code).toBe(2)
    },
    90000
  )
  it("stops idempotently, rejects a changed plan and resumes from an unchanged revision", async () => {
    const { root, env, base, run } = fixture()
    const before = snapshot(root)
    expect(await run("report", "list")).toEqual([])
    expect(existsSync(base)).toBe(false)
    const { id } = await run("bench", "--background", "--commits", "1")
    const initial = join(base, id, "1")
    expect(await run("stop", id)).toMatchObject({ state: "stopped", code: 143 })
    expect(await run("stop", id)).toMatchObject({ state: "stopped", attempt: 1 })
    expect((await spawn(bin, ["report", id], root, env)).code).toBe(2)
    expect((await spawn(bin, ["resume", id], root, { ...env, SMITHERS_CI_ALLOW_UNCONFINED: "" })).code).toBe(2)
    expect(await run("resume", id)).toMatchObject({ attempt: 2, commits: 1 })
    expect((await spawn(bin, ["resume", id], root, env)).code).toBe(2)
    let status = await run("status", id)
    for (let n = 0; n < 240 && status.code === null; n++) {
      await wait(500)
      status = await run("status", id)
    }
    expect(status).toMatchObject({ state: "complete", code: 0, completedPairs: 1 })
    expect(await run("report", "list")).toMatchObject([{ id, state: "complete", attempt: 2 }])
    const report = await run("report", id)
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
