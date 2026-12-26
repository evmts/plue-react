import { describe, expect, it } from "vitest"
import { exitCodes } from "../../src/contract/Command.vibe"
import { writtenFiles } from "../../src/contract/Parts.vibe"
import { ReplayReport } from "../../src/contract/ReplayReport.vibe"
import { commandFixture, decode } from "./commandFixture.ts"
import { generated } from "./inProcess.vibe"
import { parts } from "./parts.vibe"
import { changed, read, snapshot } from "./repo.ts"

const { environment, flagsFor, repo, scratch, ways } = commandFixture()

/** What a replay is asked for unless the flags say otherwise. */
const measuring = { trial: true, applied: true, warm: true, reruns: 1, stallMinutes: 10 }

const requestOf = (stderr: string): unknown => JSON.parse(/replay request: (.*)/.exec(stderr)?.[1] ?? "null")

describe.each(Object.entries(ways))("smithers-ci %s", (_way, exec) => {
  flagsFor("", exec)

  describe.concurrent("the default command", () => {
    it("prints the report and leaves the repository byte-identical", async () => {
      const root = repo()
      const files = writtenFiles(await generated(root, parts, environment))
      const before = snapshot(root)
      const outcome = await exec([], root)
      expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
      expect(outcome.stdout).toContain("× faster")
      expect(outcome.stdout).toContain("1 commit · 0 mismatches")
      expect(outcome.stdout).toContain(
        `smithers-ci apply would write ${files.length} files. This run wrote nothing to the repository.`
      )
      expect(requestOf(outcome.stderr)).toEqual({ root, commits: 1, modes: ["normal"], ...measuring })
      expect(changed(before, snapshot(root))).toEqual([])
    })

    it("prints a replay report that decodes with --json, and still writes nothing", async () => {
      const root = repo()
      const before = snapshot(root)
      const outcome = await exec(["--json"], root)
      expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
      const report = decode(ReplayReport, outcome.stdout)
      expect(report.commits).toHaveLength(1)
      expect(report.fastWallMs).toBeUndefined()
      expect(changed(before, snapshot(root))).toEqual([])
    })

    it("passes every replay flag to the replay and writes the page outside the repository", async () => {
      const root = repo()
      const page = `${scratch()}/pages/report.html`
      const before = snapshot(root)
      const cache = "https://cache.example.invalid"
      const patterns = "//packages/ci/..., //apps/site:check,"
      const args = ["--commits", "2", "--mode", "both", "--jobs", "3", "--cache", cache, "--targets", patterns]
      const outcome = await exec([
        ...args,
        "--no-trial",
        "--no-apply-check",
        "--cold",
        "--reruns",
        "0",
        "--stall-minutes",
        "2.5",
        "--out",
        page,
        "--json",
        "--allow-docker"
      ], root)
      expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
      expect(requestOf(outcome.stderr)).toEqual({
        root,
        trial: false,
        warm: false,
        reruns: 0,
        stallMinutes: 2.5,
        commits: 2,
        modes: ["normal", "fast"],
        jobs: 3,
        cache,
        targets: ["//packages/ci/...", "//apps/site:check"],
        allowDocker: true
      })
      const report = decode(ReplayReport, outcome.stdout)
      expect(report.commits).toHaveLength(2)
      expect(report.fastWallMs).toBe(100)
      expect(report.comparison).toMatchObject({ commits: 2, baselineMedianMs: 1000 })
      expect(report.replayElapsedMs).toBeGreaterThanOrEqual(0)
      expect(read(page)).toContain("<!doctype html>")
      expect(outcome.stderr).toContain(`smithers-ci: wrote ${page}`)
      expect(changed(before, snapshot(root))).toEqual([])
    })

    it("asks for fast mode alone with --mode fast", async () => {
      const root = repo()
      const outcome = await exec(["--mode", "fast"], root)
      expect(outcome.code).toBe(exitCodes.ok)
      expect(requestOf(outcome.stderr)).toEqual({ root, commits: 1, modes: ["fast"], ...measuring })
    })

    it("resolves a relative --out against the repository, the one file it writes", async () => {
      const root = repo()
      const before = snapshot(root)
      const outcome = await exec(["--out", "report.html"], root)
      expect(outcome.code, outcome.stderr).toBe(exitCodes.ok)
      expect(changed(before, snapshot(root))).toEqual(["report.html"])
    })

    it("exits 1 when a replayed commit mismatches its baseline", async () => {
      const outcome = await exec([], repo(["first", "second [mismatch]"]))
      expect(outcome.code).toBe(exitCodes.mismatch)
      expect(outcome.stdout.startsWith("✗ 1 mismatch")).toBe(true)
    })
  })
})
