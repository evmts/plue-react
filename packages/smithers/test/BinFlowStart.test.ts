/** Time the real CLI before the parallel process suites compete for CPU. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { executable, inEmptyDirectory, processBudget } from "./support/bin.ts"
import { spawnNodeSync } from "./support/node-child.ts"

describe("flow start outside a repository", processBudget, () => {
  it("names the empty directory instead of silently exiting 130", () =>
    inEmptyDirectory((cwd) => {
      const result = spawnNodeSync(["--no-warnings", executable, "flow", "start", "missing"], {
        cwd,
        encoding: "utf8",
        timeout: 10_000,
        env: { ...process.env, HOME: cwd, NODE_OPTIONS: "" }
      })
      expect(result.error).toBeUndefined()
      expect(result.status).not.toBe(0)
      expect(result.status).not.toBe(130)
      // The refusal is the CLI's ordinary error envelope, on stdout like every other one.
      expect(result.stdout).toContain("code: no_flows")
      expect(result.stdout).toContain(`No flows found in ${cwd}`)
      expect(result.stderr).toBe("")
    }))

  it("refuses a project whose only flows sit in the retired root flows/", () =>
    inEmptyDirectory((cwd) => {
      mkdirSync(join(cwd, "flows", "missing"), { recursive: true })
      writeFileSync(join(cwd, "flows", "missing", "flow.mdx"), "---\ndescription: Old.\n---\nOld.\n")
      const result = spawnNodeSync(["--no-warnings", executable, "flow", "start", "missing"], {
        cwd,
        encoding: "utf8",
        timeout: 10_000,
        env: { ...process.env, HOME: cwd, NODE_OPTIONS: "" }
      })
      expect(result.error).toBeUndefined()
      expect(result.signal).toBeNull()
      expect(result.status).not.toBe(0)
      expect(result.stdout).toContain("code: no_flows")
      expect(existsSync(join(cwd, ".flows"))).toBe(false)
    }))
})

it(
  "reports an empty local project without importing the build command registry",
  processBudget,
  () =>
    inEmptyDirectory((cwd) => {
      const preload = join(import.meta.dirname, "fixtures", "missing-startup-module.ts")
      const result = spawnNodeSync([
        "--no-warnings",
        "--import",
        preload,
        executable,
        "flow",
        "start",
        "example",
        "--json"
      ], {
        cwd,
        encoding: "utf8",
        timeout: 10_000,
        env: { PATH: process.env.PATH, HOME: cwd, XDG_CONFIG_HOME: cwd, NODE_OPTIONS: "" }
      })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(1)
      expect(result.stderr).toBe("")
      expect(JSON.parse(result.stdout)).toEqual({ code: "no_flows", message: `No flows found in ${cwd}` })
      expect(existsSync(join(cwd, ".flows"))).toBe(false)
    })
)
