import { NodeGitWorkspace } from "@smthrs/platform-node"
import children, { execFileSync, spawnSync } from "node:child_process"
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { macRoot } from "../../src/replay/ReplayRoot.ts"
import { runWorkspaceCommand } from "../../src/worktree/Command.vibe"
import { macProgram, macReplay } from "../../src/worktree/Sandbox.ts"
import { workspace } from "../../src/worktree/Workspace.ts"

const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
  }).trim()

const commit = (cwd: string) =>
  git(cwd, "-c", "user.name=fixture", "-c", "user.email=ci@example.invalid", "commit", "-qm", "fixture")

let root: string
let state: string
const command = (...argv: Array<string>) => runWorkspaceCommand(argv, root, {})

// A symlink-only commit exercises the real checkout on Linux volumes that
// cannot reflink regular files. Edits can still include arbitrary file data.
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "smithers-views-")))
  state = join(root, ".git", "smithers-ci")
  git(root, "init", "-q")
  symlinkSync("target", join(root, "alias"))
  git(root, "add", "alias")
  commit(root)
})

afterEach(() => {
  vi.restoreAllMocks()
  syncBuiltinESMExports()
  rmSync(root, { recursive: true, force: true })
})

it("previews only removable views and keeps the pinned base until its last user leaves", async () => {
  const local = workspace(root)
  expect(await command("worktree", "create", "one")).toBe(0)
  const one = local.inspect("one")
  expect(await command("worktree", "create", "two", "--from", one.base)).toBe(0)
  const two = local.inspect("two")
  expect(two).toMatchObject({ base: one.base, sharedSourceBytes: 6, removable: true })
  expect(() => local.create("one", "HEAD")).toThrow(/already in use/)
  const base = join(state, "bases", one.base)
  git(one.path, "update-index", "--skip-worktree", "alias")
  expect(() => local.remove("one")).toThrow(/edits/)
  const output = vi.spyOn(console, "log")
  expect(await command("worktree", "cleanup", "--dry-run")).toBe(0)
  expect(JSON.parse(output.mock.calls.at(-1)?.[0])).toEqual([two])
  expect(await command("worktree", "list")).toBe(0)
  expect(JSON.parse(output.mock.calls.at(-1)?.[0])).toHaveLength(2)
  expect(await command("worktree", "remove", "two")).toBe(0)
  expect(existsSync(base)).toBe(true)
  git(one.path, "update-index", "--no-skip-worktree", "alias")
  local.remove("one")
  expect(existsSync(base)).toBe(false)
  expect(local.list()).toEqual([])
})

it("protects staged-only edits while exporting only working files and deletions", async () => {
  const local = workspace(root)
  const view = local.create("source", "HEAD")
  writeFileSync(join(root, ".git", "info", "exclude"), "*.ignored\n")
  const staged = join(view.path, "staged")
  writeFileSync(staged, "index only")
  git(view.path, "add", "staged")
  rmSync(staged)
  expect(local.inspect("source")).toMatchObject({ edits: 0, removable: false })
  expect(() => local.remove("source")).toThrow(/edits/)
  expect(() => local.exportPatch("source", "empty.patch")).toThrow(/No changes/)
  writeFileSync(join(view.path, "local.ignored"), "private")
  rmSync(join(view.path, "alias"))
  const bytes = Buffer.from([0, 255, 0])
  writeFileSync(join(view.path, "binary"), bytes)
  expect(local.inspect("source")).toMatchObject({ edits: 2, changedBytes: 3, ignoredFiles: 1, ignoredBytes: 7 })
  expect(await command("worktree", "export", "source", "--out", "changes.patch")).toBe(0)
  expect(() => local.exportPatch("source", "changes.patch")).toThrow(/EEXIST/)
  expect(git(view.path, "show", ":staged")).toBe("index only")
  git(root, "apply", "--index", "changes.patch")
  expect(git(root, "ls-files")).toBe("binary")
  expect(readFileSync(join(root, "binary"))).toEqual(bytes)
})

it("rejects unsupported submodules before publishing a base and permits retry at a prior commit", () => {
  const local = workspace(root)
  const original = git(root, "rev-parse", "HEAD")
  git(root, "update-index", "--add", "--cacheinfo", "160000," + original + ",nested")
  commit(root)
  expect(() => local.create("worker", "HEAD")).toThrow(/unsupported submodules/)
  expect(local.list()).toEqual([])
  expect(local.create("worker", original).base).toBe(original)
})

it("refuses redirected metadata and reports a corrupt lease independently of lock contention", () => {
  const local = workspace(root)
  const meta = join(state, "metadata")
  mkdirSync(state)
  symlinkSync(root, meta)
  expect(() => local.list()).toThrow(/redirected/)
  expect(() => local.create("worker", "HEAD")).toThrow(/redirected/)
  rmSync(meta)
  mkdirSync(meta)
  writeFileSync(join(meta, "worker.sqlite"), "not a database")
  expect(() => local.create("worker", "HEAD")).toThrow(/not a database/)
})

it("rolls back a populated checkout and a fresh base if exclusive publication fails", () => {
  const local = workspace(root)
  const metadata = join(state, "metadata")
  mkdirSync(metadata, { recursive: true })
  // A dangling link is absent at lookup but occupied at exclusive creation.
  const record = join(metadata, "worker.base")
  symlinkSync("missing", record)
  const before = git(root, "worktree", "list", "--porcelain")
  expect(() => local.create("worker", "HEAD")).toThrow(/EEXIST/)
  expect(git(root, "worktree", "list", "--porcelain")).toBe(before)
  expect(fs.readdirSync(join(state, "bases"))).toEqual([])
  expect(fs.readdirSync(join(state, "views"))).toEqual([])
  expect(fs.readlinkSync(record)).toBe("missing")
  rmSync(record)
  expect(local.create("worker", "HEAD").removable).toBe(true)
})

it("preserves the view when its recorded commit or Git link is replaced", () => {
  const local = workspace(root)
  const view = local.create("worker", "HEAD")
  const base = join(state, "metadata", "worker.base")
  writeFileSync(base, "HEAD")
  expect(() => local.remove("worker")).toThrow(/identity changed/)
  writeFileSync(base, view.base)
  renameSync(join(view.path, ".git"), join(view.path, ".original"))
  mkdirSync(join(view.path, ".git"))
  expect(() => local.remove("worker")).toThrow(/identity changed/)
  expect(existsSync(join(view.path, ".original"))).toBe(true)
})

it("validates workers and handles persisted sessions even when the runtime is unavailable", async () => {
  const local = workspace(root)
  const view = local.create("worker", "HEAD")
  const session = join(state, "metadata", "worker.session")
  const workers = () => existsSync(session) ? Number(readFileSync(session, "utf8")) : undefined
  expect(() => local.exec("worker", ["true"])).toThrow(/Start/)
  for (const count of [0, 129, 1.5]) expect(() => local.start("worker", count)).toThrow(/workers/)
  expect(await command("sandbox", "start", "worker", "--local", "--workers", "0")).toBe(2)
  const engine = process.platform === "darwin" ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap"
  const available = existsSync(engine) && (process.platform === "darwin" ||
    spawnSync(engine, [
        "--unshare-all",
        "--ro-bind",
        "/usr",
        "/usr",
        "--ro-bind",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "/usr/bin/true"
      ]).status === 0)
  if (available) {
    expect(await command("sandbox", "start", "worker", "--local")).toBe(0)
    expect(workers()).toBe(1)
    local.stop("worker")
    expect(await command("sandbox", "start", "worker", "--local", "--workers", "2")).toBe(0)
    expect(await command("sandbox", "exec", "worker", "--", "/bin/sh", "-c", "exit 27")).toBe(27)
    expect(local.exec("worker", ["/bin/sh", "-c", "echo $SMITHERS_CI_WORKERS > edit"])).toBe(0)
    expect(readFileSync(join(view.path, "edit"), "utf8")).toBe("2\n")
  } else {
    expect(await command("sandbox", "start", "worker", "--local")).toBe(2)
    expect(() => local.start("worker", 2)).toThrow(/isolation/)
    expect(workers()).toBeUndefined()
    writeFileSync(session, "2")
    expect(await command("sandbox", "exec", "worker", "--", "/usr/bin/touch", "edit")).not.toBe(0)
    expect(existsSync(join(view.path, "edit"))).toBe(false)
  }
  expect(workers()).toBe(2)
  expect(() => local.exec("worker", [])).toThrow(/executable/)
  expect(() => local.exec("worker", ["-p"])).toThrow(/executable/)
  expect(() => local.remove("worker")).toThrow(/active session/)
  expect(await command("sandbox", "stop", "worker")).toBe(0)
  expect(workers()).toBeUndefined()
  local.stop("worker")
  expect(local.inspect("worker")).toMatchObject({ started: false, edits: available ? 1 : 0 })
})

it("rejects incomplete or unexpected workspace flags without publishing a new view", async () => {
  for (
    const argv of [
      ["worktree", "create", "worker", "--from"],
      ["worktree", "create", "worker", "--branch", "main"],
      ["worktree", "cleanup", "--dry-run", "worker"],
      ["worktree", "list", "worker"],
      ["worktree", "export", "worker", "--out", ""],
      ["worktree", "export", "worker", "--output", "ignored"],
      ["worktree", "remove", "worker", "--force"],
      ["sandbox", "start", "worker", "--local", "--workers"],
      ["sandbox", "start", "worker", "--local", "--other", "2"],
      ["sandbox", "exec", "worker", "echo"],
      ["sandbox", "stop", "worker", "--force"]
    ]
  ) expect(await command(...argv)).toBe(2)
  expect(existsSync(state)).toBe(false)
})

it("passes replay paths as data and limits writable roots to the explicit outputs", () => {
  const input = join(root, "source\") (allow default) (literal \"")
  const output = join(root, "output")
  const argv = macReplay([input], [output], output, ["/bin/sh", "-c", "echo replay"])
  expect(argv[0]).toBe("/usr/bin/sandbox-exec")
  expect(argv.slice(-6)).toEqual([
    "/usr/bin/env",
    "TMPDIR=" + output,
    "OPENSSL_CONF=/dev/null",
    "/bin/sh",
    "-c",
    "echo replay"
  ])
  const profile = argv[argv.indexOf("-p") + 1]
  expect(profile).not.toContain(root)
  expect(profile).toContain("(deny network*)")
  expect(profile).not.toContain("(allow network-")
  expect(argv.filter((arg) => arg.endsWith("=" + root))).toHaveLength(1)
  const key = (path: string) => argv.find((arg) => arg.endsWith("=" + path))?.split("=")[0]
  expect(profile).toContain(`(allow file-read* file-map-executable (subpath (param "${key(input)}")))`)
  expect(profile).toContain(`(allow file-read* file-write* file-map-executable (subpath (param "${key(output)}")))`)
})

it("restricts planner socket grants to the scratch directory and a matching machine lease root", () => {
  const machines = join(macRoot.directory, macRoot.prefix + "Ab3de6", "planner-machines")
  const replay = (path: string, planner: boolean) => macReplay([], [path], root, ["git", "status"], planner)
  expect(replay(machines, false).some((arg) => arg.startsWith("LEASES="))).toBe(false)
  const wrong = replay(machines + "/child", true)
  expect(wrong).toContain("SOCKET=" + root)
  expect(wrong.join("\n")).not.toContain("LEASES")
  const planner = replay(machines, true)
  expect(planner).toContain("LEASES=" + machines)
  expect(planner).toContain("SOCKET=" + root)
  const profile = planner[planner.indexOf("-p") + 1]
  for (const key of ["LEASES", "SOCKET"]) {
    expect(profile).toContain(`(local unix-socket (subpath (param "${key}")))`)
    expect(profile).toContain(`(remote unix-socket (subpath (param "${key}")))`)
  }
  const gitPath = "/Library/Developer/CommandLineTools/usr/bin/git"
  expect(planner.slice(-2)).toEqual([existsSync(gitPath) ? gitPath : "git", "status"])
  expect(macProgram("/usr/bin/git")).toBe(existsSync(gitPath) ? gitPath : "/usr/bin/git")
})

it("refuses to publish a patch when Git would rewrite its whitespace on apply", () => {
  const local = workspace(root)
  const view = local.create("worker", "HEAD")
  git(root, "config", "apply.whitespace", "fix")
  writeFileSync(join(view.path, "text"), "preserve trailing space \n")
  expect(() => local.exportPatch("worker", "rewrite.patch")).toThrow(/Could not verify/)
  expect(existsSync(join(root, "rewrite.patch"))).toBe(false)
  git(root, "config", "--unset", "apply.whitespace")
  const { output } = local.exportPatch("worker", "retry.patch")
  expect(readFileSync(output, "utf8")).toContain("+preserve trailing space \n")
})

// Host and Sandbox call Node directly, before an Effect service can inject a
// fault. Limit the overrides to the failing host probes and failed launches.
// Successful copies, Git writes and sandbox sessions above use real tools.
const onPlatform = (platform: NodeJS.Platform, test: () => void) => {
  const original = process.platform
  try {
    Object.defineProperty(process, "platform", { value: platform })
    test()
  } finally {
    Object.defineProperty(process, "platform", { value: original })
  }
}

it("releases the leases after low space or an unclassified volume probe failure", () => {
  const local = workspace(root)
  const volume = fs.statfsSync(root)
  const probe = vi.spyOn(fs, "statfsSync")
    .mockReturnValueOnce(Object.assign(volume, { bavail: 0 }))
    .mockImplementationOnce(() => {
      throw "unknown volume error"
    })
  syncBuiltinESMExports()
  expect(() => local.create("worker", "HEAD")).toThrow(/Low disk space/)
  expect(() => local.create("worker", "HEAD")).toThrow(/Workspace operation failed/)
  expect(fs.readdirSync(join(state, "bases"))).toEqual([])
  probe.mockRestore()
  syncBuiltinESMExports()
  expect(local.create("worker", "HEAD").removable).toBe(true)
})

it("refuses unsupported hosts before publishing and releases the name for a retry", () => {
  const local = workspace(root)
  onPlatform("freebsd", () => expect(() => local.create("worker", "HEAD")).toThrow(/reflink-capable Linux/))
  expect(local.list()).toEqual([])
  expect(fs.readdirSync(join(state, "bases"))).toEqual([])
  expect(local.create("worker", "HEAD").removable).toBe(true)
})

it("rejects a non-APFS volume on macOS and never publishes a failed clone", () => {
  const local = workspace(root)
  const volume = fs.statfsSync(root)
  vi.spyOn(fs, "statfsSync").mockReturnValueOnce(Object.assign(volume, { type: 0 }))
  syncBuiltinESMExports()
  onPlatform("darwin", () => expect(() => local.create("worker", "HEAD")).toThrow(/APFS/))
  const plan = NodeGitWorkspace.workspace({ cwd: root, trust: "trusted-git-cow" })
  expect(plan.list()).toEqual([])
  // Creation through the public adapter remains available after a refused probe.
  expect(plan.create("worker", "HEAD").removable).toBe(true)
  local.remove("worker")
  expect(local.list()).toEqual([])
})

// The supervisor starts outside the checkout. Only the isolation engine enters the view.
const supervisedLaunch = (
  [program, argv = [], options]: Parameters<typeof spawnSync>,
  engine: string,
  path: string
) => {
  expect(program).toBe(process.execPath)
  expect(options?.cwd).toBe("/")
  expect(argv.slice(0, 7)).toEqual(["-e", expect.any(String), "--", String(process.pid), "3600000", path, engine])
  const args = argv.slice(7)
  expect(args.at(-1)).toBe("/usr/bin/true")
  return { args, scratch: options?.env?.TMPDIR }
}

it("retains no session or scratch directory if sandbox-exec fails during startup", () => {
  const local = workspace(root)
  const { path } = local.create("worker", "HEAD")
  const engine = "/usr/bin/sandbox-exec"
  const launcher = "/Library/Developer/CommandLineTools/usr/bin/git"
  const exists = fs.existsSync
  vi.spyOn(fs, "existsSync").mockImplementation((file) => file === engine || file === launcher || exists(file))
  const launch = vi.spyOn(children, "spawnSync").mockReturnValue({
    pid: 0,
    output: [],
    stdout: "",
    stderr: "",
    status: null,
    signal: null,
    error: new Error("engine disappeared")
  })
  syncBuiltinESMExports()
  onPlatform("darwin", () => {
    expect(macProgram("git")).toBe(launcher)
    expect(macProgram("/usr/bin/git")).toBe(launcher)
    expect(() => local.start("worker", 1)).toThrow(/engine disappeared/)
  })
  expect(launch).toHaveBeenCalledTimes(1)
  const { args, scratch } = supervisedLaunch(launch.mock.calls[0]!, engine, path)
  expect(scratch).toBeTruthy()
  expect(args).toContain("SCRATCH=" + scratch)
  expect(args).toContain("ROOT=" + path)
  expect(args).toContain("GIT=" + join(path, ".git"))
  expect(exists(String(scratch))).toBe(false)
  expect(local.inspect("worker").started).toBe(false)
})

it("rejects missing and interrupted Linux runtimes without retrying outside isolation", () => {
  const local = workspace(root)
  const { path } = local.create("worker", "HEAD")
  const engine = "/usr/bin/bwrap"
  const exists = fs.existsSync
  let installed = false
  vi.spyOn(fs, "existsSync").mockImplementation((file) =>
    file === engine ? installed : file === "/lib64" ? false : exists(file)
  )
  const launch = vi.spyOn(children, "spawnSync").mockReturnValue({
    pid: 1,
    output: [],
    stdout: "",
    stderr: "",
    status: null,
    signal: "SIGTERM"
  })
  syncBuiltinESMExports()
  onPlatform("linux", () => {
    expect(() => local.start("worker", 2)).toThrow(/No local isolation runtime/)
    expect(launch).not.toHaveBeenCalled()
    installed = true
    expect(() => local.start("worker", 2)).toThrow(/Local isolation unavailable/)
  })
  expect(launch).toHaveBeenCalledTimes(1)
  const { args } = supervisedLaunch(launch.mock.calls[0]!, engine, path)
  expect(args).toContain("--unshare-all")
  expect(args).toContain(path)
  expect(args).not.toContain("/lib64")
  expect(local.inspect("worker").started).toBe(false)
})
