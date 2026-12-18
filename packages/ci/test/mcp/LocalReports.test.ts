import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, vi } from "vitest"
import { saveLocalRunReport } from "../../src/cli/Saved.ts"
import { checkWith } from "../../src/live/Check.vibe"
import * as Processes from "../../src/live/Progress.vibe"
import { ambientEnvironment, nodePath } from "../../src/replay/Environment.ts"

const ciEntry = fileURLToPath(new URL("../../bin/smithers-ci.mjs", import.meta.url))

const scratch: Array<string> = []
afterEach(() => {
  vi.restoreAllMocks()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const makeTemp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  scratch.push(dir)
  return dir
}

const write = (root: string, rel: string, content: string | object): void => {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, typeof content === "string" ? content : JSON.stringify(content, null, 2))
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

const cell = (id: number, code: string): string =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "smithers_ci", arguments: { code } }
  })

const runMcp = async (
  cwd: string,
  env: Record<string, string | undefined>,
  frames: ReadonlyArray<string>
): Promise<Array<Record<string, unknown>>> => {
  const stdout = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function*() {
        const spawner = yield* ChildProcessSpawner
        const handle = yield* spawner.spawn(
          ChildProcess.make(nodePath(), [ciEntry, "mcp"], {
            cwd,
            env,
            extendEnv: false,
            stdin: Stream.encodeText(Stream.make(frames.join("\n") + "\n"))
          })
        )
        const [out, err, code] = yield* Effect.all(
          [
            Stream.mkString(Stream.decodeText(handle.stdout)),
            Stream.mkString(Stream.decodeText(handle.stderr)),
            handle.exitCode
          ],
          { concurrency: "unbounded" }
        )
        expect(code, err.slice(-1000)).toBe(0)
        return out
      })
    ).pipe(Effect.provide(NodeServices.layer))
  )
  return stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
}

const cellResult = (frame: Record<string, unknown>): {
  readonly ok: boolean
  readonly exitCode?: number
  readonly result: unknown
  readonly isError: boolean
} => {
  const result = frame["result"] as {
    readonly content: ReadonlyArray<{ readonly text: string }>
    readonly isError: boolean
  }
  const parsed = JSON.parse(result.content[0]!.text) as {
    readonly ok: boolean
    readonly exitCode?: number
    readonly result: unknown
  }
  return { ...parsed, isError: result.isError }
}

describe("MCP saved local CI reports end-to-end", () => {
  it(
    "exposes cold, cache-hit, and failing local build-cli runs with redacted diagnostics through read-only MCP",
    async () => {
      const repo = makeTemp("ci-mcp-local-repo-")
      const home = makeTemp("ci-mcp-local-home-")
      const state = join(home, "state")

      git(repo, "init", "-q", "--initial-branch=main")
      write(repo, "package.json", { name: "tinycloud-demo", workspaces: ["packages/*"] })
      git(repo, "add", ".")
      git(repo, "commit", "-qm", "initial workspace")
      const headSha = git(repo, "rev-parse", "HEAD")

      const env = {
        PATH: ambientEnvironment()["PATH"],
        HOME: home,
        TMPDIR: tmpdir(),
        XDG_STATE_HOME: state
      }

      // Before any local run, MCP catalog is empty (degrades cleanly).
      const before = await runMcp(repo, env, [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        cell(2, "ctx.done(JSON.stringify(await ctx.call('report', {id:'list'})))")
      ])
      expect(cellResult(before[1]!)).toMatchObject({ ok: true, exitCode: 0, result: [], isError: false })

      // 1) Cold local build
      const coldId = saveLocalRunReport(repo, env, {
        runner: "build-cli",
        command: "build",
        ok: true,
        startedAt: 1000,
        finishedAt: 1200,
        durationMs: 200,
        head: headSha,
        branch: "main",
        dirty: false,
        workspaceName: "tinycloud-demo",
        targets: [
          { label: "//packages/a:build", status: "ran", durationMs: 120 },
          { label: "//packages/b:build", status: "ran", durationMs: 80 }
        ]
      })
      expect(coldId).toMatch(/^[a-f0-9]{32}$/)

      // 2) Warm cache-hit build
      const hitId = saveLocalRunReport(repo, env, {
        runner: "build-cli",
        command: "build",
        ok: true,
        startedAt: 2000,
        finishedAt: 2010,
        durationMs: 10,
        head: headSha,
        branch: "main",
        dirty: false,
        workspaceName: "tinycloud-demo",
        targets: [
          { label: "//packages/a:build", status: "hit", durationMs: 5 },
          { label: "//packages/b:build", status: "hit", durationMs: 5 }
        ]
      })
      expect(hitId).toMatch(/^[a-f0-9]{32}$/)

      // 3) Failing build that leaks secrets in diagnostics
      const envSecret = "super-secret-env-token-98765"
      const ghToken = "ghp_1234567890abcdefghij1234567890abcd"
      const bearer = "eyJhbGciOiJIUzI1NiJ9.secretpayload.sig"
      const failId = saveLocalRunReport(repo, { ...env, MY_API_TOKEN: envSecret }, {
        runner: "build-cli",
        command: "build",
        ok: false,
        startedAt: 3000,
        finishedAt: 3100,
        durationMs: 100,
        head: headSha,
        branch: "main",
        dirty: true,
        workspaceName: "tinycloud-demo",
        targets: [
          {
            label: "//packages/a:build",
            status: "failed",
            durationMs: 100,
            error: `TypeError: broken export token=${envSecret} ${ghToken} Authorization: Bearer ${bearer}`,
            fix: "Retry with smthrs ci //packages/a:build"
          },
          {
            label: "//packages/b:build",
            status: "skipped",
            durationMs: 0,
            blockedBy: "//packages/a:build"
          }
        ]
      })
      expect(failId).toMatch(/^[a-f0-9]{32}$/)

      // Query read-only MCP (exact TinyCloud requests.jsonl sequence + status/report inspection)
      const after = await runMcp(repo, env, [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fork-test", version: "1" } }
        }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        cell(3, "ctx.done(JSON.stringify(await ctx.call('capabilities', {})))"),
        cell(4, "ctx.done(JSON.stringify(await ctx.call('report', {id:'list'})))")
      ])

      const caps = cellResult(after[2]!)
      expect(caps.ok).toBe(true)
      expect(caps.result).toMatchObject({ mode: "read-only" })

      const listed = cellResult(after[3]!)
      expect(listed.ok).toBe(true)
      const runs = listed.result as Array<Record<string, unknown>>
      expect(runs).toHaveLength(3)

      const failingSummary = runs.find((run) => run["state"] === "failed")!
      const hitSummary = runs.find((run) =>
        run["state"] === "complete" && (run["counts"] as { hit: number }).hit === 2
      )!
      const coldSummary = runs.find((run) =>
        run["state"] === "complete" && (run["counts"] as { ran: number }).ran === 2
      )!
      expect(failingSummary).toMatchObject({
        kind: "ci",
        runner: "build-cli",
        command: "build",
        state: "failed",
        ok: false,
        head: headSha,
        branch: "main",
        dirty: true,
        workspace: "tinycloud-demo",
        failedTargets: ["//packages/a:build"]
      })
      expect(hitSummary).toMatchObject({
        kind: "ci",
        runner: "build-cli",
        command: "build",
        state: "complete",
        ok: true,
        head: headSha,
        branch: "main",
        dirty: false,
        workspace: "tinycloud-demo",
        counts: { total: 2, hit: 2, ran: 0, failed: 0, skipped: 0 }
      })
      expect(coldSummary).toMatchObject({
        counts: { total: 2, hit: 0, ran: 2, failed: 0, skipped: 0 }
      })

      // Fetch full report & status for both cache-hit run and failing run via read-only MCP
      const details = await runMcp(repo, env, [
        cell(1, `ctx.done(JSON.stringify(await ctx.call('report', {id: ${JSON.stringify(hitSummary["id"])}})))`),
        cell(2, `ctx.done(JSON.stringify(await ctx.call('report', {id: ${JSON.stringify(failingSummary["id"])}})))`),
        cell(3, `ctx.done(JSON.stringify(await ctx.call('status', {id: ${JSON.stringify(failingSummary["id"])}})))`),
        cell(4, `ctx.done(JSON.stringify(await ctx.call('check', {})))`)
      ])

      const hitReport = cellResult(details[0]!)
      expect(hitReport.ok).toBe(true)
      expect(hitReport.exitCode).toBe(0)
      expect(hitReport.result).toMatchObject({
        schema: 1,
        kind: "ci",
        runner: "build-cli",
        command: "build",
        ok: true,
        workspace: { name: "tinycloud-demo", commit: headSha, branch: "main", dirty: false },
        counts: { total: 2, hit: 2, ran: 0, failed: 0, skipped: 0 },
        failures: []
      })
      expect((hitReport.result as { targets: Array<{ status: string }> }).targets.map((t) => t.status))
        .toEqual(["hit", "hit"])

      const failReport = cellResult(details[1]!)
      expect(failReport.isError).toBe(false)
      expect(failReport.exitCode).toBe(1)
      const failBody = failReport.result as {
        readonly ok: boolean
        readonly targets: ReadonlyArray<
          { readonly label: string; readonly status: string; readonly blockedBy?: string }
        >
        readonly failures: ReadonlyArray<{ readonly label: string; readonly error: string; readonly fix?: string }>
      }
      expect(failBody.ok).toBe(false)
      expect(failBody.targets).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: "//packages/a:build", status: "failed" }),
        expect.objectContaining({ label: "//packages/b:build", status: "skipped", blockedBy: "//packages/a:build" })
      ]))
      expect(failBody.failures).toHaveLength(1)
      expect(failBody.failures[0]!.error).toContain("TypeError: broken export")
      expect(failBody.failures[0]!.fix).toContain("//packages/a:build")

      // Redaction holds across list, status, and full report
      const serialized = JSON.stringify([listed, details[1], details[2]])
      expect(serialized).not.toContain(envSecret)
      expect(serialized).not.toContain(ghToken)
      expect(serialized).not.toContain(bearer)
      expect(serialized).toContain("[withheld]")

      // Read-only MCP still refuses mutating operations
      expect((details[3]!["result"] as { isError: boolean }).isError).toBe(true)
    },
    90_000
  )

  it("saves smithers-ci check reports with captured failure diagnostics and serves them via MCP", async () => {
    const repo = makeTemp("ci-mcp-check-repo-")
    const home = makeTemp("ci-mcp-check-home-")
    const state = join(home, "state")

    git(repo, "init", "-q", "--initial-branch=main")
    write(repo, "README.md", "demo\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "init")
    const headSha = git(repo, "rev-parse", "HEAD")

    vi.spyOn(console, "log").mockImplementation(() => undefined)
    vi.spyOn(console, "error").mockImplementation(() => undefined)

    const env = {
      PATH: ambientEnvironment()["PATH"],
      HOME: home,
      TMPDIR: tmpdir(),
      XDG_STATE_HOME: state
    }

    const receipt = {
      ok: false,
      counts: { hit: 1, ran: 0, failed: 1, skipped: 0 },
      results: [
        { label: "//pkg:build", status: "hit", key: "k1", durationMs: 5 },
        { label: "//pkg:lint", status: "failed", key: "k2", durationMs: 42 }
      ]
    }
    const secret = "ghp_secretTokenValue1234567890abcdef"
    const runner: Parameters<typeof checkWith>[0] = {
      capture: (exe, command, cwd, childEnv) => Processes.capture(exe, command, cwd, childEnv),
      monitor: (_exe, command, cwd, childEnv, notify, risk, progress, payload, observations, failures) => {
        writeFileSync(command[command.indexOf("--results-file") + 1]!, JSON.stringify(receipt))
        expect(childEnv["SMITHERS_CI_SUPPRESS_SAVED_REPORT"]).toBe("1")
        const script =
          `process.stderr.write("//pkg:build  hit  5ms\\n//pkg:lint  failed  42ms  ESLint error with ${secret}\\n"); process.exitCode = 1`
        return Processes.monitor(
          process.execPath,
          ["-e", script],
          cwd,
          {},
          notify,
          risk,
          progress,
          payload,
          observations,
          failures
        )
      }
    }

    const code = await checkWith(runner, ["--json"], repo, env)
    expect(code).toBe(1)

    const mcp = await runMcp(repo, env, [
      cell(1, "ctx.done(JSON.stringify(await ctx.call('report', {id:'list'})))")
    ])
    const listed = cellResult(mcp[0]!)
    expect(listed.ok).toBe(true)
    const rows = listed.result as Array<Record<string, unknown>>
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      kind: "ci",
      runner: "smithers-ci",
      command: "check",
      state: "failed",
      ok: false,
      head: headSha,
      counts: { total: 2, hit: 1, ran: 0, failed: 1, skipped: 0 },
      failedTargets: ["//pkg:lint"]
    })

    const reportCall = await runMcp(repo, env, [
      cell(1, `ctx.done(JSON.stringify(await ctx.call('report', {id: ${JSON.stringify(rows[0]!["id"])}})))`)
    ])
    const detail = cellResult(reportCall[0]!)
    expect(detail.exitCode).toBe(1)
    const body = detail.result as { failures: Array<{ error: string; fix?: string }> }
    expect(body.failures[0]!.error).toContain("ESLint error")
    expect(body.failures[0]!.error).not.toContain(secret)
    expect(body.failures[0]!.error).toContain("[withheld]")
    expect(body.failures[0]!.fix).toBe("Retry with smthrs ci //pkg:lint")
  }, 65_000)

  it("enforces path confinement and degrades gracefully when corrupt or tampered entries exist", async () => {
    const repo = makeTemp("ci-mcp-safety-repo-")
    const home = makeTemp("ci-mcp-safety-home-")
    const state = join(home, "state")

    git(repo, "init", "-q", "--initial-branch=main")
    write(repo, "README.md", "demo\n")
    git(repo, "add", ".")
    git(repo, "commit", "-qm", "init")

    const env = {
      PATH: ambientEnvironment()["PATH"],
      HOME: home,
      TMPDIR: tmpdir(),
      XDG_STATE_HOME: state
    }

    // State directory inside checkout is strictly refused without creating files in checkout.
    const insideState = join(repo, ".evil-state")
    expect(
      saveLocalRunReport(repo, { ...env, XDG_STATE_HOME: insideState }, {
        runner: "build-cli",
        command: "ci",
        ok: true,
        startedAt: 1000,
        finishedAt: 1050,
        targets: [{ label: "//:ok", status: "hit", durationMs: 5 }]
      })
    ).toBeUndefined()
    expect(existsSync(insideState)).toBe(false)

    // Save one valid run and one run that we will tamper with.
    const validId = saveLocalRunReport(repo, env, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 1000,
      finishedAt: 1020,
      targets: [{ label: "//:build", status: "hit", durationMs: 10 }]
    })
    const tamperedId = saveLocalRunReport(repo, env, {
      runner: "build-cli",
      command: "ci",
      ok: true,
      startedAt: 2000,
      finishedAt: 2020,
      targets: [{ label: "//:test", status: "ran", durationMs: 20 }]
    })
    expect(validId).toMatch(/^[a-f0-9]{32}$/)
    expect(tamperedId).toMatch(/^[a-f0-9]{32}$/)

    const base = join(state, "smithers-ci", "runs", createHash("sha256").update(realpathSync(repo)).digest("hex"))
    // Tamper with report.json after writing done.json checksum.
    writeFileSync(join(base, tamperedId!, "1", "report.json"), JSON.stringify({ tampered: true }), { mode: 0o600 })
    // Add a corrupt directory and a symlinked directory and a world-readable run directory.
    const corruptId = "c".repeat(32)
    mkdirSync(join(base, corruptId), { mode: 0o700 })
    writeFileSync(join(base, corruptId, "plan.json"), "{not-json", { mode: 0o600 })
    const symlinkId = "d".repeat(32)
    symlinkSync(repo, join(base, symlinkId))
    const looseId = "e".repeat(32)
    mkdirSync(join(base, looseId), { mode: 0o755 })
    chmodSync(join(base, looseId), 0o755)

    const mcp = await runMcp(repo, env, [
      cell(1, "ctx.done(JSON.stringify(await ctx.call('report', {id:'list'})))"),
      cell(2, `ctx.done(JSON.stringify(await ctx.call('report', {id: ${JSON.stringify(tamperedId)}})))`),
      cell(3, `ctx.done(JSON.stringify(await ctx.call('report', {id: ${JSON.stringify(symlinkId)}})))`),
      cell(4, `ctx.done(JSON.stringify(await ctx.call('report', {id: '../escape'})))`)
    ])

    // List skips corrupt/tampered/symlinked/loose entries and still returns the valid run.
    const listed = cellResult(mcp[0]!)
    expect(listed.ok).toBe(true)
    expect(listed.result).toEqual([expect.objectContaining({ id: validId, kind: "ci", state: "complete" })])

    // Direct access to tampered or symlinked run fails closed.
    expect(cellResult(mcp[1]!).ok).toBe(false)
    expect(cellResult(mcp[2]!).ok).toBe(false)
    // Path traversal ID is rejected at MCP argument validation boundary.
    expect((mcp[3]!["result"] as { isError: boolean }).isError).toBe(true)
  }, 65_000)
})
