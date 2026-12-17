import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { parse } from "yaml"
import { setup } from "../../src/live/Setup.vibe"
import { trustedWorkflow } from "../../src/live/Workflow.ts"
import { bin, commit, compilerCaches, head, remove, repository, spawn, temporary } from "../cli/repo.ts"

it("keeps checkout read-only, gates the two writers, pins actions and serializes each PR", () => {
  for (const manager of ["npm", "pnpm", "yarn", "bun", undefined] as const) {
    const yaml = trustedWorkflow(manager)
    const { on, permissions, jobs, concurrency } = parse(yaml)
    expect(Object.keys(on)).toEqual(["pull_request", "push", "workflow_dispatch"])
    expect(on.push).toBeNull()
    expect(jobs.verify.if).toBe(
      "github.event_name != 'push' || (github.ref_type == 'branch' && github.ref_name == github.event.repository.default_branch)"
    )
    expect(permissions).toEqual({ contents: "read" })
    expect(concurrency).toEqual({ group: "smithers-ci-${{ github.ref }}", "cancel-in-progress": false })
    expect(jobs.verify.permissions).toBeUndefined()
    expect(JSON.stringify(jobs.verify)).not.toMatch(/token|secrets|write|github (start|finish)/i)
    expect(jobs.verify.steps.at(-1)).toMatchObject({ id: "check", env: { SMITHERS_CI_EXPORT: "true" } })
    expect(jobs.verify.steps.at(-1).run).toContain(" check --fast")
    expect(jobs.verify.outputs.receipt).toBe("${{ steps.check.outputs.smithers_receipt }}")
    expect(jobs.verify.steps[2].if).toBe("runner.environment == 'github-hosted'")
    expect(jobs.verify.steps[2].run).toContain("bubblewrap")
    const head = "${{ github.event.pull_request.head.sha }}"
    expect(jobs.verify.steps[3].if).toBe("runner.environment != 'github-hosted'")
    expect(jobs.verify.steps[3].run).toContain("bwrap --ro-bind / / true")
    expect(jobs.verify.steps[3].run).not.toMatch(/sudo|apt-get/)
    expect(jobs.verify.steps[4].with).toEqual({ "persist-credentials": false, "fetch-depth": 0, ref: head })
    expect(jobs.verify.steps.at(-1).env.SMITHERS_CI_HEAD_SHA).toBe(head)
    expect(jobs.verify.steps.at(-1).env.SMITHERS_CI_BASE_SHA).toBe("${{ github.event.pull_request.base.sha }}")
    expect(jobs.verify.steps.at(-1).run).toContain("test \"$(git rev-parse HEAD)\" = \"$SMITHERS_CI_HEAD_SHA\"")
    expect(jobs.verify.steps.at(-1).run).toContain("args+=(--base \"$SMITHERS_CI_BASE_SHA\")")
    if (manager) expect(JSON.stringify(jobs.verify)).toContain(manager + " install")
    expect(jobs.finish.needs).toEqual(["start", "verify"])
    expect(jobs.finish.if).toContain("always()")
    for (const phase of ["start", "finish"]) {
      const job = jobs[phase]
      expect(job.if).toContain(
        "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository"
      )
      expect(job["continue-on-error"]).toBe(true)
      expect(job.permissions).toEqual({ "pull-requests": "write", checks: "write" })
      expect(JSON.stringify(job)).not.toMatch(/checkout@|cache@|secrets\.|download-artifact/)
      expect(job.steps.at(-1).env.SMITHERS_CI_HEAD_SHA).toBe(head)
      expect(job.steps.at(-1).env.SMITHERS_PR_TOKEN).toBe("${{ github.token }}")
      expect(job.steps.at(-1).run).toContain(" github " + phase)
      expect(job.steps.at(-1).run).not.toContain("${{")
    }
    for (const step of [...jobs.start.steps, ...jobs.verify.steps, ...jobs.finish.steps]) {
      if (step.run) execFileSync("bash", ["-n"], { input: step.run })
    }
    for (const action of yaml.matchAll(/uses: (.+?)@([^\s]+)/g)) expect(action[2]).toMatch(/^[0-9a-f]{40}$/)
  }
})

it("exports a bounded receipt from the real CLI on a dependency-free plain workspace", async () => {
  const root = repository(["initial"])
  const home = temporary("github-export")
  try {
    commit(root, "Plain npm project", {
      "package.json": JSON.stringify({ private: true, scripts: { test: "node -e 'process.exit(0)'" } })
    })
    expect(await setup([], root, { HOME: home, PATH: process.env.PATH })).toBe(0)
    expect(readFileSync(join(root, ".github/workflows/smithers-ci.yml"), "utf8")).toBe(trustedWorkflow("npm"))
    commit(root, "Add Smithers")
    const output = join(home, "output")
    const env = {
      ...compilerCaches,
      HOME: home,
      PATH: process.env.PATH,
      GITHUB_OUTPUT: output,
      SMITHERS_CI_EXPORT: "true",
      GITHUB_STEP_SUMMARY: join(home, "summary"),
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_SHA: head(root),
      GITHUB_REF: "refs/pull/7/merge"
    }
    const result = await spawn(bin, ["check", "--fast"], root, env)
    expect(result.code, result.stderr).toBe(0)
    expect(existsSync(join(root, "node_modules"))).toBe(false)
    const payload = readFileSync(output, "utf8")
    expect(payload).toMatch(/^smithers_receipt=\{[^\n]+\}\n$/)
    expect(JSON.parse(payload.slice(payload.indexOf("=") + 1))).toEqual({
      ok: true,
      revision: env.GITHUB_SHA,
      ran: 1,
      failed: 0,
      incomplete: 0,
      reused: 0,
      elapsedMs: expect.any(Number),
      locations: []
    })
    expect(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8")).toContain("Passed")
    commit(root, "Introduce a diagnostic", {
      "src/test.ts": "export const value = 1",
      "package.json": JSON.stringify({
        private: true,
        scripts: { test: "echo src/test.ts:1:2: private-output; exit 1" }
      })
    })
    const failedOutput = join(home, "failed")
    const failed = await spawn(bin, ["check", "--fast", "--base", env.GITHUB_SHA], root, {
      ...env,
      GITHUB_SHA: "f".repeat(40),
      SMITHERS_CI_HEAD_SHA: head(root),
      GITHUB_OUTPUT: failedOutput
    })
    expect(failed.code, failed.stderr).toBe(1)
    const raw = readFileSync(failedOutput, "utf8")
    expect(raw + failed.stderr + failed.stdout).not.toContain("private-output")
    expect(JSON.parse(raw.slice(raw.indexOf("=") + 1))).toMatchObject({
      ok: false,
      revision: head(root),
      failed: 1,
      locations: [{ path: "src/test.ts", line: 1 }]
    })
    const denied = await spawn(bin, ["github", "finish"], root, env)
    expect(denied.code, denied.stderr).toBe(2)
    expect(denied.stderr).toContain("explicit reporting access")
  } finally {
    remove(root)
    remove(home)
  }
}, 120000)

it("uses the active Yarn major and lockfile to select immutable or first-install behavior", () => {
  const steps = parse(trustedWorkflow("yarn")).jobs.verify.steps
  const script = steps.at(-2).run as string
  expect(script).toContain("version=$(yarn --version)")
  // Exercise the generated shell branches without installing dependencies or needing a network.
  const probe = script.replace("version=$(yarn --version)", "version=$1")
    .replaceAll("test -f yarn.lock", "test \"$2\" = locked")
    .replaceAll("yarn install", "echo yarn install")
  const run = (version: string, lock: boolean) =>
    execFileSync("bash", ["-ec", probe, "yarn-plan", version, lock ? "locked" : "new"], { encoding: "utf8" }).trim()
  expect(run("1.22.22", true)).toBe("yarn install --frozen-lockfile")
  expect(run("1.22.22", false)).toBe("yarn install --no-lockfile")
  for (const version of ["2.4.3", "3.8.4", "4.8.1"]) {
    expect(run(version, true)).toBe("yarn install --immutable")
    expect(run(version, false)).toBe("yarn install")
  }
})
