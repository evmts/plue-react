/**
 * The most common CI, end to end: an npm workspace whose two jobs are
 * `npm ci` then `npm run lint`, and `npm ci` then `npm test`. Nobody says what
 * those commands read.
 *
 * The real program replays five commits of a real repository with the real
 * `npm`, `node` and `smthrs`. A step runs again only when a file its last run
 * read has changed, and its verdict always equals the verdict of the
 * repository's own CI. The reads are recorded by `strace`, so the case runs on
 * a Linux host that has it.
 */
import { describe, expect, it } from "vitest"
import type { ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { observedFixture } from "./observedFixture.ts"
import { bin, commit, git, observes, spawn } from "./repo.ts"

const { repository } = observedFixture()

describe("a repository whose CI is npm ci, then npm run lint and npm test", () => {
  it.skipIf(!observes)(
    "reruns a step only when a file it read changed, with the verdicts of the repository's own CI",
    async () => {
      const root = repository()
      commit(root, "docs only", { "docs/readme.md": "# Fixture\n\nMore words.\n" })
      commit(root, "break what a test imports", { "packages/a/value.js": "module.exports = \"broken\"\n" })
      commit(root, "repair it", { "packages/a/value.js": "module.exports = \"ok\"\n", "docs/readme.md": "# Fixture\n" })
      commit(root, "a new test file that fails", {
        "packages/b/extra.test.js": "require(\"node:assert\").strictEqual(1, 2)\n"
      })

      // The newest commit fails on purpose, and its verdict is what is compared: nothing is left out.
      const outcome = await spawn(bin, ["--commits", "5", "--no-apply-check", "--json", "--no-trial"], root)
      expect(outcome.stderr).not.toContain("reads are not observed")
      const report = JSON.parse(outcome.stdout) as ReplayReport
      const subjects = git(root, "log", "--reverse", "--format=%H %s", "-5").trim().split("\n")
      const normal = (subject: string) => {
        const hash = subjects.find((line) => line.endsWith(` ${subject}`))?.split(" ")[0]
        const replayed = report.commits.find((entry) => entry.commit === hash)
        const counts = replayed?.normal?.counts
        return {
          baseline: replayed?.baseline.ok,
          hit: counts?.hit,
          failed: counts?.failed,
          // Every step ran, was answered from the cache or failed.
          steps: counts === undefined ? undefined : counts.hit + counts.ran + counts.failed + counts.skipped,
          mismatches: replayed?.mismatches
        }
      }
      // Two installs, lint and one target for each workspace in `npm test`.
      const steps = normal("lockfile").steps
      expect(steps).toBe(5)
      // The verdict, the failures and the mismatches of every commit, with the steps that ran or failed.
      const told = (subject: string) => {
        const { hit, ...rest } = normal(subject)
        return { subject, ...rest }
      }
      const subjectsOf = [
        "lockfile",
        "docs only",
        "break what a test imports",
        "repair it",
        "a new test file that fails"
      ]
      expect(subjectsOf.map(told)).toEqual([
        { subject: "lockfile", baseline: true, failed: 0, steps, mismatches: [] },
        { subject: "docs only", baseline: true, failed: 0, steps, mismatches: [] },
        // The test step read the file, so it runs again and fails as the repository's CI does.
        { subject: "break what a test imports", baseline: false, failed: 1, steps, mismatches: [] },
        { subject: "repair it", baseline: true, failed: 0, steps, mismatches: [] },
        // A new file in a directory the test runner listed: the test step runs again and finds the failing test.
        { subject: "a new test file that fails", baseline: false, failed: 1, steps, mismatches: [] }
      ])
      // The first commit has nothing to reuse.
      expect(normal("lockfile").hit).toBe(0)
      // No step read the docs: the lint and the tests are answered from the cache at every commit that leaves
      // their files alone, and the lint when a test file changes. An install is answered too, unless the state
      // its job's runner keeps under `/tmp` was left by an earlier commit's run or by another job: its first
      // step reads that state, and it then runs again (`.../steps gained or lost an entry`).
      expect(normal("docs only").hit).toBeGreaterThanOrEqual(2)
      expect(normal("break what a test imports").hit).toBeGreaterThanOrEqual(1)
      expect(normal("repair it").hit).toBeGreaterThanOrEqual(2)
      expect(normal("a new test file that fails").hit).toBeGreaterThanOrEqual(1)
      expect(report.mismatches).toBe(0)
      expect(outcome.code).toBe(0)
    },
    540_000
  )
})
