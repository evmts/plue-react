import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { deferTypeScript, profileInvocation, withRegistryProject } from "../src/internal/Bootstrap.ts"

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
