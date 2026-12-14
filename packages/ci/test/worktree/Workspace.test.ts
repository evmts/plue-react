import { execFileSync, spawnSync } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, expect, it } from "vitest"
import { runWorkspaceCommand } from "../../src/worktree/Command.vibe"
import { workspace } from "../../src/worktree/Workspace.ts"

let root: string
const git = (cwd: string, ...args: Array<string>) =>
  execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, encoding: "utf8" })

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "smithers-local-")))
  git(root, "init", "-q")
  writeFileSync(join(root, "hello.txt"), "initial\n")
  writeFileSync(join(root, ".gitignore"), "*.ignored\n")
  symlinkSync("hello.txt", join(root, "alias"))
  git(root, "add", ".")
  git(root, "-c", "user.name=fixture", "-c", "user.email=ci@example.invalid", "commit", "-qm", "initial")
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

// Running the suite on an unsupported volume still exercises the failure
// contract. It is unsafe to silently turn a clone into an ordinary copy.
const canClone = (): boolean => {
  if (process.platform === "darwin") return true
  return spawnSync("/bin/cp", ["--reflink=always", "hello.txt", "clone"], { cwd: root }).status === 0
}

it("pins one base, keeps local and peer edits private and frees the final clean base", () => {
  const local = workspace(root)
  expect(local.list()).toEqual([])
  expect(existsSync(join(root, ".git", "smithers-ci"))).toBe(false)
  expect(() => local.create("../outside", "HEAD")).toThrow(/lowercase/)
  expect(() => local.inspect("unknown")).toThrow(/Unknown worktree/)
  if (!canClone()) {
    expect(() => local.create("one", "HEAD")).toThrow()
    expect(local.list()).toEqual([])
    return
  }
  writeFileSync(join(root, "hello.txt"), "parent edit")
  const a = local.create("alpha", "HEAD")
  const b = local.create("beta", a.base)
  const pinned = join(root, ".git", "smithers-ci", "bases", a.base)
  expect(a.base).toBe(b.base)
  expect(local.list().length).toBe(2)
  expect(a.sharedSourceBytes).toBeGreaterThan(0)
  expect(() => local.create("alpha", "HEAD")).toThrow(/already in use/)
  expect(readFileSync(join(a.path, "alias"), "utf8")).toBe("initial\n")
  expect(statSync(join(a.path, "hello.txt")).ino).not.toBe(statSync(join(b.path, "hello.txt")).ino)
  writeFileSync(join(a.path, "hello.txt"), "alpha edit")
  expect(readFileSync(join(b.path, "hello.txt"), "utf8")).toBe("initial\n")
  expect(readFileSync(join(root, "hello.txt"), "utf8")).toBe("parent edit")
  expect(local.inspect("alpha")).toMatchObject({ changedBytes: 10, edits: 1, removable: false })
  expect(() => local.remove("alpha")).toThrow(/edits/)
  writeFileSync(join(a.path, "hello.txt"), "initial\n")
  writeFileSync(join(a.path, "output.ignored"), "saved data")
  expect(local.inspect("alpha")).toMatchObject({ ignoredBytes: 10, ignoredFiles: 1 })
  expect(() => local.remove("alpha")).toThrow(/ignored files/)
  rmSync(join(a.path, "output.ignored"))
  local.remove("alpha")
  expect(existsSync(pinned)).toBe(true)
  git(b.path, "update-index", "--assume-unchanged", "hello.txt")
  expect(() => local.remove("beta")).toThrow(/edits/)
  git(b.path, "update-index", "--no-assume-unchanged", "hello.txt")
  local.remove("beta")
  expect(existsSync(pinned)).toBe(false)
  expect(local.list()).toEqual([])
})

it("round-trips binary edits, deletions and new files without changing the index or overwriting the patch", () => {
  if (!canClone()) return
  const local = workspace(root)
  const a = local.create("patch", "HEAD")
  expect(() => local.exportPatch("patch", "empty.patch")).toThrow(/No changes/)
  rmSync(join(a.path, "hello.txt"))
  writeFileSync(join(a.path, "binary"), Buffer.from([0, 2, 255]))
  writeFileSync(join(a.path, "local.ignored"), "sensitive fixture")
  const index = git(a.path, "status", "--porcelain")
  const result = local.exportPatch("patch", "changes.patch")
  expect(result.ignoredFiles).toBe(1)
  expect(readFileSync(result.output, "utf8")).not.toContain("sensitive fixture")
  expect(() => local.exportPatch("patch", "changes.patch")).toThrow(/EEXIST/)
  expect(git(a.path, "status", "--porcelain")).toBe(index)
  git(root, "apply", result.output)
  expect(existsSync(join(root, "hello.txt"))).toBe(false)
  expect(readFileSync(join(root, "binary"))).toEqual(Buffer.from([0, 2, 255]))
  expect(() => local.remove("patch")).toThrow(/edits/)
})

it("runs locally with no parent environment, no sibling access and no direct fallback", () => {
  if (!canClone()) return
  const local = workspace(root)
  const a = local.create("worker", "HEAD")
  const b = local.create("peer", "HEAD")
  expect(() => local.exec("worker", ["true"])).toThrow(/Start/)
  expect(() => local.start("worker", 0)).toThrow(/workers/)
  if (process.platform === "linux" && !existsSync("/usr/bin/bwrap")) {
    expect(() => local.start("worker", 1)).toThrow(/isolation/)
    return
  }
  local.start("worker", 2)
  expect(() => local.exec("worker", ["-p"])).toThrow(/executable/)
  expect(() => local.remove("worker")).toThrow(/active session/)
  expect(
    local.exec("worker", [
      "/bin/sh",
      "-c",
      "test \"$SMITHERS_CI_WORKERS\" = 2 && test -z \"$USER\" && echo local > edit"
    ])
  ).toBe(0)
  expect(readFileSync(join(a.path, "edit"), "utf8")).toBe("local\n")
  symlinkSync(join(b.path, "hello.txt"), join(a.path, "escape"))
  expect(local.exec("worker", ["/bin/sh", "-c", "cat escape >/dev/null"])).not.toBe(0)
  expect(local.exec("worker", ["/bin/sh", "-c", "echo write > escape"])).not.toBe(0)
  expect(readFileSync(join(b.path, "hello.txt"), "utf8")).toBe("initial\n")
  expect(local.exec("worker", ["/bin/sh", "-c", "exit 32"])).toBe(32)
  local.stop("worker")
  expect(workspace(root).inspect("worker")).toMatchObject({ started: false, edits: 2, removable: false })
})

it("refuses a concurrent writer while another workspace command holds a lease", () => {
  const local = workspace(root)
  mkdirSync(join(root, ".git", "smithers-ci", "metadata"), { recursive: true })
  const db = new DatabaseSync(join(root, ".git", "smithers-ci", "metadata", "worker.sqlite"))
  try {
    db.exec("BEGIN IMMEDIATE")
    expect(() => local.create("worker", "HEAD")).toThrow(/Worktree locked by another operation/)
  } finally {
    db.close()
  }
})

it("releases both leases and staging directories after a failed operation", async () => {
  const command = (...argv: Array<string>) => runWorkspaceCommand(argv, root, {})
  const state = join(root, ".git", "smithers-ci")
  const pending = () => readdirSync(state).filter((name) => name.startsWith(".prepare-"))
  expect(await command("worktree", "create", "temp", "--from", "missing-ref")).toBe(2)
  expect(pending()).toEqual([])
  if (!canClone()) return
  const view = workspace(root).create("temp", "HEAD")
  expect(await command("worktree", "export", "temp", "--out", "empty.patch")).toBe(2)
  expect(pending()).toEqual([])
  writeFileSync(join(view.path, "hello.txt"), "export me")
  expect(await command("worktree", "export", "temp", "--out", "changed.patch")).toBe(0)
  expect(pending()).toEqual([])
  expect(readFileSync(join(root, "changed.patch"), "utf8")).toContain("+export me")
  if (process.platform === "darwin") {
    expect(await command("sandbox", "start", "temp", "--local", "--workers", "0")).toBe(2)
    expect(await command("sandbox", "start", "temp", "--local", "--workers", "2")).toBe(0)
    expect(await command("sandbox", "exec", "temp", "--", "/bin/sh", "-c", "exit 27")).toBe(27)
    expect(await command("sandbox", "stop", "temp")).toBe(0)
  }
  expect(await command("worktree", "remove", "temp")).toBe(2)
  expect(readFileSync(join(view.path, "hello.txt"), "utf8")).toBe("export me")
})

it("drives help, validation, lookup and cleanup through the CLI adapter", async () => {
  const command = (...argv: Array<string>) => runWorkspaceCommand(argv, root, {})
  expect(await command("worktree", "--help")).toBe(0)
  expect(await command("sandbox", "start", "test")).toBe(2)
  expect(await command("worktree", "remove")).toBe(2)
  expect(await command("worktree", "unknown", "test")).toBe(2)
  expect(await command("worktree", "list")).toBe(0)
  if (!canClone()) return
  expect(await command("worktree", "create", "test", "--from", "HEAD")).toBe(0)
  expect(await command("worktree", "cleanup", "--dry-run")).toBe(0)
  expect(await command("worktree", "remove", "test")).toBe(0)
})

it.runIf(process.platform === "darwin")(
  "keeps replay commands confined across subprocesses and sibling symlinks",
  async () => {
    const { macReplay } = await import("../../src/worktree/Sandbox.ts")
    const copy = mkdtempSync(join(root, "writable-"))
    const shared = mkdtempSync(join(root, "read-only-"))
    writeFileSync(join(shared, "input"), "readonly")
    symlinkSync(join(root, "hello.txt"), join(copy, "escape"))
    const run = (script: string) => {
      const [cmd, ...args] = macReplay([shared], [copy], copy, ["/bin/sh", "-c", script])
      return spawnSync(cmd, args, { cwd: copy, env: { PATH: "/usr/bin:/bin" } }).status
    }
    expect(run("cat " + shared + "/input > output")).toBe(0)
    expect(readFileSync(join(copy, "output"), "utf8")).toBe("readonly")
    expect(run("cat escape")).not.toBe(0)
    expect(run("echo changed > escape")).not.toBe(0)
    expect(run("echo changed > " + shared + "/input")).not.toBe(0)
    expect(readFileSync(join(root, "hello.txt"), "utf8")).toBe("initial\n")
    expect(readFileSync(join(shared, "input"), "utf8")).toBe("readonly")
  }
)
