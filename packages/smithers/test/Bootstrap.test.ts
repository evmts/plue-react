import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { deferTypeScript, profileInvocation, withRegistryProject } from "../src/internal/Bootstrap.ts"
import { earlyRefusal, missingProject } from "../src/internal/FlowProject.ts"

it.each(["add", "list", "view", "remove"])("uses native startup for environment %s", (verb) => {
  expect(deferTypeScript(["environment", verb, "--json"])).toBe(true)
})

it.each([
  [],
  ["environment"],
  ["environment", "exec"],
  ["environment", "shell"],
  ["environment", "forward"],
  ["--json", "environment", "list"],
  ["runs", "resume", "retained-run"],
  ["flow", "start", "hello"],
  ["ps"],
  ["environment", "list", "--mcp"],
  ["environment", "list", "--mcp=true"],
  ["environment", "list", "--http"],
  ["environment", "list", "--http=3000"]
])("retains the declaration compiler for durable or protocol entrypoints: %j", (...args) => {
  expect(deferTypeScript(args)).toBe(false)
})

it.each([
  ["add", "dev", "--local", "--directory", "/work", "--home=/home"],
  ["view", "dev", "--json"],
  ["remove", "dev", "--silent"],
  ["list", "--format=json", "--audience", "agent"]
])("mounts only saved environments for ordinary profile operations: %j", (...args) => {
  expect(profileInvocation(["environment", ...args])).toBe(true)
})

it.each([
  ["list", "--help"],
  ["list", "--schema"],
  ["view", "dev", "--llms"],
  ["list", "--http=3000"],
  ["list", "--mcp"],
  ["list", "--unknown"],
  ["add", "dev", "--directory", "--mcp"],
  ["exec", "dev", "--", "list"],
  ["shell", "dev"],
  ["forward", "dev"]
])("keeps the complete registry for discovery, protocols and execution: %j", (...args) => {
  expect(profileInvocation(["environment", ...args])).toBe(false)
})

const launcher = fileURLToPath(new URL("../bin/smithers.mjs", import.meta.url))
const project = fileURLToPath(new URL("../tsconfig.json", import.meta.url))

it("scopes cold compilation to checkout registry imports and restores discovery even after failure", async () => {
  const env: NodeJS.ProcessEnv = {}
  const read = async () => env["VIBELANG_PROJECT"]
  expect(await withRegistryProject(read, env, launcher)).toBe(project)
  expect(env).toEqual({})
  expect(await withRegistryProject(read, env, fileURLToPath(new URL("../src/bin.ts", import.meta.url)))).toBe(project)
  expect(env).toEqual({})
  const failure = new Error("registry import failed")
  const fail = async () => {
    expect(await read()).toBe(project)
    throw failure
  }
  await expect(withRegistryProject(fail, env, launcher)).rejects.toBe(failure)
  expect(env).toEqual({})
})

it("preserves caller projects and leaves embedded hosts and installed entrypoints alone", async () => {
  const env: NodeJS.ProcessEnv = {}
  const read = async () => env["VIBELANG_PROJECT"]
  expect(await withRegistryProject(read, env, "embedded")).toBeUndefined()
  expect(await withRegistryProject(read, env, launcher, "file:///dist/esm/internal/Bootstrap.js")).toBeUndefined()
  for (const value of ["", "my-project.json"]) {
    env["VIBELANG_PROJECT"] = value
    expect(await withRegistryProject(read, env, launcher)).toBe(value)
    expect(env["VIBELANG_PROJECT"]).toBe(value)
  }
})

it("leaves execution, discovery and configured connections to the full flow command", () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-bootstrap-"))
  try {
    const env = { HOME: root, XDG_CONFIG_HOME: root }
    const argv = ["flow", "start", "example"]
    mkdirSync(join(root, ".git"))
    expect(earlyRefusal(argv, env, root)).toBeDefined()
    expect(earlyRefusal([...argv, "--json"], env, root)).toBeDefined()
    for (
      const flags of [
        ["flow", "show", "example"],
        ["flow", "start"],
        ["flow", "start", "--help"],
        ["flow", "start", ""],
        [...argv, "--mcp"],
        [...argv, "--http"],
        [...argv, "--root", root],
        [...argv, "--json", "--cloud"],
        [...argv, "--wait", "--detached"]
      ]
    ) expect(earlyRefusal(flags, env, root)).toBeUndefined()
    for (const key of ["SMITHERS_REMOTE", "SMITHERS_MCP_CONFIG", "SMITHERS_API_ORIGIN", "SMITHERS_URL"]) {
      expect(earlyRefusal(argv, { ...env, [key]: "https://example.invalid" }, root)).toBeUndefined()
    }
    const project = join(root, "project")
    const child = join(project, "nested")
    mkdirSync(child, { recursive: true })
    mkdirSync(join(project, ".flows"))
    expect(earlyRefusal(argv, env, child)).toBeUndefined()
    expect(missingProject(project, root)).toBeUndefined()
    mkdirSync(join(root, ".smithers", "flows"), { recursive: true })
    expect(earlyRefusal(argv, env, root)).toBeUndefined()

    const isolated = join(child, "empty")
    mkdirSync(join(isolated, ".git"), { recursive: true })
    mkdirSync(join(root, "smithers"))
    const config = join(root, "smithers", "config.toon")
    writeFileSync(config, "api_origin: https://example.invalid\n")
    expect(earlyRefusal(argv, env, isolated)).toBeUndefined()
    writeFileSync(config, "[")
    expect(earlyRefusal(argv, env, isolated)).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
