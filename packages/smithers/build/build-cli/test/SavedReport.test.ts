import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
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
import { afterEach, describe, expect, it } from "vitest"
import type * as Executor from "../src/Executor.ts"
import { saveExecutionSummary } from "../src/internal/SavedReport.ts"

const scratch: Array<string> = []
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

const git = (cwd: string, ...args: Array<string>): string =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      PATH: process.env["PATH"],
      HOME: cwd,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com"
    }
  }).trim()

const sampleSummary = (overrides: Partial<Executor.Summary> = {}): Executor.Summary => ({
  verb: "ci",
  pattern: "//...",
  jobs: 4,
  durationMs: 125,
  ok: true,
  counts: { hit: 1, ran: 1, failed: 0, skipped: 0 },
  results: [
    { label: "//pkg:build", target: "Shell.Build", status: "hit", durationMs: 5, key: "k1" },
    { label: "//pkg:test", target: "Shell.Test", status: "ran", durationMs: 120, key: "k2", notReused: "src changed" }
  ],
  ...overrides
})

describe("build-cli SavedReport persistence", () => {
  it("writes private checksummed local CI reports with redaction, git context, and failure diagnostics", async () => {
    const repo = makeTemp("build-cli-saved-repo-")
    const home = makeTemp("build-cli-saved-home-")
    const state = join(home, "state")

    git(repo, "init", "-q", "--initial-branch=main")
    writeFileSync(join(repo, "README.md"), "hello\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "init")
    const commitSha = git(repo, "rev-parse", "HEAD")

    const secret = "super-secret-build-token-4242"
    const env = {
      PATH: process.env["PATH"],
      HOME: home,
      XDG_STATE_HOME: state,
      BUILD_API_TOKEN: secret
    }

    const passId = await saveExecutionSummary({
      workspaceRoot: repo,
      workspaceName: "demo-workspace",
      summary: sampleSummary(),
      environment: env,
      finishedAt: 10_000
    })
    expect(passId).toMatch(/^[a-f0-9]{32}$/)

    const failId = await saveExecutionSummary({
      workspaceRoot: repo,
      workspaceName: "demo-workspace",
      summary: sampleSummary({
        ok: false,
        counts: { hit: 0, ran: 0, failed: 1, skipped: 1, cancelled: 0 },
        results: [
          {
            label: "//pkg:lint",
            target: "Shell.Test",
            status: "failed",
            durationMs: 80,
            key: "k3",
            error: `eslint failed using ${secret} Authorization: Bearer tok_secret_abc`
          },
          {
            label: "//pkg:test",
            target: "Shell.Test",
            status: "skipped",
            durationMs: 0,
            key: "k4",
            blockedBy: "//pkg:lint"
          }
        ]
      }),
      environment: env,
      finishedAt: 20_000
    })
    expect(failId).toMatch(/^[a-f0-9]{32}$/)

    const base = join(state, "smithers-ci", "runs", createHash("sha256").update(realpathSync(repo)).digest("hex"))
    const dir = join(base, failId!)
    const folder = join(dir, "1")
    expect(statSync(dir).mode & 0o077).toBe(0)
    expect(statSync(join(dir, "plan.json")).mode & 0o077).toBe(0)
    expect(statSync(join(folder, "report.json")).mode & 0o077).toBe(0)
    expect(statSync(join(folder, "done.json")).mode & 0o077).toBe(0)

    const reportBytes = readFileSync(join(folder, "report.json"), "utf8")
    const done = JSON.parse(readFileSync(join(folder, "done.json"), "utf8")) as {
      state: string
      code: number
      checksum: string
    }
    expect(done).toMatchObject({
      state: "failed",
      code: 1,
      checksum: createHash("sha256").update(reportBytes).digest("hex")
    })
    const report = JSON.parse(reportBytes) as {
      kind: string
      runner: string
      ok: boolean
      workspace: { name: string; commit: string; branch: string; dirty: boolean }
      counts: { total: number; failed: number; skipped: number }
      failures: Array<{ label: string; error: string; fix?: string }>
    }
    expect(report).toMatchObject({
      kind: "ci",
      runner: "build-cli",
      ok: false,
      workspace: { name: "demo-workspace", commit: commitSha, branch: "main", dirty: false },
      counts: { total: 2, failed: 1, skipped: 1 }
    })
    expect(report.failures[0]!.error).toContain("eslint failed")
    expect(report.failures[0]!.error).not.toContain(secret)
    expect(report.failures[0]!.error).not.toContain("tok_secret_abc")
    expect(report.failures[0]!.fix).toBe("Retry with smthrs ci //pkg:lint")
  })

  it("distinguishes an unborn branch, detached HEAD, and unavailable Git from a clean checkout", async () => {
    const parent = makeTemp("build-cli-parent-repo-")
    git(parent, "init", "-q", "--initial-branch=parent")
    git(parent, "commit", "--allow-empty", "-qm", "parent")
    const repo = join(parent, "nested")
    mkdirSync(repo)
    const state = makeTemp("build-cli-context-state-")
    git(repo, "init", "-q", "--initial-branch=main")
    const base = join(state, "smithers-ci", "runs", createHash("sha256").update(realpathSync(repo)).digest("hex"))
    const read = async (path = process.env["PATH"], signal?: AbortSignal) => {
      const id = await saveExecutionSummary({
        workspaceRoot: repo,
        environment: { PATH: path, XDG_STATE_HOME: state, GIT_DIR: join(parent, ".git"), GIT_WORK_TREE: parent },
        signal,
        summary: sampleSummary()
      })
      expect(id).toBeDefined()
      const dir = join(base, id!)
      const plan = JSON.parse(readFileSync(join(dir, "plan.json"), "utf8"))
      const { workspace } = JSON.parse(readFileSync(join(dir, "1", "report.json"), "utf8"))
      expect(plan.head).toEqual(workspace.commit)
      expect(plan.branch).toEqual(workspace.branch)
      expect(plan.dirty).toEqual(workspace.dirty)
      return workspace
    }

    expect(await read()).toMatchObject({ commit: null, branch: "main", dirty: false })
    git(repo, "commit", "--allow-empty", "-qm", "init")
    git(repo, "checkout", "--detach", "-q")
    writeFileSync(join(repo, "untracked"), "new")
    expect(await read()).toMatchObject({ commit: git(repo, "rev-parse", "HEAD"), branch: null, dirty: true })
    const missing = await read(state)
    const cancelled = await read(process.env["PATH"], AbortSignal.abort())
    rmSync(join(repo, ".git", "HEAD"))
    for (const workspace of [missing, cancelled, await read()]) {
      expect(workspace).toMatchObject({ commit: null, branch: null })
      expect(workspace).not.toHaveProperty("dirty")
    }
  })

  it.each([1, 51])("keeps late failures separate from the 500-target detail cap (failed = %i)", async (failed) => {
    const repo = makeTemp("build-cli-saved-repo-")
    const state = makeTemp("build-cli-saved-state-")
    git(repo, "init", "-q", "--initial-branch=main")
    const secret = "private-token-value"
    const hit = sampleSummary().results[0]!
    const id = (await saveExecutionSummary({
      workspaceRoot: repo,
      environment: { PATH: process.env["PATH"], XDG_STATE_HOME: state, BUILD_API_TOKEN: secret },
      summary: sampleSummary({
        ok: false,
        counts: { hit: 500, ran: 0, failed, skipped: 0 },
        results: [
          ...Array.from({ length: 500 }, (_, i) => ({ ...hit, label: `//pkg:hit${i}` })),
          ...Array.from({ length: failed }, (_, i) => ({
            ...hit,
            label: `//pkg:failed${i}`,
            status: "failed" as const,
            error: `failure ${secret}`
          }))
        ]
      })
    }))!
    const base = join(state, "smithers-ci", "runs", createHash("sha256").update(realpathSync(repo)).digest("hex"))
    const bytes = readFileSync(join(base, id, "1", "report.json"), "utf8")
    expect(bytes).not.toContain(secret)
    const saved = JSON.parse(bytes)
    expect(saved.counts).toMatchObject({ total: 500 + failed, hit: 500, failed })
    expect(saved.targets).toHaveLength(500)
    expect(saved.failures).toHaveLength(Math.min(failed, 50))
    expect(saved.failures[0]).toMatchObject({
      label: "//pkg:failed0",
      error: "failure [REDACTED]",
      fix: "Retry with smthrs ci //pkg:failed0"
    })
  })

  it("enforces path confinement, suppression flags, non-git refusal, and pruning", async () => {
    const repo = makeTemp("build-cli-guard-repo-")
    const home = makeTemp("build-cli-guard-home-")
    const state = join(home, "state")
    const env = { PATH: process.env["PATH"], HOME: home, XDG_STATE_HOME: state }

    // Non-git directory is skipped cleanly.
    expect(await saveExecutionSummary({ workspaceRoot: repo, summary: sampleSummary(), environment: env }))
      .toBeUndefined()

    git(repo, "init", "-q", "--initial-branch=main")
    // Suppressed via env or missing HOME/XDG_STATE_HOME.
    expect(
      await saveExecutionSummary({
        workspaceRoot: repo,
        summary: sampleSummary(),
        environment: { ...env, SMITHERS_CI_SUPPRESS_SAVED_REPORT: "1" }
      })
    ).toBeUndefined()
    expect(
      await saveExecutionSummary({
        workspaceRoot: repo,
        summary: sampleSummary(),
        environment: { ...env, SMITHERS_CI_SAVE_REPORT: "0" }
      })
    ).toBeUndefined()
    expect(
      await saveExecutionSummary({
        workspaceRoot: repo,
        summary: sampleSummary(),
        environment: { PATH: process.env["PATH"] }
      })
    ).toBeUndefined()

    // Relative state dir or state dir inside checkout is refused.
    expect(
      await saveExecutionSummary({
        workspaceRoot: repo,
        summary: sampleSummary(),
        environment: { ...env, XDG_STATE_HOME: "relative/state" }
      })
    ).toBeUndefined()
    const inside = join(repo, ".state")
    expect(
      await saveExecutionSummary({
        workspaceRoot: repo,
        summary: sampleSummary(),
        environment: { ...env, XDG_STATE_HOME: inside }
      })
    ).toBeUndefined()
    expect(existsSync(inside)).toBe(false)

    // Symlinked or group-readable state subdir is refused.
    mkdirSync(state, { mode: 0o700 })
    symlinkSync(repo, join(state, "smithers-ci"))
    expect(await saveExecutionSummary({ workspaceRoot: repo, summary: sampleSummary(), environment: env }))
      .toBeUndefined()
    rmSync(join(state, "smithers-ci"))
    mkdirSync(join(state, "smithers-ci"), { mode: 0o755 })
    chmodSync(join(state, "smithers-ci"), 0o755)
    expect(await saveExecutionSummary({ workspaceRoot: repo, summary: sampleSummary(), environment: env }))
      .toBeUndefined()
    chmodSync(join(state, "smithers-ci"), 0o700)

    // Retention pruning keeps newest local CI runs and leaves benchmark runs untouched.
    const base = join(state, "smithers-ci", "runs", createHash("sha256").update(realpathSync(repo)).digest("hex"))
    const id1 = (await saveExecutionSummary({
      workspaceRoot: repo,
      summary: sampleSummary(),
      environment: env,
      finishedAt: 1000,
      maxRuns: 2
    }))!
    const benchmarkId = "a".repeat(32)
    mkdirSync(join(base, benchmarkId), { mode: 0o700 })
    writeFileSync(
      join(base, benchmarkId, "plan.json"),
      JSON.stringify({ head: "0".repeat(40), plan: "1".repeat(64), commits: 1 }),
      {
        mode: 0o600
      }
    )
    const id2 = (await saveExecutionSummary({
      workspaceRoot: repo,
      summary: sampleSummary(),
      environment: env,
      finishedAt: 2000,
      maxRuns: 2
    }))!
    const id3 = (await saveExecutionSummary({
      workspaceRoot: repo,
      summary: sampleSummary(),
      environment: env,
      finishedAt: 3000,
      maxRuns: 2
    }))!
    expect(readdirSync(base).sort()).toEqual([benchmarkId, id2, id3].sort())
    expect(existsSync(join(base, id1))).toBe(false)
  })
})
