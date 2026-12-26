/**
 * Execution verbs take several target patterns and run their union once.
 *
 * @since 0.1.0
 */
import * as NodeChildProcess from "node:child_process"
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { openPackageIndex } from "../src/Cli.ts"
import { serve } from "./helpers/ServeCli.ts"
import { write } from "./helpers/WriteFile.ts"

let root: string

beforeAll(async () => {
  root = await Fs.realpath(await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smthrs-multi-pattern-")))
  await write(
    root,
    "WORKSPACE.ts",
    `import { Smithers as S } from "@smthrs/targets"
const packageJson = S.file("//package.json")
export const Workspace = S.Workspace("fixture", {
  repository: "git+https://example.invalid/fixture.git",
  cache: S.Cache({ directory: ".flows" }),
  runtime: S.Runtime.Node({ version: ">=26.4.0" }),
  packageManager: S.PackageManager.Yarn({ manifest: packageJson, lockfile: S.file("//yarn.lock") }),
  nodeModules: S.Npm.NodeModules({ packageJson }),
})
`
  )
  for (const name of ["a", "b", "c"]) {
    await write(
      root,
      `packages/${name}/PACKAGE.ts`,
      `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: {
  unit: S.Shell.Test({ shell: "true" }),
  fmt: S.Shell.Diff({ shell: "true", changes: ["out.txt"] })
} })
`
    )
    await write(root, `packages/${name}/out.txt`, "a")
  }
  await write(
    root,
    "packages/x/PACKAGE.ts",
    `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: {
  onlyRun: S.Shell.Run({ shell: "true" }),
  named: S.Suite({ tests: [S.FaultSuite({ cwd: "packages/x", config: null })] })
} })
`
  )
  await write(root, "inputs/yarn.lock", "lock")
  await write(root, "inputs/examples/yarn.lock", "fixture")
  await write(
    root,
    "inputs/PACKAGE.ts",
    `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: {
  locks: S.Shell.Test({ shell: "true", data: [S.file("yarn.lock"), S.glob("examples/*")] })
} })
`
  )
  const git = (...args: ReadonlyArray<string>) => NodeChildProcess.execFileSync("git", ["-C", root, ...args])
  git("init", "-q")
  git("add", "-A")
  git("-c", "user.email=t@t.t", "-c", "user.name=t", "commit", "-qm", "init")
})

afterAll(async () => {
  if (root !== undefined) await Fs.rm(root, { recursive: true, force: true })
})

interface Summary {
  readonly ok: boolean
  readonly pattern: string
  readonly results: ReadonlyArray<{ readonly label: string; readonly status: string }>
}

const execute = async (args: ReadonlyArray<string>): Promise<Summary> => {
  const { exitCode, output, logs } = await serve(root, [...args, "--format", "json"])
  expect(exitCode, `${output}\n${logs}`).toBe(0)
  return JSON.parse(output) as Summary
}

describe("multiple patterns", () => {
  it.each([
    ["lint", "fmt"],
    ["test", "unit"]
  ])("%s runs the union of every pattern", async (verb, target) => {
    const summary = await execute([verb, "//packages/a/...", "//packages/b/..."])
    expect(summary.ok).toBe(true)
    expect(summary.pattern).toBe("//packages/a/... //packages/b/...")
    expect(summary.results.map((result) => result.label).sort()).toEqual([
      `//packages/a:${target}`,
      `//packages/b:${target}`
    ])
  })

  it("keeps the apply check quiet only after ci planned every pattern", async () => {
    const options = { environment: { ...process.env, SMITHERS_CI_PLAN_CHECK: "1" } }
    const args = ["ci", "//packages/a:unit", "//packages/c:fmt", "--plan", "--format", "json"]
    const checked = await serve(root, args, options)
    expect(checked.exitCode, checked.logs).toBe(0)
    expect(checked.output.trim()).toBe("")

    const invalid = [...args, "//packages/b:missing"]
    const refused = await serve(root, invalid, options)
    expect(refused.exitCode).toBe(1)
    expect(refused).toEqual(await serve(root, invalid))
    expect(refused.output + refused.logs).toContain("missing")

    const testPlan = await serve(root, ["test", "//packages/a:unit", "--plan", "--json"], options)
    expect(testPlan.exitCode, testPlan.logs).toBe(0)
    expect(JSON.parse(testPlan.output).roots).toEqual(["//packages/a:unit"])
    const executed = await serve(root, ["ci", "//packages/a:unit", "--json"], options)
    expect(executed.exitCode, executed.logs).toBe(0)
    expect(JSON.parse(executed.output).ok).toBe(true)
  })

  it("keeps explicit lockfiles distinct from fixture glob matches for native installs", async () => {
    const options = { environment: { ...process.env, SMITHERS_CI_RECEIPT: "replay-inputs" } }
    const args = ["ci", "//inputs:locks", "--plan", "--json"]
    const compact = await serve(root, args, options)
    expect(compact.exitCode, compact.logs).toBe(0)
    const plan = JSON.parse(compact.output)
    expect(plan.targets).toHaveLength(1)
    expect(Object.keys(plan.targets[0])).toEqual(["declaredInputs"])
    expect(plan.targets[0].declaredInputs).toEqual(expect.arrayContaining([
      { declaration: { _tag: "File" }, files: [{ path: "inputs/yarn.lock" }] },
      { declaration: { _tag: "Glob" }, files: [{ path: "inputs/examples/yarn.lock" }] }
    ]))
    const test = ["test", ...args.slice(1)]
    expect(await serve(root, test, options)).toEqual(await serve(root, test))
  })

  it.each(["ci", "test", "lint"])("preserves the roots and action keys of %s for native selection", async (verb) => {
    const options = { environment: { ...process.env, SMITHERS_CI_RECEIPT: "replay-actions" } }
    const args = [verb, "//packages/a/...", "//packages/c/...", "--plan", "--json"]
    const ordinary = await serve(root, args)
    const compact = await serve(root, args, options)
    expect(ordinary.exitCode, ordinary.logs).toBe(0)
    expect(compact.exitCode, compact.logs).toBe(0)
    const full = JSON.parse(ordinary.output)
    expect(full.targets.length).toBeGreaterThan(0)
    expect(JSON.parse(compact.output)).toEqual({
      roots: full.roots,
      targets: full.targets.map((item: Record<string, unknown>) =>
        "key" in item ? { label: item.label, key: item.key } : { label: item.label, keyPreview: item.keyPreview }
      )
    })
    const invalid = [...args, "//packages/b:missing"]
    const refused = await serve(root, invalid, options)
    expect(refused.exitCode).toBe(1)
    expect(refused).toEqual(await serve(root, invalid))
  })

  it("returns only the score inputs for an explicit replay plan, preserving keys, order and errors", async () => {
    const options = { environment: { ...process.env, SMITHERS_CI_RECEIPT: "replay-plan" } }
    const args = ["ci", "//packages/a/...", "//packages/c/...", "--plan", "--json"]
    const ordinary = await serve(root, args)
    const compact = await serve(root, args, options)
    expect(ordinary.exitCode, ordinary.logs).toBe(0)
    expect(compact.exitCode, compact.logs).toBe(0)
    const full = JSON.parse(ordinary.output)
    expect(full.targets).toHaveLength(4)
    expect(full.targets[0].keyMaterial).toBeDefined()
    expect(JSON.parse(compact.output)).toEqual({
      verb: full.verb,
      pattern: full.pattern,
      roots: full.roots,
      targets: full.targets.map((target: Record<string, unknown>) => ({
        label: target.label,
        target: target.target,
        keyPreview: target.keyPreview,
        cacheable: target.cacheable,
        dependencies: target.dependencies
      }))
    })
    const invalid = [...args, "//packages/b:missing"]
    const refused = await serve(root, invalid, options)
    expect(refused.exitCode).toBe(1)
    expect(refused).toEqual(await serve(root, invalid))
  })

  it("plans ci over the union of every pattern", async () => {
    const { exitCode, output } = await serve(root, [
      "ci",
      "//packages/a/...",
      "//packages/c/...",
      "--plan",
      "--format",
      "json"
    ])
    expect(exitCode, output).toBe(0)
    expect([...(JSON.parse(output) as { readonly roots: ReadonlyArray<string> }).roots].sort()).toEqual([
      "//packages/a:fmt",
      "//packages/a:unit",
      "//packages/c:fmt",
      "//packages/c:unit"
    ])
  })

  it("selects mixed CI roots once per verb even when later names do not support it", async () => {
    const planIndex = await openPackageIndex({ workspace: root })
    const resolve = planIndex.resolve.bind(planIndex)
    const patterns = ["//packages/a:fmt", "//packages/b:unit", "//packages/c:unit"]
    let selections = 0
    planIndex.resolve = (pattern) => {
      if (pattern === patterns[0]) selections++
      return resolve(pattern)
    }
    const args = ["ci", ...patterns, "//packages/a:fmt", "--plan", "--json"]
    const { exitCode, output, logs } = await serve(root, args, { planIndex })
    expect(exitCode, output + logs).toBe(0)
    const plan = JSON.parse(output) as { readonly roots: ReadonlyArray<string> }
    expect(plan.roots).toEqual(patterns)
    expect(selections).toBe(4)
  })

  it("keeps the first refusal for a selector that no CI verb supports", async () => {
    const args = ["ci", "//packages/b:unit", "//packages/x:onlyRun", "//packages/c:fmt", "--plan"]
    const { exitCode, output, logs } = await serve(root, args)
    expect(exitCode).toBe(1)
    expect(output + logs).toContain("target selected by //packages/x:onlyRun does not support the lint verb")
  })

  it("does not hide an unknown target after an incompatible selector", async () => {
    const { exitCode, output, logs } = await serve(root, ["ci", "//packages/a:unit", "//packages/b:missing", "--plan"])
    expect(exitCode).toBe(1)
    expect(output + logs).toContain("//packages/b:missing")
  })

  it("runs a target two patterns select once", async () => {
    const summary = await execute(["test", "//packages/a/...", "//packages/a:unit", "//packages/c:unit"])
    expect(summary.results.map((result) => result.label).sort()).toEqual([
      "//packages/a:unit",
      "//packages/c:unit"
    ])
  })

  it("keeps a named root's exclusive dependency beside an unrelated wildcard", async () => {
    const plan = await serve(root, ["test", "//packages/x:named", "//packages/a/...", "--plan", "--format", "json"])
    expect(plan.exitCode, `${plan.output}\n${plan.logs}`).toBe(0)
    expect([...(JSON.parse(plan.output) as { readonly roots: ReadonlyArray<string> }).roots].sort()).toEqual([
      "//packages/a:unit",
      "//packages/x:named"
    ])
  })

  it("refuses a wildcard that reaches an exclusive dependency", async () => {
    const { exitCode, output, logs } = await serve(root, ["test", "//packages/x/...", "//packages/a/...", "--plan"])
    expect(exitCode).toBe(1)
    expect(`${output}${logs}`).toContain("wildcard selection reaches exclusive dependency")
  })

  it("refuses the whole invocation when any named pattern does not take the verb", async () => {
    const { exitCode, output, logs } = await serve(root, ["lint", "//packages/a/...", "//packages/b:unit"])
    expect(exitCode).toBe(1)
    expect(`${output}${logs}`).toContain("//packages/b:unit")
  })
})
