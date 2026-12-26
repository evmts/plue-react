import * as Schema from "effect/Schema"
import { afterAll, describe, expect, it } from "vitest"
import { ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { workflow } from "./appliedWorkflow.ts"
import { commit, node, program, project, removeProjects, run } from "./project.ts"

afterAll(removeProjects)

describe("a repository with a tool that reads every file", () => {
  // More than 32 steps share one group of the repository's files, and a run record lists the group beside them.
  it("runs the steps once more in a repository whose steps share one group of files", () => {
    const jobs = Object.fromEntries(Array.from({ length: 33 }, (_, index) => [`unit${index}`, "grep -q ok src/m"]))
    const root = project({ "src/m": "ok\n", ".github/workflows/ci.yml": workflow(jobs) }, false)
    const replayed = node(root, program, ["--commits", "1", "--json"])
    expect(replayed.status, replayed.output).toBe(0)
    expect(replayed.output).toMatch(/smithers-ci: 1\/1 [0-9a-f]{7} with files generated for replay\n/)
    const report = Schema.decodeUnknownSync(Schema.fromJsonString(ReplayReport))(replayed.stdout)
    expect(report.commits[0]?.normal.counts).toMatchObject({ failed: 0, skipped: 0 })
    expect(report.mismatches).toBe(0)
    expect(report.appliedMs).toBeGreaterThan(0)
  }, 3_600_000)

  it("checks representative event files even when the live workflow is up to date", () => {
    const root = project({
      "src/m": "ok\n",
      ".github/workflows/ci.yml": workflow({ unit: "grep -q ok src/m" })
    }, false)
    const wrote = node(root, program, ["apply"])
    expect(wrote.status, wrote.output).toBe(0)
    commit(root, "smithers-ci apply")
    const current = node(root, program, ["apply", "--check"])
    expect(current.status, current.output).toBe(0)
    const replayed = node(root, program, ["--commits", "1", "--json"])
    expect(replayed.status, replayed.output).toBe(0)
    expect(replayed.output).toContain("with files generated for replay")
    const report = Schema.decodeUnknownSync(Schema.fromJsonString(ReplayReport))(replayed.stdout)
    expect(report.mismatches).toBe(0)
    expect(report.appliedMs).toBeGreaterThan(0)
    expect(run(root, "git", ["status", "--porcelain"]).stdout).toBe("")
  }, 3_600_000)

  it("skips the extra check when the commit already holds the files generated for replay", () => {
    const root = project({ "src/m": "ok\n", justfile: "ci:\n    grep -q ok src/m\n" }, false)
    const wrote = node(root, program, ["apply"])
    expect(wrote.status, wrote.output).toBe(0)
    commit(root, "smithers-ci apply")
    const replayed = node(root, program, ["--commits", "1", "--json"])
    expect(replayed.status, replayed.output).toBe(0)
    expect(replayed.output).not.toContain("with files generated for replay")
    const report = Schema.decodeUnknownSync(Schema.fromJsonString(ReplayReport))(replayed.stdout)
    expect(report.mismatches).toBe(0)
    expect(report.appliedMs).toBeUndefined()
  }, 3_600_000)
})
