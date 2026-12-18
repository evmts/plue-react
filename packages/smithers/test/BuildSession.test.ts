import { expect, it } from "vitest"
import * as BuildSession from "../src/BuildSession.ts"
import { refusal } from "../src/internal/NodeVersion.ts"

it("isolates cancelled and subsequent worker dispatches", async () => {
  const output: Array<string> = []
  const terminal = { write: (text: string) => output.push(text), isTTY: false, columns: undefined }
  const environment = { PATH: "." }
  let calls = 0
  const request = {
    args: ["ci", "--help"],
    environment,
    stdout: terminal,
    stderr: terminal,
    onDispatch: () => {
      calls++
    }
  }
  expect(await BuildSession.execute({ ...request, signal: AbortSignal.abort() })).toBe(143)
  expect(calls).toBe(0)
  expect(output).toEqual([])
  expect(await BuildSession.execute({ ...request, signal: new AbortController().signal })).toBe(0)
  expect(calls).toBe(1)
  expect(output.join("")).toContain("ci")
  expect(environment.PATH).toBe(".")
})

it("checks the worker runtime and reports invalid commands through the requested terminal", async () => {
  expect(() => BuildSession.prepare({ execPath: "node", versions: { ...process.versions, node: "18.0.0" } }))
    .toThrow(expect.objectContaining({
      _tag: "/cli/Refused",
      fault: "dependency",
      code: "unsupported_node_version",
      message: refusal("18.0.0", "node")
    }))
  BuildSession.prepare()
  const output: Array<string> = []
  const terminal = { write: (text: string) => output.push(text), isTTY: false, columns: undefined }
  const request = { environment: {}, stdout: terminal, stderr: terminal, signal: new AbortController().signal }
  const status = await BuildSession.execute({
    ...request,
    args: ["ci", "//:bad", "--shard", "0/0", "--format", "json"]
  })
  expect(status).not.toBe(0)
  expect(output.join("")).toMatch(/shard/i)
  expect(
    await BuildSession.execute({
      ...request,
      args: ["ci", "--help"],
      onDispatch() {
        throw new Error("dispatch failed")
      }
    })
  ).toBe(1)
  expect(output.join("")).toContain("dispatch failed")
})
