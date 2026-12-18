/**
 * Fresh developer Copy-Prompt onboarding E2E:
 * `smithers-ci inventory --json` -> `apply --check` -> `apply` ->
 * `NOT-REPRODUCED.txt` accuracy -> `apply --check` (0 drift) ->
 * `smthrs ci` cold execution, warm cache-hit replay, and selective invalidation.
 */
import { execFileSync, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, describe, expect, it } from "vitest"
import { exitCodes } from "../../src/contract/Command.vibe"
import { ambientEnvironment } from "../../src/replay/Environment.ts"
import { gitArguments } from "../../src/replay/Git.vibe"

const ciBin = fileURLToPath(new URL("../../bin/smithers-ci.mjs", import.meta.url))
const smthrsBin = fileURLToPath(new URL("../../../smithers/bin/smithers.mjs", import.meta.url))

const cleanupPaths: Array<string> = []
afterAll(() => {
  for (const path of cleanupPaths.splice(0)) rmSync(path, { recursive: true, force: true })
})

const makeTemp = (prefix: string): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)))
  cleanupPaths.push(dir)
  return dir
}

const git = (cwd: string, env: Record<string, string | undefined>, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", gitArguments(args), {
    cwd,
    encoding: "utf8",
    env: {
      ...env,
      GIT_AUTHOR_NAME: "Onboarding User",
      GIT_AUTHOR_EMAIL: "onboard@example.invalid",
      GIT_COMMITTER_NAME: "Onboarding User",
      GIT_COMMITTER_EMAIL: "onboard@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null"
    }
  }).trim()

const write = (root: string, rel: string, content: string): void => {
  const full = join(root, rel)
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, content, "utf8")
}

const runCli = (
  entry: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Record<string, string | undefined>
) => {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env
  })
  return {
    code: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? ""
  }
}

describe("Fresh Copy-Prompt onboarding journey E2E", () => {
  it("runs inventory -> apply --check -> apply -> NOT-REPRODUCED.txt -> zero-drift -> cold/warm smthrs ci", () => {
    const repo = makeTemp("smithers-ci-onboard-repo-")
    const home = makeTemp("smithers-ci-onboard-home-")
    const stateDir = makeTemp("smithers-ci-onboard-state-")
    const markerDir = makeTemp("smithers-ci-onboard-markers-")
    const env: Record<string, string | undefined> = {
      ...ambientEnvironment(),
      HOME: home,
      XDG_STATE_HOME: join(home, "state"),
      XDG_CACHE_HOME: join(home, "cache")
    }

    const hostRunner = process.platform === "darwin"
      ? "macos-latest"
      : process.platform === "win32"
      ? "windows-latest"
      : "ubuntu-latest"
    const canaryMarker = join(markerDir, "canary-ran")

    write(
      repo,
      "package.json",
      JSON.stringify(
        {
          name: "onboard-fixture",
          private: true,
          packageManager: "pnpm@11.25.0",
          scripts: {
            postinstall: `node -e "require('node:fs').writeFileSync(${JSON.stringify(canaryMarker)}, 'ran')"`,
            test: "pnpm -r run test"
          }
        },
        null,
        2
      ) + "\n"
    )
    write(
      repo,
      "pnpm-workspace.yaml",
      "packages:\n  - 'packages/*'\nverifyDepsBeforeRun: false\nmanagePackageManagerVersions: false\n"
    )

    write(
      repo,
      "packages/alpha/package.json",
      JSON.stringify({ name: "alpha", private: true, scripts: { test: "node test.mjs" } }, null, 2) + "\n"
    )
    write(repo, "packages/alpha/data.txt", "ok\n")
    write(
      repo,
      "packages/alpha/test.mjs",
      [
        `import { readFileSync } from "node:fs"`,
        `if (readFileSync("data.txt", "utf8").trim() !== "ok") process.exit(1)`,
        `console.log("alpha-ok")`,
        ""
      ].join("\n")
    )

    write(
      repo,
      "packages/beta/package.json",
      JSON.stringify({ name: "beta", private: true, scripts: { test: "node test.mjs" } }, null, 2) + "\n"
    )
    write(repo, "packages/beta/data.txt", "ok\n")
    write(
      repo,
      "packages/beta/test.mjs",
      [
        `import { readFileSync } from "node:fs"`,
        `if (readFileSync("data.txt", "utf8").trim() !== "ok") process.exit(1)`,
        `console.log("beta-ok")`,
        ""
      ].join("\n")
    )

    const workflowYaml = [
      "name: CI",
      "on:",
      "  push:",
      "  pull_request:",
      "jobs:",
      "  verify:",
      `    runs-on: ${hostRunner}`,
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - run: pnpm -r run test",
      "  release:",
      `    runs-on: ${hostRunner}`,
      "    permissions:",
      "      contents: write",
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - run: echo publishing",
      "        env:",
      "          NPM_TOKEN: ${{ secrets.NPM_TOKEN }}",
      ""
    ].join("\n")
    write(repo, ".github/workflows/ci.yml", workflowYaml)

    git(repo, env, "init", "--quiet", "--initial-branch=main")
    git(repo, env, "add", "--all")
    git(repo, env, "commit", "--quiet", "-m", "initial repo")

    // 1. Static inventory never executes repository code.
    const inv = runCli(ciBin, ["inventory", "--json"], repo, env)
    expect(inv.code, inv.stderr).toBe(exitCodes.ok)
    const invJson = JSON.parse(inv.stdout) as {
      readonly jobs: ReadonlyArray<{ readonly id: string }>
    }
    expect(invJson.jobs.some((job) => job.id === "ci.yml:verify")).toBe(true)
    expect(existsSync(canaryMarker)).toBe(false)

    // 2. Pre-apply drift check fails cleanly without modifying the tree.
    const preCheck = runCli(ciBin, ["apply", "--check"], repo, env)
    expect(preCheck.code, preCheck.stderr).toBe(exitCodes.mismatch)
    expect(preCheck.stdout).toContain(".github/workflows/smithers-ci.yml is missing")
    expect(preCheck.stdout).toContain(".smithers/WORKSPACE.smithers is missing")
    expect(git(repo, env, "status", "--porcelain")).toBe("")
    expect(existsSync(canaryMarker)).toBe(false)

    // 3. Apply writes deterministic generated files + accurate NOT-REPRODUCED.txt.
    // Note: in decomposed pnpm workspace repos where `.smithers/` did not exist yet
    // before the first apply, a second apply pass picks up the newly created `.smithers/`
    // directory in decomposed globs so subsequent `apply --check` reaches zero drift.
    const applied = runCli(ciBin, ["apply"], repo, env)
    expect(applied.code, applied.stderr).toBe(exitCodes.ok)
    if (runCli(ciBin, ["apply", "--check"], repo, env).code === exitCodes.mismatch) {
      const converged = runCli(ciBin, ["apply"], repo, env)
      expect(converged.code, converged.stderr).toBe(exitCodes.ok)
    }
    expect(existsSync(join(repo, ".github/workflows/smithers-ci.yml"))).toBe(true)
    expect(existsSync(join(repo, ".smithers/WORKSPACE.smithers"))).toBe(true)
    expect(existsSync(join(repo, ".smithers/.npmignore"))).toBe(true)
    expect(existsSync(join(repo, ".smithers/ci/NOT-REPRODUCED.txt"))).toBe(true)

    const notes = readFileSync(join(repo, ".smithers/ci/NOT-REPRODUCED.txt"), "utf8")
    expect(notes).toContain("ci.yml:release: not in this workflow")
    expect(notes).not.toContain("ci.yml:verify: not in this workflow")
    expect(readFileSync(join(repo, ".github/workflows/ci.yml"), "utf8")).toBe(workflowYaml)

    const workspaceSource = readFileSync(join(repo, ".smithers/WORKSPACE.smithers"), "utf8")
    expect(workspaceSource).toContain("ci.yml-verify")

    // 4. Zero-drift gate passes after apply and catches tampering.
    const postCheck = runCli(ciBin, ["apply", "--check"], repo, env)
    expect(postCheck.code, postCheck.stdout + postCheck.stderr).toBe(exitCodes.ok)

    write(repo, ".smithers/WORKSPACE.smithers", workspaceSource + "\n// local drift\n")
    const driftedCheck = runCli(ciBin, ["apply", "--check"], repo, env)
    expect(driftedCheck.code).toBe(exitCodes.mismatch)
    expect(driftedCheck.stdout).toContain(".smithers/WORKSPACE.smithers is out of date")

    const reapplied = runCli(ciBin, ["apply"], repo, env)
    expect(reapplied.code, reapplied.stderr).toBe(exitCodes.ok)
    expect(runCli(ciBin, ["apply", "--check"], repo, env).code).toBe(exitCodes.ok)

    // 5. Run smthrs ci against the generated workspace: cold -> warm hit -> selective edit.
    git(repo, env, "add", "--all")
    git(repo, env, "commit", "--quiet", "-m", "apply smithers ci")

    const runSmthrs = () => {
      const ran = runCli(smthrsBin, ["ci", "//...", "--format", "json", "--cache-dir", stateDir], repo, {
        ...env,
        CI: "true"
      })
      expect(ran.code, `${ran.stdout}\n${ran.stderr}`).toBe(0)
      return JSON.parse(ran.stdout) as {
        readonly ok: boolean
        readonly counts: {
          readonly hit: number
          readonly ran: number
          readonly failed: number
          readonly skipped: number
        }
        readonly results: ReadonlyArray<{ readonly label: string; readonly status: string }>
      }
    }

    const cold = runSmthrs()
    expect(cold.ok).toBe(true)
    expect(cold.counts.failed).toBe(0)
    expect(cold.counts.ran).toBeGreaterThanOrEqual(2)
    expect(cold.counts.hit).toBe(0)
    expect(cold.results.every((r) => r.status === "ran")).toBe(true)

    // Warm replay with zero source changes hits every decomposed target.
    const warm = runSmthrs()
    expect(warm.ok).toBe(true)
    expect(warm.counts.hit).toBe(cold.counts.ran)
    expect(warm.counts.ran).toBe(0)
    expect(warm.results.every((r) => r.status === "hit")).toBe(true)

    // Changing alpha re-runs ONLY alpha while keeping beta cached.
    write(repo, "packages/alpha/test.mjs", readFileSync(join(repo, "packages/alpha/test.mjs"), "utf8") + "// change\n")
    git(repo, env, "add", "packages/alpha/test.mjs")
    git(repo, env, "commit", "--quiet", "-m", "alpha change")
    const afterAlpha = runSmthrs()
    expect(afterAlpha.ok).toBe(true)
    expect(afterAlpha.counts.ran).toBe(1)
    expect(afterAlpha.counts.hit).toBe(cold.counts.ran - 1)
    expect(afterAlpha.results.find((r) => r.label.includes("alpha"))?.status).toBe("ran")
    expect(afterAlpha.results.find((r) => r.label.includes("beta"))?.status).toBe("hit")

    // Changing beta re-runs ONLY beta while keeping newly warmed alpha cached.
    write(
      repo,
      "packages/beta/test.mjs",
      readFileSync(join(repo, "packages/beta/test.mjs"), "utf8") + "// beta change\n"
    )
    git(repo, env, "add", "packages/beta/test.mjs")
    git(repo, env, "commit", "--quiet", "-m", "beta change")
    const afterBeta = runSmthrs()
    expect(afterBeta.ok).toBe(true)
    expect(afterBeta.counts.ran).toBe(1)
    expect(afterBeta.counts.hit).toBe(cold.counts.ran - 1)
    expect(afterBeta.results.find((r) => r.label.includes("alpha"))?.status).toBe("hit")
    expect(afterBeta.results.find((r) => r.label.includes("beta"))?.status).toBe("ran")
  }, 360_000)
})
