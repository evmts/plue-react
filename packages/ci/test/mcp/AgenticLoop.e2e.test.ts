/**
 * Real stdio `smithers-ci mcp` agentic loop E2E:
 * 1. Default read-only mode fails closed on mutating calls while allowing discovery & saved reports.
 * 2. `--allow-run` mode drives a full red -> inspect redacted report -> fix -> green -> warm-hit loop.
 */
import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { ambientEnvironment, nodePath } from "../../src/replay/Environment.ts"
import { gitArguments } from "../../src/replay/Git.vibe"

const ciEntry = fileURLToPath(new URL("../../bin/smithers-ci.mjs", import.meta.url))
const targetsPackage = fileURLToPath(new URL("../../../smithers/build/targets", import.meta.url))

const cleanupPaths: Array<string> = []
afterAll(() => {
  for (const dir of cleanupPaths.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

const makeTemp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanupPaths.push(dir)
  return dir
}

const write = (root: string, rel: string, content: string): void => {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content, "utf8")
}

const git = (cwd: string, env: Record<string, string | undefined>, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", gitArguments(args), {
    cwd,
    encoding: "utf8",
    env: {
      ...env,
      GIT_AUTHOR_NAME: "MCP Agent",
      GIT_AUTHOR_EMAIL: "agent@example.invalid",
      GIT_COMMITTER_NAME: "MCP Agent",
      GIT_COMMITTER_EMAIL: "agent@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null"
    }
  }).trim()

const callFrame = (id: number, code: string): string =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "smithers_ci", arguments: { code } }
  })

const runMcp = async (
  cwd: string,
  env: Record<string, string | undefined>,
  args: ReadonlyArray<string>,
  frames: ReadonlyArray<string>
): Promise<Array<Record<string, unknown>>> => {
  const stdout = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function*() {
        const spawner = yield* ChildProcessSpawner
        const handle = yield* spawner.spawn(
          ChildProcess.make(nodePath(), [ciEntry, "mcp", ...args], {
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
        expect(code, err.slice(-1500)).toBe(0)
        return out
      })
    ).pipe(Effect.provide(NodeServices.layer))
  )
  return stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

const parseCell = (frame: Record<string, unknown>) => {
  const result = frame["result"] as {
    readonly content: ReadonlyArray<{ readonly text: string }>
    readonly isError: boolean
  }
  if (result.isError) return { isError: true as const, raw: result.content[0]?.text ?? "" }
  const payload = JSON.parse(result.content[0]!.text) as {
    readonly ok: boolean
    readonly exitCode?: number
    readonly result: unknown
  }
  return { isError: false as const, ...payload }
}

describe("smithers-ci mcp agentic loop E2E", () => {
  it("fails closed in default read-only mode and completes a red -> fix -> green loop with --allow-run", async () => {
    const repo = makeTemp("ci-mcp-agent-repo-")
    const home = makeTemp("ci-mcp-agent-home-")
    const state = join(home, "state")
    const env: Record<string, string | undefined> = {
      ...ambientEnvironment(),
      HOME: home,
      TMPDIR: home,
      XDG_STATE_HOME: state,
      XDG_CACHE_HOME: join(home, "cache")
    }

    mkdirSync(join(repo, "node_modules", "@smthrs"), { recursive: true })
    write(
      repo,
      "WORKSPACE.ts",
      [
        `import { Smithers as S } from "@smthrs/targets"`,
        `export const Workspace = S.Workspace("agent-loop-fixture", {`,
        `  repository: "git+https://example.invalid/agent-loop.git",`,
        `  cache: S.Cache({ directory: ".flows", outside: true }),`,
        `  host: S.Host({ bins: ["node", "sh"] })`,
        `})`,
        ""
      ].join("\n")
    )
    const secret = "ghp_AgentLoopSecretToken1234567890"
    const stderrSecret = "sk-StderrLeakSecretToken9876543210"
    write(
      repo,
      "PACKAGE.ts",
      [
        `import { Smithers as S } from "@smthrs/targets"`,
        `export const Package = S.Package({`,
        `  targets: {`,
        `    unit: S.Shell.Test({`,
        `      shell: "node src/test.mjs --token ${secret}",`,
        `      data: [S.file("src/test.mjs"), S.file("src/status.txt")],`,
        `      sandbox: "none"`,
        `    })`,
        `  }`,
        `})`,
        ""
      ].join("\n")
    )
    write(repo, "src/status.txt", "red\n")
    write(
      repo,
      "src/test.mjs",
      [
        `import { readFileSync } from "node:fs"`,
        `const state = readFileSync("src/status.txt", "utf8").trim()`,
        `if (state !== "green") {`,
        `  console.error("Assertion failed with token " + ${JSON.stringify(stderrSecret)})`,
        `  process.exit(1)`,
        `}`,
        `console.log("unit-green")`,
        ""
      ].join("\n")
    )

    symlinkSync(targetsPackage, join(repo, "node_modules", "@smthrs", "targets"), "dir")

    git(repo, env, "init", "--quiet", "--initial-branch=main")
    write(repo, ".gitignore", "node_modules/\n.flows/\n")
    git(repo, env, "add", "--all")
    git(repo, env, "commit", "--quiet", "-m", "initial red state")

    // 1. Default read-only MCP fails closed on mutating operations (check/bench/stop/resume).
    const readOnlyFrames = await runMcp(repo, env, [], [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      callFrame(3, "ctx.done(JSON.stringify(await ctx.call('report', { id: 'list' })))"),
      callFrame(4, "ctx.done(JSON.stringify(await ctx.call('check', { jobs: 1 })))"),
      callFrame(5, "ctx.done(JSON.stringify(await ctx.call('bench', { commits: 1 })))"),
      callFrame(6, `ctx.done(JSON.stringify(await ctx.call('stop', { id: '${"a".repeat(32)}' })))`),
      callFrame(7, `ctx.done(JSON.stringify(await ctx.call('resume', { id: '${"b".repeat(32)}' })))`)
    ])
    expect(readOnlyFrames.map((f) => f["id"])).toEqual([1, 2, 3, 4, 5, 6, 7])
    const toolsList = readOnlyFrames[1]!["result"] as {
      readonly tools: ReadonlyArray<{ readonly annotations: { readonly readOnlyHint: boolean } }>
    }
    expect(toolsList.tools[0]!.annotations.readOnlyHint).toBe(true)
    const emptyReports = parseCell(readOnlyFrames[2]!)
    expect(emptyReports).toMatchObject({ isError: false, ok: true, result: [] })
    for (const mutatingFrame of readOnlyFrames.slice(3)) {
      expect(parseCell(mutatingFrame).isError).toBe(true)
    }

    // 2. --allow-run executes RED check and saves redacted failure report.
    const redFrames = await runMcp(repo, env, ["--allow-run"], [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      callFrame(2, "ctx.done(JSON.stringify(await ctx.call('check', { jobs: 1 })))"),
      callFrame(
        3,
        "const runs = await ctx.call('report', { id: 'list' }); " +
          "const detail = runs.result?.[0]?.id ? await ctx.call('report', { id: runs.result[0].id }) : null; " +
          "ctx.done(JSON.stringify({ ok: true, result: { runs, detail } }))"
      )
    ])
    const redCheck = parseCell(redFrames[1]!)
    expect(redCheck.isError).toBe(false)
    if (!redCheck.isError) {
      expect(redCheck.ok).toBe(false)
      expect(redCheck.exitCode).toBe(1)
    }
    const reportCell = parseCell(redFrames[2]!)
    expect(reportCell.isError).toBe(false)
    const reportBundle = (!reportCell.isError ? reportCell.result : {}) as {
      readonly runs: {
        readonly ok: boolean
        readonly result: Array<{
          readonly id: string
          readonly state: string
          readonly ok: boolean
          readonly failedTargets: ReadonlyArray<string>
        }>
      }
      readonly detail: { readonly ok: boolean; readonly exitCode?: number; readonly result: unknown } | null
    }
    expect(reportBundle.runs.ok).toBe(true)
    expect(reportBundle.runs.result).toHaveLength(1)
    expect(reportBundle.runs.result[0]).toMatchObject({ state: "failed", ok: false, failedTargets: ["//:unit"] })
    expect(reportBundle.detail).toMatchObject({ ok: false, exitCode: 1 })
    const text = JSON.stringify(reportBundle.detail?.result)
    expect(text).toContain("//:unit")
    expect(text).not.toContain(secret)
    expect(text).not.toContain(stderrSecret)
    expect(text).toContain("[withheld]")

    // Read-only MCP can also inspect saved failure reports without `--allow-run`.
    const readOnlyInspect = await runMcp(repo, env, [], [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      callFrame(
        2,
        `ctx.done(JSON.stringify(await ctx.call('report', { id: ${JSON.stringify(reportBundle.runs.result[0]!.id)} })))`
      )
    ])
    const roReport = parseCell(readOnlyInspect[1]!)
    expect(roReport).toMatchObject({ isError: false, ok: false, exitCode: 1 })
    expect(JSON.stringify(!roReport.isError ? roReport.result : {})).toContain("//:unit")

    // 3. Agent fixes the defect and re-runs check -> GREEN + warm cache hit.
    write(repo, "src/status.txt", "green\n")
    const greenFrames = await runMcp(repo, env, ["--allow-run"], [
      callFrame(1, "ctx.done(JSON.stringify(await ctx.call('check', { jobs: 1 })))"),
      callFrame(2, "ctx.done(JSON.stringify(await ctx.call('check', { jobs: 1 })))"),
      callFrame(3, "ctx.done(JSON.stringify(await ctx.call('report', { id: 'list' })))")
    ])
    const firstGreen = parseCell(greenFrames[0]!)
    const warmGreen = parseCell(greenFrames[1]!)
    const finalList = parseCell(greenFrames[2]!)
    expect(firstGreen).toMatchObject({ isError: false, ok: true, exitCode: 0 })
    expect(warmGreen).toMatchObject({ isError: false, ok: true, exitCode: 0 })
    if (!firstGreen.isError) {
      const body = firstGreen.result as {
        readonly results: ReadonlyArray<{ readonly label: string; readonly status: string }>
      }
      expect(body.results).toEqual([expect.objectContaining({ label: "//:unit", status: "ran" })])
    }
    if (!warmGreen.isError) {
      const body = warmGreen.result as {
        readonly results: ReadonlyArray<{ readonly label: string; readonly status: string }>
      }
      expect(body.results).toEqual([expect.objectContaining({ label: "//:unit", status: "hit" })])
    }
    if (!finalList.isError) {
      const rows = finalList.result as Array<{ readonly id: string; readonly state: string; readonly ok: boolean }>
      expect(rows.length).toBeGreaterThanOrEqual(2)
      expect(rows.some((row) => row.ok === false && row.state === "failed")).toBe(true)
      expect(rows.some((row) => row.ok === true && row.state === "complete")).toBe(true)
    }
  }, 360_000)
})
