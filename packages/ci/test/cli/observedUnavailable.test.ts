import { describe, expect, it } from "vitest"
import type { ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { observedFixture } from "./observedFixture.ts"
import { bin, commit, pathWithout, spawnWith } from "./repo.ts"

const { repository, scratch } = observedFixture()

describe("a repository whose CI is npm ci, then npm run lint and npm test", () => {
  it.skipIf(process.platform !== "linux")(
    "says once, on standard error, when this machine cannot record what a step reads",
    async () => {
      const root = repository()
      commit(root, "docs only", { "docs/readme.md": "# Fixture\n\nMore words.\n" })
      const tools = scratch("no-strace")
      // Whether or not this checkout holds a built smthrs-observe (the `observe` target makes it), the run is told
      // to record with strace, and strace is not on its PATH.
      const outcome = await spawnWith(bin, ["--commits", "2", "--no-apply-check", "--json"], root, {
        PATH: pathWithout("strace", tools),
        SMTHRS_OBSERVE_WITH: "strace"
      })
      const why = "SMTHRS_OBSERVE_WITH=strace asks for strace, and strace is not installed"
      const sentence = "smithers-ci: this machine cannot record what a step reads (" + why
        + "). A step that names no inputs runs on every commit. On Linux, install strace."
      expect(outcome.stderr.split("\n").filter((line) => line.includes("cannot record"))).toEqual([sentence])
      // The warning goes to stderr. The JSON still says why each step ran without caching.
      expect(outcome.stdout).not.toContain("this machine cannot record")
      const report = JSON.parse(outcome.stdout) as ReplayReport
      expect(report.recorder).toEqual({ name: "none", why })
      expect(report.commits).toHaveLength(2)
      for (const entry of report.commits) {
        expect(entry.normal?.counts).toEqual({ hit: 0, ran: 5, failed: 0, skipped: 0 })
        for (
          const [step, command] of [
            ["ci.yml:lint:2", "npm run lint"],
            ["ci.yml:test:2 (@fixture/a)", "npm test"],
            ["ci.yml:test:2 (@fixture/b)", "npm test"]
          ]
        ) {
          expect(entry.normal?.notReused).toContainEqual(
            expect.objectContaining({
              step,
              command,
              kept: false,
              reason: "this host cannot record what it reads: " + why
            })
          )
        }
      }
      expect(outcome.code).toBe(0)
    },
    540_000
  )
})
