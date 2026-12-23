/**
 * The repository most cases start from is made by git once per test file and
 * written again for each later case: as git made it, and shared with no other.
 */
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, afterEach, describe, expect, it, vi } from "vitest"
import { changed, commit, git, head, read, remove, repository, snapshot, temporary } from "./repo.ts"

const made: Array<string> = []
const keep = (path: string): string => {
  made.push(path)
  return path
}
afterAll(() => made.forEach(remove))
afterEach(() => {
  vi.unstubAllEnvs()
})

describe("the repository the cases start from", () => {
  it("starts git once for a list of subjects it has made before", () => {
    const tools = keep(temporary("fixture-git"))
    const log = join(tools, "log")
    vi.stubEnv("GIT_TRACE", log)
    const started = (subjects: ReadonlyArray<string>): ReadonlyArray<string> => {
      writeFileSync(log, "")
      keep(repository(subjects))
      return read(log).trim().split("\n").filter((line) => line.includes("built-in: git "))
    }
    // One `init`, then an `add` and a `commit` for each subject.
    expect(started(["counted", "twice"])).toHaveLength(5)
    const again = started(["counted", "twice"])
    expect(again).toHaveLength(1)
    expect(again[0]).toContain("update-index --refresh")
    // Another list is another repository, which git makes.
    expect(started(["counted"])).toHaveLength(3)
  })

  it("is the one git made, with a clean index of its own", () => {
    const subjects = ["same one", "same two"]
    const first = keep(repository(subjects))
    const second = keep(repository(subjects))
    expect(second).not.toBe(first)
    // Asked before `git status`, which would refresh the index itself.
    expect(git(second, "diff-files", "--name-only")).toBe("")
    // The bytes and modes git wrote, but for the index, which records the inodes and times of each one's files.
    expect(changed(snapshot(first), snapshot(second))).toEqual([".git/index"])
    const before = snapshot(second)
    expect(git(second, "status", "--porcelain")).toBe("")
    expect(changed(before, snapshot(second))).toEqual([])
    expect(git(second, "log", "--reverse", "--format=%s").trim().split("\n")).toEqual(subjects)
    git(second, "fsck", "--strict")
  })

  it("keeps nothing a case does to another", () => {
    const subjects = ["apart"]
    const first = keep(repository(subjects))
    const second = keep(repository(subjects))
    const pristine = snapshot(second)
    const original = head(second)
    // The first is the one git made, the second a later one: neither is what the next is written from.
    for (const root of [first, second]) {
      commit(root, "a case's own", { justfile: "ci:\n    false\n", "own.txt": "mine\n" })
      git(root, "config", "test.own", "yes")
      expect(head(root)).not.toBe(original)
    }
    const third = keep(repository(subjects))
    expect(changed(pristine, snapshot(third))).toEqual([".git/index"])
    expect(head(third)).toBe(original)
    expect(existsSync(join(third, "own.txt"))).toBe(false)
    remove(third)
    expect(head(second)).not.toBe(original)
    expect(read(join(second, "own.txt"))).toBe("mine\n")
  })
})
