import { expect, it } from "vitest"
import { deferTypeScript, profileInvocation } from "../src/internal/Bootstrap.ts"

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
