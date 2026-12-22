import { spawnSync } from "node:child_process"
import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { bin, commit, compilerCaches, head, read, remove, repository, snapshot, spawn, temporary } from "./repo.ts"

it("keeps private edits through a failed worktree export, retry and cleanup preview", async ({ onTestFinished }) => {
  const root = realpathSync(repository(["first"]))
  const home = temporary("worktree-home")
  onTestFinished(() => {
    remove(home)
    remove(root)
  })
  commit(root, "base", { ".gitignore": "*.ignored\n", "src/note.txt": "original\n" })
  const base = head(root)
  commit(root, "newer revision", { "src/note.txt": "newer\n" })
  const latest = head(root)
  const cwd = join(root, "src")
  writeFileSync(join(cwd, "note.txt"), "parent edit\n")
  const run = (...args: Array<string>) =>
    spawn(bin, ["worktree", ...args], cwd, {
      ...compilerCaches,
      HOME: home,
      TMPDIR: process.env.TMPDIR,
      PATH: process.env.PATH
    })
  const ok = async (...args: Array<string>) => {
    const result = await run(...args)
    expect(result.code, result.stderr).toBe(0)
    return result.stdout
  }
  expect(JSON.parse(await ok("list"))).toEqual([])
  const created = await run("create", "draft", "--from", base)
  // The command must roll back on Linux volumes that cannot clone files.
  if (
    process.platform === "linux" &&
    spawnSync("/bin/cp", ["--reflink=always", "note.txt", join(root, ".git", "reflink-probe")], { cwd }).status !== 0
  ) {
    expect(created.code).toBe(2)
    expect(created.stdout).toBe("")
    expect(created.stderr).toContain("cp")
    expect(JSON.parse(await ok("list"))).toEqual([])
    expect(existsSync(join(root, ".git", "smithers-ci", "bases", base))).toBe(false)
    return
  }
  expect(created.code, created.stderr).toBe(0)
  const draft = JSON.parse(created.stdout)
  expect(draft).toMatchObject({ base, name: "draft", removable: true, edits: 0 })
  const peer = JSON.parse(await ok("create", "peer", "--from", base))
  const note = join(draft.path, "src/note.txt")
  expect(read(note)).toBe("original\n")
  writeFileSync(note, "draft edit\n")
  const ignored = join(draft.path, "private.ignored")
  writeFileSync(ignored, "local data\n")
  const edits = snapshot(draft.path)
  const patch = join(cwd, "my changes.patch")
  writeFileSync(patch, "existing patch\n")
  const exportDraft = () => run("export", "draft", "--out", "my changes.patch")
  const blocked = await exportDraft()
  expect(blocked.code).toBe(2)
  expect(blocked.stderr).toContain("EEXIST")
  expect(read(patch)).toBe("existing patch\n")
  expect(snapshot(draft.path)).toEqual(edits)
  remove(patch)
  const exported = await exportDraft()
  expect(exported.code, exported.stderr).toBe(0)
  expect(exported.stdout).toContain(`Verified working tree patch at ${patch} against ${base}`)
  expect(exported.stdout).toContain("Excludes 1 ignored files")
  expect(read(patch)).toContain("-original\n+draft edit\n")
  expect(read(patch)).not.toContain("local data")
  expect(statSync(patch).mode & 0o077).toBe(0)
  expect(JSON.parse(await ok("cleanup", "--dry-run"))).toEqual([peer])
  const refused = await run("remove", "draft")
  expect(refused.code).toBe(2)
  expect(refused.stderr).toContain("edits or ignored files")
  expect(snapshot(draft.path)).toEqual(edits)
  expect(read(join(peer.path, "src/note.txt"))).toBe("original\n")
  const shared = join(root, ".git", "smithers-ci", "bases", base)
  await ok("remove", "peer")
  expect(existsSync(shared)).toBe(true)
  writeFileSync(note, "original\n")
  expect(JSON.parse(await ok("list"))).toMatchObject([{ name: "draft", edits: 0, ignoredFiles: 1, removable: false }])
  remove(ignored)
  await ok("remove", "draft")
  expect(existsSync(shared)).toBe(false)
  expect(JSON.parse(await ok("list"))).toEqual([])
  expect(head(root)).toBe(latest)
  expect(read(join(cwd, "note.txt"))).toBe("parent edit\n")
  expect(read(patch)).toContain("+draft edit\n")
})
