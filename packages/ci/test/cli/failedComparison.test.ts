import { describe, expect, it } from "vitest"
import { exitCodes } from "../../src/contract/Command.vibe"
import { git } from "../native/repo.ts"
import { deterministic, failureRepositories, workflow } from "./failureFixture.ts"
import { bin, head, spawn } from "./repo.ts"

const repositoryOf = failureRepositories()

const missing = "smithers-ci-test-no-such-program"

describe.concurrent("smithers-ci on a repository where normal mode gives another result than the CI", {
  timeout: 600_000
}, () => {
  // Fail only the generated target. The macOS sandbox uses the planner's own
  // machines directory. Linux mounts it at the same path as the baseline, so
  // there the keeper or build process distinguishes the two runs.
  const fresh = [
    "case \"$HOME\" in */planner-machines/*) echo 'not a fresh clone' >&2; exit 5;; esac",
    "for d in /proc/[0-9]*; do",
    "  case \"$(readlink \"$d/cwd\" 2>/dev/null)\" in */machines/*/job) echo 'not a fresh clone' >&2; exit 5;; esac",
    "done",
    "p=$$",
    "while [ \"${p:-0}\" -gt 1 ]; do",
    "  case \"$(ps -o args= -p \"$p\")\" in *--results-file*) echo 'not a fresh clone' >&2; exit 5;; esac",
    "  p=$(ps -o ppid= -p \"$p\" | tr -d ' ')",
    "done",
    ""
  ].join("\n")

  it("prints the mismatches and what to do, and no speedup, as text and as JSON", async () => {
    const file = ".github/workflows/ci.yml"
    const root = repositoryOf({ [file]: workflow("sh fresh.sh"), "fresh.sh": fresh }, { "note.txt": "x\n" })
    const outcome = await spawn(bin, ["--commits", "2", ...deterministic, "--no-trial"], root)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.mismatch)
    const lines = outcome.stdout.split("\n")
    expect(lines[0]).toMatch(/^✗ \d+ mismatch(es)?$/)
    expect(lines[2]).toBe(
      "no speedup: normal mode gave another result than your CI, so its time measures nothing. Each mismatch is listed below with its commit; fix what it names, or report it, and run this again."
    )
    expect(outcome.stdout).not.toMatch(/× (faster|slower)/)
    expect(outcome.stdout).toMatch(/^\w{7} {2}normal {2}\S+ {2}pass → fail$/m)
    const json = await spawn(bin, ["--commits", "2", ...deterministic, "--no-trial", "--json"], root)
    expect(json.code, json.stderr).toBe(exitCodes.mismatch)
    const report = JSON.parse(json.stdout) as Record<string, number>
    expect(report["mismatches"]).toBeGreaterThan(0)
    expect(report).toMatchObject({ speedup: 0, speedupCommits: 0, baselineWallMs: 0, normalWallMs: 0 })
  })
})

describe.concurrent("smithers-ci on a repository whose CI fails here", { timeout: 600_000 }, () => {
  it("exits 3 with the first failure and no speedup when no step ever passes", async () => {
    const file = ".github/workflows/ci.yml"
    const root = repositoryOf({ [file]: workflow(`${missing} --version`) }, { "note.txt": "a change\n" })
    const outcome = await spawn(bin, ["--commits", "2", "--no-apply-check"], root)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.unsupported)
    expect(outcome.stdout).toBe("")
    expect(outcome.stderr).not.toContain("faster")
    expect(outcome.stderr).toContain("this repository's CI does not pass on this machine")
    // The first run is at the oldest commit, and what failed there ran once more at the newest.
    const oldest = git(root, "rev-parse", "HEAD^").trim().slice(0, 7)
    expect(outcome.stderr).toContain(`No job passed at ${oldest} or at ${head(root).slice(0, 7)}.`)
    expect(outcome.stderr).toContain(`First failure at ${oldest}:`)
    expect(outcome.stderr).toContain(`  command  ${missing} --version\n`)
    expect(outcome.stderr).toContain("  exit     127\n")
    expect(outcome.stderr).toContain(`  error    \`${missing}\` is not installed on this machine\n`)
  })

  it("reports the failing commit and raw timings for passing commits without a speedup", async () => {
    const file = ".github/workflows/ci.yml"
    const root = repositoryOf(
      { [file]: workflow("sh check.sh"), "check.sh": "exit 0\n" },
      { "check.sh": "echo 'the check broke' >&2\nexit 7\n" },
      { "check.sh": "exit 0\n" }
    )
    const outcome = await spawn(bin, ["--commits", "3", ...deterministic], root)
    expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
    expect(outcome.stdout).toContain("Totals for replayed work only · 2 of 3 commits")
    expect(outcome.stdout).toContain("Median for 2 passing commits")
    expect(outcome.stdout).not.toMatch(/×|Median CI time/)
    expect(outcome.stdout).toMatch(/failed steps\n\w{7} {2}baseline, normal {2}\S+ {2}exit 7: the check broke\n/)
    const json = await spawn(bin, ["--commits", "3", ...deterministic, "--json"], root)
    const report = JSON.parse(json.stdout) as {
      readonly comparison: unknown
      readonly speedupCommits: number
      readonly commits: ReadonlyArray<{ readonly baseline: { readonly failures?: ReadonlyArray<unknown> } }>
    }
    expect(report.speedupCommits).toBe(2)
    expect(report.comparison).toBeNull()
    expect(report.commits[1]?.baseline.failures).toEqual([
      expect.objectContaining({ reason: "the check broke", exitCode: 7, command: "sh check.sh" })
    ])
  })
})
