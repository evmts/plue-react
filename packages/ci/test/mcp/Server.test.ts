import { execFileSync, spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"
import { argumentsFor } from "../../src/mcp/Server.ts"

const entry = fileURLToPath(new URL("../../bin/smithers-ci.mjs", import.meta.url))
const cell = (id: number, code: string) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "smithers_ci", arguments: { code } }
  })

it("runs isolated cells through stdio, denies actions by default, and recovers after invalid requests", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-mcp-"))
  try {
    execFileSync("git", ["init", "-q"], { cwd })
    const input = [
      "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\"}",
      "{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}",
      "{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}",
      cell(3, "globalThis.marker = 42; ctx.done(typeof process)"),
      cell(4, "ctx.done(typeof globalThis.marker)"),
      cell(5, "ctx.done(JSON.stringify(await ctx.call('worktrees',{})))"),
      cell(6, "ctx.done(JSON.stringify(await ctx.call('check',{})))"),
      cell(7, "while (true) {}"),
      cell(8, "ctx.done('x'.repeat(300000))"),
      "a".repeat(70000),
      "{\"jsonrpc\":\"2.0\",\"id\":9,\"method\":\"ping\"}",
      ""
    ].join("\n")
    const result = spawnSync(process.execPath, [entry, "mcp"], { cwd, input, encoding: "utf8", timeout: 60000 })
    expect(result.status, result.stderr.slice(-800)).toBe(0)
    const responses = result.stdout.trim().split("\n").map((line) => JSON.parse(line))
    expect(responses.map((row) => row.id)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, null, 9])
    expect(responses[0].result.capabilities.tools).toEqual({})
    expect(responses[1].result.tools[0].annotations.readOnlyHint).toBe(true)
    for (const item of responses.slice(2, 4)) expect(item.result.content[0].text).toBe("undefined")
    expect(JSON.parse(responses[4].result.content[0].text)).toEqual({ ok: true, exitCode: 0, result: [] })
    for (const item of responses.slice(5, 8)) expect(item.result.isError).toBe(true)
    expect(responses[8].error.code).toBe(-32700)
    expect(responses[9].result).toEqual({})
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}, 65000)

it("admits only the exact command grammar at the host boundary", () => {
  const id = "a".repeat(32)
  expect(argumentsFor("report", { id: "list" }, false)).toEqual(["report", "list", "--json"])
  for (const name of ["status", "report", "resume", "stop"]) {
    expect(argumentsFor(name, { id }, true)).toEqual([name, id, "--json"])
    if (name === "resume" || name === "stop") expect(argumentsFor(name, { id }, false)).toBeUndefined()
  }
  expect(argumentsFor("bench", { background: true }, true)).toEqual([
    "bench",
    "--json",
    "--commits",
    "3",
    "--background"
  ])
  expect(argumentsFor("bench", {}, false)).toBeUndefined()
  expect(argumentsFor("check", { fast: true, base: "origin/main", jobs: 4 }, true)).toEqual([
    "check",
    "--json",
    "--fast",
    "--jobs",
    "4",
    "--base",
    "origin/main"
  ])
  for (let n = -100; n <= 100; n++) {
    expect(!!argumentsFor("bench", { commits: n }, true)).toBe(n > 0 && n <= 20)
    expect(!!argumentsFor("check", { jobs: n }, true)).toBe(n > 0 && n <= 32)
  }
  for (let n = 0; n <= 255; n++) {
    const char = String.fromCharCode(n)
    expect(!!argumentsFor("check", { base: "x" + char }, true)).toBe(/^[a-zA-Z0-9_./-]$/.test(char))
    expect(argumentsFor("worktrees", { [char]: true }, false)).toBeUndefined()
    expect(argumentsFor("check" + char, {}, true)).toBeUndefined()
  }
  for (const bad of [null, 1.5, [], {}, "--force", "../a", "", "a\nb", "a..b", "x".repeat(122)]) {
    expect(argumentsFor("check", { base: bad }, true)).toBeUndefined()
    expect(argumentsFor("stop", { id: bad }, true)).toBeUndefined()
  }
})
