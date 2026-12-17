import * as Effect from "effect/Effect"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { parse } from "yaml"
import { type Ci, ci } from "../src/contract/Inventory.vibe"
import { files } from "../src/generate/index.vibe"

import { assemble } from "../src/inventory/Draft.vibe"
import { readWorkflow } from "../src/inventory/GithubActions.vibe"

const flags = { SMITHERS_COBUILD_OFFLINE: "true", SMITHERS_CI_PORTABLE: "true" }
const workflow = (env: Record<string, string>, inheritEnv: string[] = [], inputs = ["src/**"]) => {
  const doc = {
    version: 1,
    repository: "example/repo",
    commit: "a".repeat(40),
    toolchains: [],
    jobs: [{
      id: "test",
      source: "github-actions",
      file: ".github/workflows/ci.yml",
      name: "test",
      needs: [],
      triggers: ["push", "pull_request"],
      matrix: [],
      unsupported: [],
      steps: [{ id: "test:1", command: "grep ok src/a", cwd: "", env, secrets: [], inputs, from: "test:1" }]
    }]
  } as unknown as Ci
  const output = Effect.runSync(files(doc, { inheritEnv }))
  return parse(output.find((file) => file.path.endsWith(".yml"))!.content).jobs
}

describe("planning portable checks", () => {
  it("does not change the workflow on ordinary checks or ambient inputs", () => {
    expect(workflow({}).plan).toBeUndefined()
    expect(workflow({ SMITHERS_CI_PORTABLE: "true" }).plan).toBeUndefined()
    expect(workflow(flags, ["VERSION"]).plan).toBeUndefined()
  })

  it("plans a real imported check with explicit inputs and refuses volatile commands", () => {
    const imported = (command: string, inputs = "src/**,package.json") => {
      const file = ".github/workflows/ci.yml"
      const parsed = readWorkflow(
        file,
        `name: checks
on: [push]
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: ${command}
        env:
          SMITHERS_COBUILD_OFFLINE: "true"
          SMITHERS_CI_PORTABLE: "true"
          SMITHERS_CI_INPUTS: "${inputs}"
`
      )
      const doc = ci(assemble("example/repo", "a".repeat(40), [parsed]))
      expect(doc.jobs[0]?.steps[0]?.runner).toBeDefined()
      const output = Effect.runSync(files(doc))
      return parse(output.find((f) => f.path.endsWith(".yml"))!.content).jobs
    }
    expect(imported("node --test src/check.test.mjs").plan).toBeDefined()
    expect(imported("echo $GITHUB_SHA").plan).toBeUndefined()
    expect(imported("echo $RUNNER_OS").plan).toBeUndefined()
    expect(imported("echo hello", "../unsafe").plan).toBeUndefined()
  })

  it("executes the generated planner against real commits and schedules every miss", () => {
    const jobs = workflow(flags)
    expect(jobs.ci.needs).toBe("plan")
    expect(jobs.ci.steps.at(-1).uses).toMatch(/^actions\/cache\/save@/)
    expect(jobs.ci.steps.at(-1).if).toContain("success()")
    const steps = jobs.plan.steps
    const probe = steps.find((s: { id: string }) => s.id === "proof")
    const choose = steps.at(-1)
    const lookup = steps.find((s: { id: string }) => s.id === "hit0")
    expect(lookup.with["lookup-only"]).toBe(true)
    expect(lookup.with.enableCrossOsArchive).toBe(true)
    expect(jobs.ci.steps.at(-1).with.enableCrossOsArchive).toBe(true)
    expect(jobs.ci.steps.at(-1).with.key).toContain("strategy.job-index")
    expect(probe.if).toContain("default_branch")
    const cwd = mkdtempSync(join(tmpdir(), "smthrs-proof-"))
    const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim()
    const write = (path: string, value: string) => writeFileSync(join(cwd, path), value)
    const commit = () => {
      git("add", ".")
      git("-c", "user.name=test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture")
      return git("rev-parse", "HEAD")
    }
    const run = (script: string, env: Record<string, string>) => {
      const output = join(cwd, ".git", "out")
      writeFileSync(output, "")
      execFileSync("bash", ["-c", script], {
        cwd,
        env: { ...process.env, ...env, GITHUB_OUTPUT: output }
      })
      return readFileSync(output, "utf8").trim()
    }
    try {
      git("init", "-q")
      for (const dir of ["src", ".github/workflows", ".smithers"]) mkdirSync(join(cwd, dir), { recursive: true })
      write(".github/workflows/smithers-ci.yml", "first")
      write(".smithers/WORKSPACE.smithers", "offline")
      write("src/a", "ok")
      const key = (sha: string, platform = "linux-1") =>
        run(probe.run, {
          ...probe.env,
          DEFAULT_BRANCH: "main",
          GITHUB_REF: "refs/heads/main",
          GITHUB_SHA: sha,
          PLATFORM: platform
        }).split("=")[1]
      const sha = commit()
      const original = key(sha)
      expect(original).toMatch(/^smthrs-proof-v1-[a-f0-9]{64}$/)
      expect(key(sha, "")).toBeUndefined()
      expect(key(sha, "linux-2")).not.toEqual(original)
      write("README.md", "unrelated")
      expect(key(sha)).toBeUndefined()
      expect(key(commit())).toEqual(original)
      const keys = () =>
        ["./src/**", "src/./**", "src//**"].map((pattern) => {
          const scope = workflow(flags, [], [pattern]).plan.steps.find((s: { id: string }) => s.id === "proof")
          return run(scope.run, {
            ...scope.env,
            DEFAULT_BRANCH: "main",
            GITHUB_REF: "refs/heads/main",
            GITHUB_SHA: git("rev-parse", "HEAD"),
            PLATFORM: "linux-1"
          })
        })
      const before = keys()
      write("src/new", "input")
      const changed = key(commit())
      expect(changed).not.toEqual(original)
      for (const [i, result] of keys().entries()) expect(result).not.toEqual(before[i])
      write(".gitignore", "src/a")
      const ignored = key(commit())
      expect(ignored).not.toEqual(changed)
      write("PACKAGE.ts", "// boundary")
      expect(key(commit())).not.toEqual(ignored)
      write("src/check.ts", "const key = \"GITHUB_\" + \"EVENT_PATH\"; process.env[key]")
      expect(key(commit())).toBeUndefined()
      write("src/check.ts", "export const value = 1")
      expect(key(commit())).toBeDefined()
      write("src/a", "process.env.GITHUB_EVENT_PATH")
      expect(key(commit())).toBeUndefined()
      write("src/a", "bad")
      expect(key(git("rev-parse", "HEAD"))).toBeUndefined()
      const decide = (hit: string, receipt = original!) =>
        run(choose.run, { CHECKS: choose.env.CHECKS, HIT0: hit, KEY0: receipt })
      expect(decide("true")).toContain("run=false")
      expect(decide("true", "")).toContain("run=true")
      expect(decide("false")).toContain("run=true")
      expect(decide("")).toContain("run=true")
      const remaining = run(choose.run, {
        CHECKS: Buffer.from(JSON.stringify([{ os: "linux", leg: "first" }, { os: "linux", leg: "second" }])).toString(
          "base64"
        ),
        KEY0: original!,
        HIT0: "true",
        KEY1: "second-key",
        HIT1: "false"
      })
      expect(remaining).toContain("matrix={\"include\":[{\"os\":\"linux\",\"leg\":\"second\"}]}")
      expect(remaining).toContain("receipts=[\"second-key\"]")
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})
