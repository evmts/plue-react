import { describe, expect, it } from "vitest"
import { exitCodes } from "../../src/contract/Command.vibe"
import { deterministic, failureRepositories, workflow } from "./failureFixture.ts"
import { bin, head, spawn } from "./repo.ts"

const repositoryOf = failureRepositories()

describe.concurrent("smithers-ci on a repository where one job cannot pass here", { timeout: 600_000 }, () => {
  const file = ".github/workflows/ci.yml"
  const failing = "echo no docker here >&2; exit 1"

  it("measures the jobs that pass, names the share, lists the other with its step, exit code and error", async () => {
    const jobs = workflow("sh check.sh", "sh check.sh", failing)
    const root = repositoryOf({ [file]: jobs, "check.sh": "exit 0\n" }, { "note.txt": "x\n" })
    const outcome = await spawn(bin, ["--commits", "2", "--no-apply-check"], root)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
    expect(outcome.stdout).toContain("Totals for replayed work only · 2 of 3 jobs")
    expect(outcome.stdout).not.toMatch(/× (faster|slower)/)
    expect(outcome.stdout).toContain("2 commits · 2 of 3 jobs · 0 mismatches · 1 job not replayed")
    expect(outcome.stdout).toContain("found the jobs that pass on this machine in ")
    expect(outcome.stdout).toMatch(
      /ci\.yml:job2 +fails on this machine: \S.*: exit 1: no docker here \(at \w{7} and \w{7}\)\n/
    )
    const json = await spawn(bin, ["--commits", "2", "--no-apply-check", "--json"], root)
    const report = JSON.parse(json.stdout) as {
      readonly jobs: unknown
      readonly notReplayed: ReadonlyArray<{
        readonly job: string
        readonly reasons: ReadonlyArray<{ readonly detail: string }>
      }>
    }
    expect(report.jobs).toEqual({ replayed: 2, total: 3 })
    expect(report.notReplayed.map((entry) => entry.job)).toEqual(["ci.yml:job2"])
    expect(report.notReplayed[0]?.reasons[0]?.detail).toMatch(/: exit 1: no docker here \(at \w{7} and \w{7}\)$/)
  })

  it("does not measure a CI of which half the jobs cannot pass here: it lists them with why, and exits 3", async () => {
    const root = repositoryOf({ [file]: workflow("sh check.sh", failing), "check.sh": "exit 0\n" })
    const outcome = await spawn(bin, ["--commits", "1", "--no-apply-check"], root)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.unsupported)
    expect(outcome.stdout).toBe("")
    expect(outcome.stderr).toContain(
      "this replay cannot measure your CI on this machine: 1 of its 2 jobs does not pass here"
    )
    expect(outcome.stderr).toMatch(
      /\n {2}ci\.yml:job1 {2}fails on this machine: \S.*: exit 1: no docker here \(at \w{7}\)\n/
    )
    expect(outcome.stderr).toContain("pass --no-trial to compare every job as it is.")
    expect(outcome.stderr).not.toMatch(/faster|slower/)
  })

  it("exits 3 when no job passes", async () => {
    const root = repositoryOf({ [file]: workflow(failing) })
    const outcome = await spawn(bin, ["--commits", "1", "--no-apply-check"], root)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.unsupported)
    expect(outcome.stdout).toBe("")
    expect(outcome.stderr).toContain(`No job passed at ${head(root).slice(0, 7)}.`)
    expect(outcome.stderr).toContain("  error    no docker here\n")
  })

  it("with --no-trial runs every job, and the failing job fails each commit", async () => {
    const root = repositoryOf({ [file]: workflow("sh check.sh", failing), "check.sh": "exit 0\n" })
    const outcome = await spawn(bin, ["--commits", "1", ...deterministic, "--no-trial"], root)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
    expect(outcome.stdout).toContain("no speedup: the CI failed at every replayed commit")
    expect(outcome.stdout).not.toContain("fails on this machine")
  })

  it("stops a step that makes no progress at the limit --stall-minutes sets", async () => {
    // A silent process outlives the six-second limit but ends on its own if detection breaks.
    const root = repositoryOf({ [file]: workflow("exit 0", "exit 0", "exec sleep 30") })
    const outcome = await spawn(bin, [
      "--commits",
      "1",
      ...deterministic,
      "--jobs",
      "1",
      "--stall-minutes",
      "0.1"
    ], root)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
    expect(outcome.stdout).toMatch(
      /ci\.yml:job2 +fails on this machine: \S.*: it made no progress for 0\.1 minutes \(at \w{7}\)\n/
    )
  })

  it("refuses a stall limit that is not above 0", async () => {
    const root = repositoryOf({ [file]: workflow("sh check.sh"), "check.sh": "exit 0\n" })
    const outcome = await spawn(bin, ["--stall-minutes", "0"], root)
    expect(outcome.code).toBe(exitCodes.usage)
    expect(outcome.stderr).toContain("a number of minutes above 0")
  })
})
