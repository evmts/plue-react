import * as NodeServices from "@effect/platform-node/NodeServices"
import { Effect } from "effect"
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { reproduce } from "../../src/live/Check.vibe"
import { rememberFailure, reproduceTargets } from "../../src/live/Reproduction.vibe"
import { setup } from "../../src/live/Setup.vibe"
import { bin, spawn } from "../cli/repo.ts"
import { makeOwnWith } from "../native/own.ts"
import { commit, git, repository, temporary } from "../native/repo.ts"

const roots: Array<string> = []
const keep = (root: string) => {
  roots.push(root)
  return root
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true })
})
const env = { PATH: process.env.PATH }
const app = () =>
  keep(repository({
    "package.json": JSON.stringify({ name: "shop", scripts: { test: "node -e 'process.exit(0)'" } }),
    ".gitignore": "node_modules/\n.flows/\n"
  }))
const workflow = ".github/workflows/smithers-ci.yml"
const workspace = ".smithers/WORKSPACE.smithers"

describe("self-service CI setup", () => {
  it("previews a plain npm project, leaves original workflows intact, and runs the generated graph", async () => {
    const root = app()
    git(root, "remote", "add", "origin", "git@github.com:owner/shop.git")
    const first = await spawn(bin, ["setup", "--check"], root, env)
    expect(first.code, first.stderr).toBe(1)
    expect(first.stdout).toContain(workflow)
    expect(first.stdout).toContain("SMITHERS_CI_ENV_INPUTS")
    expect(first.stdout).toContain("inheritEnv")
    expect(first.stdout).toContain("SMITHERS_CI_CACHE")
    expect(first.stdout).toContain("modification times")
    expect(git(root, "status", "--porcelain")).toBe("")
    expect(await setup([], root, env)).toBe(0)
    expect(readFileSync(join(root, workspace), "utf8")).toContain("github.com/owner/shop.git")
    expect(readFileSync(join(root, workflow), "utf8")).toContain("check --fast")
    expect(await setup(["--check"], root, env)).toBe(0)
    git(root, "add", ".")
    git(root, "commit", "-m", "enable")
    const result = await spawn(bin, ["check", "--json", "--no-cache"], root, { ...env, HOME: keep(temporary("home")) })
    expect(result.code, result.stderr).toBe(0)
    expect(JSON.parse(result.stdout).results).toMatchObject([{ label: "//:test", status: "ran" }])
  }, 180000)

  it("reports root scripts separately from every original job before and after setup", async () => {
    const root = keep(repository({
      "package.json": JSON.stringify({ scripts: { lint: "echo lint", test: "echo test" } }),
      ".github/workflows/checks.yaml": [
        "on: push",
        "jobs:",
        "  verify:",
        "    permissions: { contents: write }",
        "    runs-on: ubuntu-latest",
        "    steps: [{run: echo verify}]",
        "  followup:",
        "    needs: verify",
        "    runs-on: ubuntu-latest",
        "    steps: [{run: echo downstream}]"
      ].join("\n"),
      ".github/workflows/invalid.yml": "jobs: [",
      ".github/workflows/removed.yml": "jobs: {}",
      ".github/workflows/empty.yml": "jobs: {}"
    }))
    rmSync(join(root, ".github/workflows/removed.yml"))
    expect(await setup(["--check"], root, env)).toBe(1)
    for (const [args, code] of [[["--hosted", "--check"], 1], [["--check"], 1], [[], 0], [["--check"], 0]] as const) {
      const result = await spawn(bin, ["setup", ...args], root, env)
      expect(result.code, result.stderr).toBe(code)
      expect(result.stdout).toContain("Root scripts only (cache off): test, lint")
      expect(result.stdout).toContain("Not imported: checks.yaml:verify, checks.yaml:followup")
      expect(result.stdout).toContain("Not imported: invalid.yml (jobs unknown)")
      expect(result.stdout).toContain("Not imported: empty.yml (jobs unknown)")
      expect(result.stdout).toContain("Not imported: removed.yml (jobs unknown)")
      expect(result.stdout).not.toContain("Not imported: smithers-ci.yml")
      expect(result.stdout).toContain("Keep existing checks required")
    }
    expect(readFileSync(join(root, workspace), "utf8")).not.toContain("echo downstream")
  }, 120000)

  it("reports a custom smithers-ci.yml in hosted mode without following linked workflows", async () => {
    const root = keep(repository({
      "package.json": JSON.stringify({ scripts: { test: "echo test" } }),
      [workflow]: "jobs: {custom: {runs-on: ubuntu-latest}}",
      ".github/workflows/link.yml": "jobs: {}"
    }))
    const linked = join(root, ".github/workflows/link.yml")
    rmSync(linked)
    symlinkSync(join(root, workflow), linked)
    expect(await setup(["--hosted", "--check"], root, env)).toBe(1)
    const result = await spawn(bin, ["setup", "--hosted", "--check"], root, env)
    expect(result.code, result.stderr).toBe(1)
    expect(result.stdout).toContain("Not imported: smithers-ci.yml:custom")
    expect(result.stdout).toContain("Not imported: link.yml (jobs unknown)")
    expect(result.stdout).not.toContain("link.yml:custom")
    expect(existsSync(join(root, workspace))).toBe(false)
  }, 60000)

  it("never runs scripts during setup and never overwrites existing workflows or follows symlinks", async () => {
    const root = app()
    const outside = keep(temporary("outside"))
    writeFileSync(join(root, "package.json"), "{\"scripts\":{\"test\":\"touch marker\"}}")
    symlinkSync(outside, join(root, ".github"))
    expect(await setup([], root, env)).toBe(4)
    expect(existsSync(join(outside, "workflows"))).toBe(false)
    rmSync(join(root, ".github"))
    mkdirSync(join(root, ".github/workflows"), { recursive: true })
    writeFileSync(join(root, workflow), "mine")
    expect(await setup([], root, env)).toBe(4)
    expect(readFileSync(join(root, workflow), "utf8")).toBe("mine")
    expect(existsSync(join(root, workspace))).toBe(false)
    expect(existsSync(join(root, "marker"))).toBe(false)
    expect(await setup(["--hosted", "--hosted"], root, env)).toBe(2)
    expect(await setup(["--unexpected"], root, env)).toBe(2)
  })

  it("refuses a conflicting workflow created after the first file is written", async () => {
    const root = app()
    const progress = vi.spyOn(console, "log").mockImplementation((line) => {
      if (line === "Added " + workspace) {
        mkdirSync(join(root, ".github/workflows"), { recursive: true })
        writeFileSync(join(root, workflow), "concurrent edit")
      }
    })
    try {
      expect(await setup([], root, env)).toBe(4)
      expect(readFileSync(join(root, workflow), "utf8")).toBe("concurrent edit")
    } finally {
      progress.mockRestore()
    }
  })

  it("refuses ambiguous and incomplete checkouts and keeps hand-written workspaces intact", async () => {
    const empty = keep(temporary("empty"))
    expect(await setup([], empty, env)).toBe(4)
    git(empty, "init", "-q")
    expect(await setup([], empty, env)).toBe(4)
    const root = keep(repository({ "lib/PACKAGE.vibe": "// targets" }))
    expect(await setup([], root, env)).toBe(4)
    writeFileSync(join(root, "WORKSPACE.ts"), "// external")
    expect(await setup(["--hosted", "--check"], root, env)).toBe(1)
    expect(await setup([], root, env)).toBe(0)
    expect(readFileSync(join(root, "WORKSPACE.ts"), "utf8")).toBe("// external")
    mkdirSync(join(root, ".smithers"), { recursive: true })
    writeFileSync(join(root, workspace), "// extra")
    expect(await setup([], root, env)).toBe(4)
    const invalid = keep(repository({ "package.json": "{" }))
    expect(await setup(["--hosted"], invalid, env)).toBe(4)
    expect(await setup(["--check"], app(), env)).toBe(1)
  })

  it("generates the hosted flow and trigger idempotently without GitHub credentials", async () => {
    const root = app()
    git(root, "remote", "add", "origin", "ssh://git@github.com/owner/Shop.git/")
    const run = await spawn(bin, ["setup", "--hosted"], root, env)
    expect(run.code, run.stderr).toBe(0)
    expect(readFileSync(join(root, workspace), "utf8")).toContain("github.com/owner/shop.git")
    expect(readFileSync(join(root, ".smithers/workflows/ci.ts"), "utf8")).toContain("npm run test")
    expect(readFileSync(join(root, ".smithers/factory.json"), "utf8")).toContain("github.pull_request")
    expect(existsSync(join(root, workflow))).toBe(false)
    expect(await setup(["--hosted", "--check"], root, env)).toBe(0)
    git(root, "add", ".")
    git(root, "commit", "-m", "hosted")
    const revision = git(root, "rev-parse", "HEAD").trim()
    const replay = await spawn(bin, ["reproduce", revision, "--json"], root, { ...env, HOME: keep(temporary("home")) })
    expect(replay.code, replay.stderr).toBe(0)
    expect(JSON.parse(replay.stdout).results).toMatchObject([{ label: "//:test", status: "ran" }])
    writeFileSync(join(root, ".smithers/workflows/ci.vibe"), "// own flow")
    expect(await setup(["--hosted"], root, env)).toBe(4)
    rmSync(join(root, ".smithers/workflows/ci.vibe"))
    writeFileSync(join(root, ".smithers/factory.json"), "{}")
    expect(await setup(["--hosted"], root, env)).toBe(4)
  }, 180000)
})

describe("failure reproduction", () => {
  it("reruns the failing target only and never publishes diagnostics to Actions", async () => {
    const root = keep(makeOwnWith("true"))
    const home = keep(temporary("home"))
    mkdirSync(join(root, "node_modules/@smthrs"), { recursive: true })
    symlinkSync(
      fileURLToPath(new URL("../../node_modules/@smthrs/targets", import.meta.url)),
      join(root, "node_modules/@smthrs/targets")
    )
    const revision = commit(root, "break c", { "c.sh": "exit 1\n" })
    const run = (...args: Array<string>) =>
      spawn(bin, args, root, { ...env, HOME: home, GITHUB_STEP_SUMMARY: join(home, "summary") })
    const failed = await run("check", "--json")
    expect(failed.code, failed.stderr).toBe(1)
    const summary = readFileSync(join(home, "summary"), "utf8")
    const diagnostic = { ...env, HOME: home, GITHUB_STEP_SUMMARY: join(home, "summary") }
    expect(await reproduce([], root, diagnostic)).toBe(1)
    expect(await reproduce(["--json", "--json"], root, diagnostic)).toBe(2)
    expect(await reproduce([revision, revision], root, diagnostic)).toBe(2)
    expect(await reproduce(["-f"], root, diagnostic)).toBe(2)
    expect(await reproduce(["", "--json"], root, diagnostic)).toBe(2)
    const repeat = await run("reproduce", "--json")
    expect(repeat.code, repeat.stderr).toBe(1)
    expect(JSON.parse(repeat.stdout)).toMatchObject({
      revision,
      kind: "reproduce",
      ok: false,
      results: [{ label: "//:c", status: "failed" }]
    })
    expect(readFileSync(join(home, "summary"), "utf8")).toBe(summary)
    writeFileSync(join(root, "c.sh"), "exit 0\n")
    expect((await run("reproduce", revision)).code).toBe(4)
    expect((await run("reproduce")).code).toBe(4)
    expect((await run("reproduce", "--remote")).code).toBe(2)
    const fresh = commit(root, "fix c", { "c.sh": "exit 0\n" })
    expect(await reproduce([fresh, "--json"], root, diagnostic)).toBe(0)
    const full = await run("reproduce", fresh, "--json")
    expect(full.code, full.stderr).toBe(0)
    expect(JSON.parse(full.stdout).results).toHaveLength(3)
  }, 240000)

  it("bounds receipt data and never executes a pattern, option, or control character as a label", async () => {
    const state = keep(temporary("receipt"))
    const revision = "a".repeat(40)
    const fingerprint = "b".repeat(64)
    const read = (version = "node") =>
      Effect.runPromise(
        Effect.provide(reproduceTargets(state, revision, fingerprint, version, undefined, false), NodeServices.layer)
      )
    const data = { version: 1, revision, fingerprint, runtime: "node" }
    const path = join(state, "last-failure.json")
    const save = (status: string, label = "//:test") =>
      Effect.runPromise(
        Effect.provide(
          Effect.scoped(rememberFailure(state, revision, fingerprint, "node", [{ status, label }])),
          NodeServices.layer
        )
      )
    const verify = (requested?: string, dirty = false) =>
      Effect.runPromise(
        Effect.provide(reproduceTargets(state, revision, fingerprint, "node", requested, dirty), NodeServices.layer)
      )
    await expect(verify()).rejects.toBeDefined()
    await expect(verify(revision, true)).rejects.toBeDefined()
    await expect(verify("c".repeat(40))).rejects.toBeDefined()
    expect(await verify(revision)).toBeUndefined()
    await expect(save("failed", "--untrusted")).rejects.toBeDefined()
    await expect(save("failed", "//:" + "a".repeat(262144))).rejects.toBeDefined()
    mkdirSync(path)
    await expect(verify()).rejects.toBeDefined()
    rmSync(path, { recursive: true })
    await save("ran")
    expect(existsSync(path)).toBe(false)
    await save("failed")
    expect(await read()).toEqual(["//:test"])
    await expect(read("different")).rejects.toBeDefined()
    for (
      const failed of [
        [],
        ["--help"],
        ["//..."],
        ["//:bad*"],
        ["//:x:y"],
        ["bad"],
        Array.from({ length: 257 }, (_, i) => "//:a" + i),
        ...Array.from({ length: 32 }, (_, i) => ["//:test" + String.fromCharCode(i)])
      ]
    ) {
      writeFileSync(path, JSON.stringify({ ...data, failed }))
      await expect(read()).rejects.toBeDefined()
    }
    for (const malformed of ["{", " ".repeat(262145)]) {
      writeFileSync(path, malformed)
      await expect(read()).rejects.toBeDefined()
    }
  })
})
