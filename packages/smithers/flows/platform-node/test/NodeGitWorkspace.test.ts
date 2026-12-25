import { NamedWorkspace } from "@smthrs/sandbox"
import * as Effect from "effect/Effect"
import { execFileSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as wait } from "node:timers/promises"
import { describe, expect, it, onTestFinished } from "vitest"
import { NodeGitWorkspace } from "../src/index.ts"
import { operations } from "../src/internal/GitWorkspace.vibe"
import { openRepository } from "../src/internal/GitWorkspaceHost.ts"
import { isolated } from "../src/internal/GitWorkspaceSandbox.ts"

const unsupported = process.platform !== "darwin" && process.platform !== "linux"

it("shares the service and failure identities exported by the sandbox package", () => {
  expect(NodeGitWorkspace.Worktrees).toBe(NamedWorkspace.Service)
  expect(NodeGitWorkspace.WorkspaceFailure).toBe(NamedWorkspace.WorkspaceFailure)
})

it("requires an explicit trust decision before opening the catalog", () => {
  const repository: NodeGitWorkspace.TrustedRepository = { cwd: "missing", trust: "trusted-git-cow" }
  Reflect.deleteProperty(repository, "trust")
  expect(() => NodeGitWorkspace.workspace(repository)).toThrow(/trusted local repository/)
})

const checkout = () => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "smthrs-git-")))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const repository = { cwd, trust: "trusted-git-cow" } as const
  const git = (...args: Array<string>) =>
    execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
      cwd,
      env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      encoding: "utf8"
    }).trim()
  const commit = () => git("-c", "user.name=Fixture", "-c", "user.email=tests@example.invalid", "commit", "-qm", "base")
  git("init", "--quiet")
  // Symlink-only trees allow exercising Git publication even on Linux CI
  // volumes without reflink support for regular files.
  symlinkSync("target", join(cwd, "alias"))
  git("add", "alias")
  commit()
  const state = join(cwd, ".git", "smithers-ci")
  return { cwd, state, git, commit, repository, local: NodeGitWorkspace.workspace(repository) }
}

describe.skipIf(unsupported)("trusted Git workspaces", () => {
  it("shares committed views between the service and synchronous adapter", async () => {
    const { cwd, local, repository } = checkout()
    expect(local.list()).toEqual([])
    const view = await Effect.runPromise(
      Effect.flatMap(NamedWorkspace.Service, (catalog) => catalog.create("public", "HEAD")).pipe(
        Effect.provide(NodeGitWorkspace.layer(repository))
      )
    )
    expect(local.list()).toEqual([view])
    writeFileSync(join(view.path, "delta"), "new content")
    expect(() => local.remove("public")).toThrow(/edits/)
    const patch = local.exportPatch("public", "export.patch")
    expect(readFileSync(patch.output, "utf8")).toContain("+new content")
    expect(patch.base).toBe(view.base)
    rmSync(join(view.path, "delta"))
    local.remove("public")
    expect(existsSync(view.path)).toBe(false)

    // Missing bases cannot be silently replaced with ordinary copies.
    const host = openRepository(cwd)
    const plan = host.plan("missing", "HEAD")
    for (const mac of [true, false]) {
      expect(() => host.populate({ ...plan, mac })).toThrow()
    }
    expect(local.list()).toEqual([])
  })

  it("keeps the shared base until the last clean checkout is removed", () => {
    const { cwd, state, local, git } = checkout()
    expect(() => openRepository(cwd).inspect("missing")).toThrow(
      expect.objectContaining({ _tag: "GitMissing", name: "Error", message: "Unknown worktree missing" })
    )
    expect(() => local.inspect("missing")).toThrow(/Unknown worktree/)
    expect(() => local.create("../escape", "HEAD")).toThrow(/lowercase/)
    const first = local.create("first", "HEAD")
    expect(() => local.create("first", "HEAD")).toThrow(/already in use/)
    const next = local.create("next", first.base)
    expect(next.sharedSourceBytes).toBe(Buffer.byteLength("target"))
    const base = join(state, "bases", first.base)
    local.remove("first")
    expect(existsSync(base)).toBe(true)

    git("-C", next.path, "update-index", "--skip-worktree", "alias")
    expect(local.inspect("next").removable).toBe(false)
    git("-C", next.path, "update-index", "--no-skip-worktree", "alias")
    writeFileSync(join(cwd, ".git", "info", "exclude"), "*.ignored\n")
    const ignored = join(next.path, "output.ignored")
    writeFileSync(ignored, "private")
    expect(local.inspect("next")).toMatchObject({ ignoredBytes: 7, ignoredFiles: 1, removable: false })
    rmSync(ignored)
    local.remove("next")
    expect(existsSync(base)).toBe(false)
  })

  it("counts deletions without following links and verifies patches before publication", () => {
    const { cwd, git, local } = checkout()
    const { path } = local.create("worker", "HEAD")
    expect(() => local.exportPatch("worker", "empty.patch")).toThrow(/No changes/)
    rmSync(join(path, "alias"))
    expect(local.inspect("worker")).toMatchObject({ edits: 1, changedBytes: 0, removable: false })
    git("config", "apply.whitespace", "fix")
    writeFileSync(join(path, "text"), "preserve trailing space \n")
    expect(() => local.exportPatch("worker", "rewrite.patch")).toThrow(/Could not verify/)
    expect(existsSync(join(cwd, "rewrite.patch"))).toBe(false)
    git("config", "--unset", "apply.whitespace")
    const { output } = local.exportPatch("worker", "retry.patch")
    git("apply", "--index", output)
    expect(git("ls-files")).toBe("text")
    expect(readFileSync(join(cwd, "text"), "utf8")).toBe("preserve trailing space \n")
  })

  it("rejects gitlinks before publishing and allows retrying at the parent commit", () => {
    const { git, local, commit } = checkout()
    const base = git("rev-parse", "HEAD")
    git("update-index", "--add", "--cacheinfo", "160000," + base + ",nested")
    commit()
    expect(() => local.create("worker", "HEAD")).toThrow(/unsupported submodules/)
    expect(local.list()).toEqual([])
    expect(local.create("worker", base).base).toBe(base)
  })

  it("rejects redirected metadata and replaced worktree identities", () => {
    const { cwd, local, state } = checkout()
    const metadata = join(state, "metadata")
    mkdirSync(state)
    symlinkSync(cwd, metadata)
    expect(() => local.list()).toThrow(/redirected/)
    expect(() => local.create("worker", "HEAD")).toThrow(/redirected/)
    rmSync(metadata)
    const { base, path } = local.create("worker", "HEAD")
    const record = join(metadata, "worker.base")
    writeFileSync(record, "HEAD")
    expect(() => local.remove("worker")).toThrow(/identity changed/)
    writeFileSync(record, base)
    renameSync(join(path, ".git"), join(path, ".original"))
    mkdirSync(join(path, ".git"))
    expect(() => local.remove("worker")).toThrow(/identity changed/)
    expect(existsSync(join(path, ".original"))).toBe(true)
  })

  it("distinguishes a corrupt SQLite lease from another active writer", () => {
    const { cwd, local, state } = checkout()
    const release = openRepository(cwd).lock("worker")
    try {
      expect(() => local.create("worker", "HEAD")).toThrow(/locked by another/)
    } finally {
      release()
    }
    writeFileSync(join(state, "metadata", "worker.sqlite"), "not a database")
    expect(() => local.create("worker", "HEAD")).toThrow(/not a database/)
  })

  it("rolls back Git registration and only discards a base owned by the failed publication", () => {
    const { local, git, state } = checkout()
    const metadata = join(state, "metadata")
    mkdirSync(metadata, { recursive: true })
    // A dangling symlink fails exclusive publication after Git has added the checkout.
    const record = join(metadata, "worker.base")
    symlinkSync("missing", record)
    const before = git("worktree", "list", "--porcelain")
    expect(() => local.create("worker", "HEAD")).toThrow(/EEXIST/)
    expect(git("worktree", "list", "--porcelain")).toBe(before)
    expect(readdirSync(join(state, "bases"))).toEqual([])
    expect(readdirSync(join(state, "views"))).toEqual([])
    const sibling = local.create("sibling", "HEAD")
    expect(() => local.create("worker", "HEAD")).toThrow(/EEXIST/)
    expect(readdirSync(join(state, "bases"))).toEqual([sibling.base])
    rmSync(record)
    expect(local.create("worker", "HEAD").removable).toBe(true)
  })

  it("refuses unsupported volumes and low space before checkout, releasing both leases", () => {
    const { cwd, state, local } = checkout()
    const create = (probe: Parameters<typeof openRepository>[1]) =>
      Effect.runSync(operations(openRepository(cwd, probe)).create("worker", "HEAD"))
    expect(() => create(() => ({ platform: "darwin", type: 0, free: 0 }))).toThrow(/APFS/)
    expect(() => create(() => ({ platform: "freebsd", type: 0, free: 0 }))).toThrow(/reflink-capable Linux/)
    expect(() => create(() => ({ platform: "linux", type: 0, free: 0 }))).toThrow(/Low disk space/)
    expect(() =>
      create(() => {
        throw "unknown volume error"
      })
    ).toThrow(/Workspace operation failed/)
    expect(readdirSync(join(state, "bases"))).toEqual([])
    expect(local.create("worker", "HEAD").removable).toBe(true)
  })

  it("persists only validated workers and never runs a session command without isolation", () => {
    const { cwd, local } = checkout()
    const { path } = local.create("worker", "HEAD")
    const host = openRepository(cwd)
    expect(() => local.exec("worker", ["true"])).toThrow(/Start/)
    for (const count of [0, 129, 1.5]) expect(() => local.start("worker", count)).toThrow(/workers/)
    const engine = process.platform === "darwin" ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap"
    const available = existsSync(engine) && isolated(path, ["/usr/bin/true"], 2) === 0
    const edit = join(path, "edit")
    if (available) {
      local.start("worker", 2)
      expect(local.exec("worker", ["/bin/sh", "-c", "echo $SMITHERS_CI_WORKERS > edit; exit 27"])).toBe(27)
      expect(readFileSync(edit, "utf8")).toBe("2\n")
      rmSync(edit)
      const outside = join(cwd, "outside")
      expect(local.exec("worker", ["/usr/bin/touch", outside])).not.toBe(0)
      expect(existsSync(outside)).toBe(false)
    } else {
      expect(() => local.start("worker", 2)).toThrow(/isolation/)
      expect(host.workers("worker")).toBeUndefined()
      // A previously valid session can outlive its isolation runtime.
      host.start("worker", 2)
      const run = () => local.exec("worker", ["/usr/bin/touch", "edit"])
      if (existsSync(engine)) expect(run()).not.toBe(0)
      else expect(run).toThrow(/isolation/)
      expect(existsSync(edit)).toBe(false)
    }
    expect(host.workers("worker")).toBe(2)
    expect(() => local.exec("worker", [])).toThrow(/executable/)
    expect(() => local.exec("worker", ["-p"])).toThrow(/executable/)
    expect(() => local.remove("worker")).toThrow(/active session/)
    local.stop("worker")
    expect(host.workers("worker")).toBeUndefined()
    expect(local.inspect("worker").removable).toBe(true)
  })

  it("stops a stalled command and its child before releasing the workspace lease", async ({ skip }) => {
    const { cwd, local } = checkout()
    const { path } = local.create("worker", "HEAD")
    const engine = process.platform === "darwin" ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap"
    if (!existsSync(engine) || isolated(path, ["/usr/bin/true"], 1) !== 0) return skip()
    const runtime = { platform: process.platform, exists: existsSync, timeoutMs: 1000 }
    expect(() => isolated(path, ["true"], 1, { ...runtime, timeoutMs: 0 })).toThrow(/timeout/)
    const catalog = operations(openRepository(cwd), runtime)
    local.start("worker", 1)
    const script = "trap '' TERM; (sleep 2; echo leaked > leaked) & echo ready > started; wait"
    expect(Effect.runSync(catalog.exec("worker", ["/bin/sh", "-c", script]))).toBe(124)
    expect(readFileSync(join(path, "started"), "utf8")).toBe("ready\n")
    local.stop("worker")
    await wait(2200)
    expect(existsSync(join(path, "leaked"))).toBe(false)
  }, 20000)

  it("cleans up the macOS profile scratch directory if sandbox-exec disappears", () => {
    const { cwd, local } = checkout()
    const { path } = local.create("worker", "HEAD")
    let scratch = ""
    const catalog = operations(openRepository(cwd), {
      platform: "darwin",
      exists: (file) => file === "/usr/bin/sandbox-exec",
      launch: (engine, args, options) => {
        scratch = String(options.env?.TMPDIR)
        expect(existsSync(scratch)).toBe(true)
        expect(engine).toBe("/usr/bin/sandbox-exec")
        expect(args).toContain("SCRATCH=" + scratch)
        expect(args).toContain("ROOT=" + path)
        expect(args).toContain("GIT=" + join(path, ".git"))
        return { error: new Error("engine disappeared"), status: null }
      }
    })
    expect(() => Effect.runSync(catalog.start("worker", 2))).toThrow(/engine disappeared/)
    expect(existsSync(scratch)).toBe(false)
    expect(local.inspect("worker").started).toBe(false)
  })

  it("refuses missing and interrupted Linux isolation without retrying unconfined", () => {
    const { cwd, local } = checkout()
    const { path } = local.create("worker", "HEAD")
    let installed = false
    const launches: Array<string> = []
    expect(() =>
      isolated(path, ["/usr/bin/true"], 2, {
        platform: "linux",
        exists: () => false,
        launch: () => {
          throw new Error("unexpected launch")
        }
      })
    ).toThrow(expect.objectContaining({ _tag: "GitIsolation", name: "Error" }))
    const catalog = operations(openRepository(cwd), {
      platform: "linux",
      exists: (file) => installed && file !== "/lib64",
      launch: (engine, args, options) => {
        launches.push(engine)
        expect(options.env?.HOME).toBe("/tmp")
        expect(args).toContain("--unshare-all")
        expect(args).toContain(path)
        expect(args).toContain("/usr")
        expect(args).not.toContain("/lib64")
        expect(args.slice(-2)).toEqual(["--", "/usr/bin/true"])
        return { status: null }
      }
    })
    expect(() => Effect.runSync(catalog.start("worker", 2))).toThrow(/No local isolation runtime/)
    expect(launches).toEqual([])
    installed = true
    expect(() => Effect.runSync(catalog.start("worker", 2))).toThrow(/Local isolation unavailable/)
    expect(launches).toEqual(["/usr/bin/bwrap"])
    expect(local.inspect("worker").started).toBe(false)
  })
})
