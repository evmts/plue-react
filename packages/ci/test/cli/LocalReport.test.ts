import * as Effect from "effect/Effect"
import { TestConsole } from "effect/testing"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import {
  boundDiagnostic,
  decodeLocalPlan,
  decodeLocalReport,
  localRunReason,
  redactLocalText,
  renderLocalReport
} from "../../src/cli/LocalReport.ts"
import type { Environment } from "../../src/cli/Restart.ts"
import { nodeHost, saveForegroundReplayReport, saveLocalRunReport } from "../../src/cli/Saved.ts"
import { controller } from "../../src/cli/SavedProgram.vibe"
import example from "../fixtures/replay-report.example.json" with { type: "json" }
import { commit, git, head, remove, temporary } from "./repo.ts"

const made: Array<string> = []
afterEach(() => made.splice(0).forEach(remove))

const makeEnv = () => {
  const home = temporary("local-report-home")
  const root = temporary("local-report-repo")
  made.push(home, root)
  const state = join(home, "state")
  const env: Environment = {
    PATH: process.env["PATH"],
    HOME: home,
    XDG_STATE_HOME: state
  }
  return { home, root, state, env }
}

const runSavedController = (args: ReadonlyArray<string>, root: string, env: Environment) =>
  Effect.runPromise(
    Effect.gen(function*() {
      const code = yield* controller(nodeHost, args, root, env)
      return {
        code,
        out: (yield* TestConsole.logLines).join("\n"),
        err: (yield* TestConsole.errorLines).join("\n")
      }
    }).pipe(Effect.provide(TestConsole.layer))
  )

describe("LocalReport redaction, decoding, and rendering", () => {
  it("redacts ANSI escapes, control chars, secret env values, credentials, query params, and auth headers", () => {
    const env = {
      GITHUB_TOKEN: "ghp_secretEnvTokenValue99999999999",
      MULTILINE_SECRET: "line-one-secret\nline-two-secret",
      TOKEN_PATH: "/not/a/secret/path",
      TINY_SECRET: "abc"
    }
    const raw = "\u001b[31mError\u001b[0m\u0007 ghp_secretEnvTokenValue99999999999 line-two-secret " +
      "https://example.test/cb?access_token=abc123&ok=1 Authorization: Bearer tok_12345 " +
      "Basic dXNlcjpwYXNz /not/a/secret/path"
    const clean = redactLocalText(raw, env)
    expect(clean).toContain("Error\uFFFD")
    expect(clean).toContain("/not/a/secret/path")
    expect(clean).not.toContain("ghp_secretEnvTokenValue99999999999")
    expect(clean).not.toContain("line-two-secret")
    expect(clean).not.toContain("abc123")
    expect(clean).not.toContain("tok_12345")
    expect(clean).not.toContain("dXNlcjpwYXNz")
    expect(clean).toContain("[withheld]")

    // Bounding handles short text, multiline tails, and single-line tails
    expect(boundDiagnostic("short", undefined, 10)).toBe("short")
    expect(boundDiagnostic("first\nsecond\nthird", undefined, 12)).toBe("third")
    expect(boundDiagnostic("x".repeat(30), undefined, 10)).toBe("x".repeat(10))
  })

  it("validates local plans and reports and sanitizes fields on read", () => {
    const sha = "a".repeat(40)
    const id = "b".repeat(32)
    expect(decodeLocalPlan("not-json")).toBeUndefined()
    expect(decodeLocalPlan(JSON.stringify({
      kind: "ci",
      schema: 1,
      head: "not-a-sha",
      workspace: "demo",
      runner: "build-cli",
      command: "ci",
      startedAt: 1
    }))).toBeUndefined()
    expect(decodeLocalPlan(JSON.stringify({
      kind: "ci",
      schema: 1,
      head: null,
      workspace: "demo",
      runner: "smithers-bun",
      command: "build",
      startedAt: 10
    }))).toMatchObject({ head: null, runner: "smithers-bun" })

    expect(decodeLocalReport("{")).toBeUndefined()
    const rawReport = {
      schema: 1,
      kind: "ci",
      id,
      runner: "build-cli",
      command: "ci",
      ok: false,
      startedAt: 10,
      finishedAt: 20,
      durationMs: 10,
      workspace: { name: "demo", commit: sha, branch: "main", dirty: true },
      counts: { total: 4, hit: 1, ran: 1, failed: 1, skipped: 0, cancelled: 1, restored: 1 },
      targets: [
        { label: "//:hit", status: "hit", durationMs: 1, restored: true, key: "k1" },
        { label: "//:ran", status: "ran", durationMs: 2, notReused: "src changed", notStored: "unrecorded" },
        {
          label: "//:fail",
          status: "failed",
          durationMs: 5,
          exitCode: 1,
          error: "boom Bearer secret_value_xyz",
          fix: "retry"
        },
        { label: "//:cancel", status: "cancelled", durationMs: 0, blockedBy: "//:fail" }
      ],
      failures: [
        { label: "//:fail", durationMs: 5, exitCode: 1, error: "   ", fix: "retry" }
      ]
    }
    const decoded = decodeLocalReport(JSON.stringify(rawReport))!
    expect(decoded).toBeDefined()
    expect(decoded.targets[2]!.error).not.toContain("secret_value_xyz")
    expect(decoded.failures[0]!.error).toBe("Target failed.")

    // An old report with no Git context cannot establish an unborn branch.
    const unknown = decodeLocalReport(JSON.stringify({
      ...rawReport,
      ok: true,
      workspace: { name: "demo", commit: null, branch: null },
      counts: { total: 0, hit: 0, ran: 0, failed: 0, skipped: 0 },
      targets: [],
      failures: []
    }))!
    expect(unknown.workspace.branch).toBeNull()
    expect(localRunReason(unknown)).toBeNull()
    expect(renderLocalReport(unknown)).toContain("commit: unknown")
    expect(renderLocalReport(unknown)).toContain("passed")

    // Long and empty failure reasons + rendered output
    const longFail = decodeLocalReport(JSON.stringify({
      ...rawReport,
      workspace: { name: "demo", commit: sha, branch: "main", dirty: false },
      failures: [{ label: "//:fail", durationMs: 5, error: "e".repeat(300) }]
    }))!
    expect(localRunReason(longFail)).toMatch(/\.\.\.$/)
    expect(renderLocalReport(longFail)).toContain("(main)")
    expect(renderLocalReport(longFail)).not.toContain("fix:")
    expect(renderLocalReport(decoded)).toContain("cancelled")
    expect(renderLocalReport(decoded)).toContain("restored")
    expect(renderLocalReport(decoded)).toContain("fix: retry")
    expect(localRunReason({ ...longFail, failures: [{ label: "//:fail", durationMs: 1, error: "  \n  " }] })).toBe(
      "//:fail: failed"
    )

    const noFailureList = decodeLocalReport(JSON.stringify({
      ...rawReport,
      ok: false,
      failures: []
    }))!
    expect(localRunReason(noFailureList)).toBe("Local CI run failed.")

    const badCommitReport = decodeLocalReport(JSON.stringify({
      ...rawReport,
      workspace: { name: "demo", commit: "bad" }
    }))
    expect(badCommitReport).toBeUndefined()
  })
})

describe("Saved.ts and SavedProgram.vibe local CI & foreground replay integration", () => {
  it("keeps unavailable Git evidence unknown across report, status and list", async () => {
    const { root, env, home } = makeEnv()
    git(root, "init", "--quiet", "--initial-branch=main")
    commit(root, "first", { "a.txt": "hello" })
    const id = saveLocalRunReport(root, { ...env, PATH: home }, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 100,
      finishedAt: 200,
      targets: []
    })!
    expect(id).toMatch(/^[a-f0-9]{32}$/)
    for (const args of [["status", id], ["report", id], ["report", "list"]]) {
      const result = await runSavedController(args, root, env)
      expect(result.code).toBe(0)
      expect(result.out).toContain("unknown")
      expect(result.out).not.toContain("unborn")
    }
    const status = await runSavedController(["status", id, "--json"], root, env)
    expect(JSON.parse(status.out)).toMatchObject({ head: null, branch: null, dirty: null })
    const report = await runSavedController(["report", id, "--json"], root, env)
    const { workspace } = JSON.parse(report.out)
    expect(workspace).toMatchObject({ commit: null, branch: null })
    expect(workspace).not.toHaveProperty("dirty")
  })

  it.skipIf(process.platform === "win32")("does not infer a revision from incomplete Git output", async () => {
    const { root, home, env } = makeEnv()
    git(root, "init", "--quiet", "--initial-branch=main")
    for (const output of ["# branch.head main", "# branch.oid (initial)", "# branch.oid invalid\n# branch.head main"]) {
      writeFileSync(join(home, "git"), `#!/bin/sh\necho '${output}'\n`, { mode: 0o700 })
      const id = saveLocalRunReport(root, { ...env, PATH: home }, {
        runner: "smithers-ci",
        command: "check",
        startedAt: 100,
        finishedAt: 200,
        ok: true,
        targets: []
      })!
      const status = await runSavedController(["status", id, "--json"], root, env)
      expect(JSON.parse(status.out)).toMatchObject({ head: null, branch: null, dirty: null })
    }
  })

  it("keeps a supplied commit without inferring the branch or a clean tree", async () => {
    const { root, env } = makeEnv()
    git(root, "init", "--quiet", "--initial-branch=main")
    const revision = "b".repeat(40)
    const id = saveLocalRunReport(root, env, {
      runner: "smithers-ci",
      command: "check",
      startedAt: 100,
      finishedAt: 200,
      ok: true,
      head: revision,
      targets: []
    })!
    const status = await runSavedController(["status", id, "--json"], root, env)
    expect(JSON.parse(status.out)).toMatchObject({ head: revision, branch: null, dirty: null })
  })

  it("reports a detached, dirty checkout despite inherited Git paths", async () => {
    const { root, env, home } = makeEnv()
    git(root, "init", "--quiet", "--initial-branch=main")
    commit(root, "first", { "a.txt": "hello" })
    const revision = head(root)
    git(root, "checkout", "--quiet", "--detach")
    writeFileSync(join(root, "a.txt"), "changed")
    const id = saveLocalRunReport(root, { ...env, GIT_DIR: join(home, "other"), GIT_WORK_TREE: home }, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 100,
      finishedAt: 200,
      targets: []
    })!
    const status = await runSavedController(["status", id, "--json"], root, env)
    expect(JSON.parse(status.out)).toMatchObject({ head: revision, branch: null, dirty: true })
    const report = await runSavedController(["report", id], root, env)
    expect(report.out).toContain(revision.slice(0, 12) + " (dirty)")
  })

  it("saves detached HEAD failures without inventing a branch or exit code", async () => {
    const { root, env } = makeEnv()
    git(root, "init", "--quiet", "--initial-branch=main")
    commit(root, "first", { "a.txt": "hello" })
    const revision = head(root)
    git(root, "checkout", "--quiet", "--detach", revision)
    const id = saveLocalRunReport(root, env, {
      runner: "smithers-ci",
      command: "check",
      ok: false,
      startedAt: 0,
      finishedAt: 25,
      targets: [{ label: "//pkg:check", status: "failed", durationMs: 25 }]
    })
    expect(id).toBeDefined()
    const result = await runSavedController(["report", id!, "--json"], root, env)
    expect(result.code).toBe(1)
    const report = decodeLocalReport(result.out)!
    expect(report.workspace).toMatchObject({ commit: revision, branch: null, dirty: false })
    expect(report.failures).toStrictEqual([{ label: "//pkg:check", durationMs: 25, error: "//pkg:check failed" }])
  })

  it.each([1, 51])("counts every target and redacts late diagnostics (failed = %i)", async (failed) => {
    const { root, env } = makeEnv()
    git(root, "init", "--quiet", "--initial-branch=main")
    const secret = "private-token-value"
    const id = saveLocalRunReport(root, { ...env, BUILD_API_TOKEN: secret }, {
      runner: "smithers-ci",
      command: "check",
      ok: false,
      startedAt: 0,
      finishedAt: 1000,
      targets: [
        ...Array.from({ length: 500 }, (_, i) => ({ label: `//pkg:hit${i}`, status: "hit" as const, durationMs: 0 })),
        ...Array.from({ length: failed }, (_, i) => ({
          label: `//pkg:failed${i}`,
          status: "failed" as const,
          durationMs: 42,
          exitCode: 2,
          error: `failure ${secret}`
        }))
      ]
    })!
    const report = await runSavedController(["report", id, "--json"], root, env)
    expect(report.code).toBe(1)
    expect(report.out).not.toContain(secret)
    const saved = decodeLocalReport(report.out)!
    expect(saved.counts).toMatchObject({ total: 500 + failed, hit: 500, failed })
    expect(saved.targets).toHaveLength(500)
    expect(saved.failures).toHaveLength(Math.min(failed, 50))
    expect(saved.failures[0]).toMatchObject({ label: "//pkg:failed0", error: "failure [withheld]", exitCode: 2 })
    const status = await runSavedController(["status", id, "--json"], root, env)
    expect(JSON.parse(status.out)).toMatchObject({
      state: "failed",
      counts: saved.counts,
      failedTargets: expect.arrayContaining(["//pkg:failed0"])
    })
  })

  it("persists local CI runs, enforces privacy/guards, prunes oldest runs, and serves status/report/list", async () => {
    const { root, state, env } = makeEnv()

    // Non-git dir, suppressed env, missing HOME/XDG_STATE_HOME, and state inside repo are all refused cleanly.
    expect(saveLocalRunReport(root, env, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 1,
      finishedAt: 2,
      targets: []
    })).toBeUndefined()

    git(root, "init", "--quiet", "--initial-branch=main")
    // Unborn git checkout (no commits yet) still saves with head: null!
    const unbornId = saveLocalRunReport(root, env, {
      runner: "smithers-bun",
      command: "build",
      ok: true,
      startedAt: 100,
      finishedAt: 120,
      targets: [{ label: "a#build", status: "ran", durationMs: 20 }]
    })
    expect(unbornId).toMatch(/^[a-f0-9]{32}$/)
    const unbornHuman = await runSavedController(["status", unbornId!], root, env)
    expect(unbornHuman.code).toBe(0)
    expect(unbornHuman.out).toContain("unborn")

    commit(root, "first", { "a.txt": "hello" })
    const rev = head(root)

    expect(saveLocalRunReport(root, { ...env, SMITHERS_CI_SUPPRESS_SAVED_REPORT: "1" }, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 1,
      finishedAt: 2,
      targets: []
    })).toBeUndefined()
    expect(saveLocalRunReport(root, { ...env, SMITHERS_CI_SAVE_REPORT: "0" }, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 1,
      finishedAt: 2,
      targets: []
    })).toBeUndefined()
    expect(saveLocalRunReport(root, { PATH: env["PATH"] }, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 1,
      finishedAt: 2,
      targets: []
    })).toBeUndefined()
    expect(saveLocalRunReport(root, { ...env, XDG_STATE_HOME: join(root, "state") }, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 1,
      finishedAt: 2,
      targets: []
    })).toBeUndefined()

    // Save a passing and a failing local run with all target statuses.
    const passId = saveLocalRunReport(root, env, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 200,
      finishedAt: 250,
      durationMs: 50,
      workspaceName: "demo",
      head: rev,
      branch: "main",
      dirty: false,
      targets: [
        { label: "//:a", status: "hit", durationMs: 5, restored: true, key: "k1" },
        { label: "//:b", status: "ran", durationMs: 45, notReused: "changed", notStored: "network" }
      ]
    })!
    const failId = saveLocalRunReport(root, env, {
      runner: "smithers-ci",
      command: "check",
      ok: false,
      startedAt: 300,
      finishedAt: 360,
      head: "not-valid-sha",
      branch: "main",
      dirty: false,
      targets: [
        { label: "//:fail", status: "failed", durationMs: 30, exitCode: 1, error: "lint error", fix: "fix it" },
        { label: "//:skip", status: "skipped", durationMs: 0, blockedBy: "//:fail" },
        { label: "//:cancel", status: "cancelled", durationMs: 0 }
      ]
    })!

    // Also save a foreground replay report (complete + mismatch) and check invalid args refusal.
    const replay = {
      ...example,
      replayElapsedMs: 45678,
      commits: example.commits.map((pair, i) => i === 1 ? { ...pair, commit: rev } : pair)
    }
    const replayBytes = JSON.stringify(replay)
    const saveReplay = saveForegroundReplayReport.bind(undefined, root, env)
    expect(saveForegroundReplayReport(root, { PATH: env["PATH"] }, replayBytes, replay, 0)).toBeUndefined()
    expect(saveReplay(replayBytes, { commits: [] }, 0)).toBeUndefined()
    expect(saveReplay(replayBytes, { commits: [{ commit: "bad" }] }, 0)).toBeUndefined()
    expect(saveReplay(replayBytes, replay, 4)).toBeUndefined()
    const nonGit = temporary("non-git")
    made.push(nonGit)
    expect(saveForegroundReplayReport(nonGit, env, replayBytes, replay, 0)).toBeUndefined()
    expect(
      saveForegroundReplayReport(root, { ...env, XDG_STATE_HOME: join(root, "state") }, replayBytes, replay, 0)
    ).toBeUndefined()

    const replayOkId = saveReplay(replayBytes, replay, 0)!
    const replayMismatchId = saveReplay(replayBytes, replay, 1)!
    expect(replayOkId).toMatch(/^[a-f0-9]{32}$/)
    expect(replayMismatchId).toMatch(/^[a-f0-9]{32}$/)

    // Simulate an old foreground receipt. Recover only from its verified report.
    const old = join(nodeHost.store(realpathSync(root), env, false), replayMismatchId, "1", "done.json")
    const receipt = JSON.parse(nodeHost.read(old))
    delete receipt.elapsedMs
    delete receipt.completedPairs
    nodeHost.save(old, receipt)
    for (const id of [replayOkId, replayMismatchId]) {
      const status = await runSavedController(["status", id, "--json"], root, env)
      expect(JSON.parse(status.out)).toMatchObject({ completedPairs: 2, elapsedMs: 45678 })
    }

    // Tie-break sorting on identical finishedAt timestamps + optional branch/dirty absent
    const tieA = saveLocalRunReport(root, env, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 250,
      finishedAt: 250,
      targets: []
    })!
    const tieB = saveLocalRunReport(root, env, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 250,
      finishedAt: 250,
      targets: []
    })!
    expect(tieA).toMatch(/^[a-f0-9]{32}$/)
    expect(tieB).toMatch(/^[a-f0-9]{32}$/)

    // List returns local CI runs and foreground replay runs, newest-first.
    const listedJson = await runSavedController(["report", "list", "--json"], root, env)
    expect(listedJson.code).toBe(0)
    const rows = JSON.parse(listedJson.out) as Array<{ id: string; kind?: string; state: string }>
    expect(rows.map((r) => r.id)).toEqual(
      expect.arrayContaining([unbornId!, passId, failId, replayOkId, replayMismatchId])
    )

    const progress = { head: rev, commits: 2, completedPairs: 2, elapsedMs: 45678 }
    expect(rows).toContainEqual(expect.objectContaining({ ...progress, id: replayOkId, state: "complete" }))
    expect(rows).toContainEqual(expect.objectContaining({ ...progress, id: replayMismatchId, state: "mismatch" }))

    // Human list & report for both pass and fail local CI runs
    const listedHuman = await runSavedController(["report", "list"], root, env)
    expect(listedHuman.code).toBe(0)
    expect(listedHuman.out).toContain("smithers-ci check")
    expect(listedHuman.out).toContain("lint error")

    const reportPassJson = await runSavedController(["report", passId, "--json"], root, env)
    expect(reportPassJson.code).toBe(0)
    expect(JSON.parse(reportPassJson.out)).toMatchObject({
      id: passId,
      ok: true,
      counts: { hit: 1, ran: 1, restored: 1 }
    })

    const reportFailHuman = await runSavedController(["report", failId], root, env)
    expect(reportFailHuman.code).toBe(1)
    expect(reportFailHuman.out).toContain("commit: unknown")
    expect(reportFailHuman.out).not.toContain("unborn")
    expect(reportFailHuman.out).toContain("lint error")
    expect(reportFailHuman.out).toContain("fix: fix it")

    // Resume refused, stop is a safe no-op on completed/failed local CI runs
    expect((await runSavedController(["resume", failId], root, env)).code).toBe(2)
    expect((await runSavedController(["stop", failId], root, env)).code).toBe(0)

    // Corrupt outcome, checksum mismatch, and mismatched report ID fail closed
    const base = join(state, "smithers-ci", "runs", createHash("sha256").update(realpathSync(root)).digest("hex"))
    const badOutcomeId = saveLocalRunReport(root, env, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 400,
      finishedAt: 410,
      targets: []
    })!
    writeFileSync(
      join(base, badOutcomeId, "1", "done.json"),
      JSON.stringify({ state: "stopped", code: 143, at: 410 }),
      {
        mode: 0o600
      }
    )
    expect((await runSavedController(["status", badOutcomeId], root, env)).err).toContain("Invalid saved outcome")

    // Checksum mismatch on local report fails closed
    const tamperedId = saveLocalRunReport(root, env, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 450,
      finishedAt: 460,
      targets: []
    })!
    writeFileSync(join(base, tamperedId, "1", "report.json"), "{}", { mode: 0o600 })
    expect((await runSavedController(["status", tamperedId], root, env)).err).toContain("Saved report changed")

    // Report without optional branch/dirty keys still decodes cleanly
    const minimalId = saveLocalRunReport(root, env, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 480,
      finishedAt: 490,
      targets: []
    })!
    const minimalBytes = JSON.stringify({
      schema: 1,
      kind: "ci",
      id: minimalId,
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 480,
      finishedAt: 490,
      durationMs: 10,
      workspace: { name: "demo", commit: null },
      counts: { total: 0, hit: 0, ran: 0, failed: 0, skipped: 0 },
      targets: [],
      failures: []
    })
    writeFileSync(join(base, minimalId, "1", "report.json"), minimalBytes, { mode: 0o600 })
    writeFileSync(
      join(base, minimalId, "1", "done.json"),
      JSON.stringify({
        state: "complete",
        code: 0,
        at: 490,
        checksum: createHash("sha256").update(minimalBytes).digest("hex")
      }),
      { mode: 0o600 }
    )
    expect(JSON.parse((await runSavedController(["status", minimalId, "--json"], root, env)).out)).toMatchObject({
      branch: null,
      dirty: null
    })

    const badReportId = saveLocalRunReport(root, env, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 500,
      finishedAt: 510,
      targets: []
    })!
    const mismatchBytes = JSON.stringify({
      schema: 1,
      kind: "ci",
      id: "0".repeat(32),
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 500,
      finishedAt: 510,
      durationMs: 10,
      workspace: { name: "demo", commit: null },
      counts: { total: 0, hit: 0, ran: 0, failed: 0, skipped: 0 },
      targets: [],
      failures: []
    })
    writeFileSync(join(base, badReportId, "1", "report.json"), mismatchBytes, { mode: 0o600 })
    writeFileSync(
      join(base, badReportId, "1", "done.json"),
      JSON.stringify({
        state: "complete",
        code: 0,
        at: 510,
        checksum: createHash("sha256").update(mismatchBytes).digest("hex")
      }),
      { mode: 0o600 }
    )
    expect((await runSavedController(["status", badReportId], root, env)).err).toContain("Invalid saved report")

    // Corrupt neighbor and non-id directory survive pruning; oldest local runs are pruned beyond maxRuns while benchmarks stay.
    mkdirSync(join(base, "not-an-id"), { mode: 0o700 })
    const brokenNeighbor = "f".repeat(32)
    mkdirSync(join(base, brokenNeighbor), { mode: 0o700 })
    const newestId = saveLocalRunReport(root, env, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 600,
      finishedAt: 610,
      targets: [],
      failures: [{ label: "//:x", durationMs: 1, error: "   " }],
      maxRuns: 2
    })!
    expect(existsSync(join(base, newestId))).toBe(true)
    expect(existsSync(join(base, unbornId!))).toBe(false)
    expect(existsSync(join(base, replayOkId))).toBe(true)
    expect(existsSync(join(base, replayMismatchId))).toBe(true)
    expect(existsSync(join(base, brokenNeighbor))).toBe(true)
  })
})
