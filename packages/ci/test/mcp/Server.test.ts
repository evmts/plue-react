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
  expect(argumentsFor("bench", {}, true)).toEqual(["bench", "--json", "--commits", "3", "--background"])
  expect(argumentsFor("bench", { commits: 4, background: false }, true)).toEqual(["bench", "--json", "--commits", "4"])
  expect(argumentsFor("bench", { background: 1 }, true)).toBeUndefined()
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

it.each([false, true])("advertises only currently usable operations, allowRun=%s", (run) => {
  const input = [
    cell(1, "ctx.done(JSON.stringify(await ctx.call('capabilities',{})))"),
    cell(2, "ctx.done(JSON.stringify(await ctx.call('capabilities',{extra:true})))"),
    ""
  ].join("\n")
  const result = spawnSync(process.execPath, [entry, "mcp", ...(run ? ["--allow-run"] : [])], {
    cwd: tmpdir(),
    input,
    encoding: "utf8",
    timeout: 60000
  })
  expect(result.status, result.stderr.slice(-800)).toBe(0)
  const [discovery, refused] = result.stdout.trim().split("\n").map((line) => JSON.parse(line))
  const { ok, result: catalog } = JSON.parse(discovery.result.content[0].text)
  expect(ok).toBe(true)
  expect(catalog.mode).toBe(run ? "allow-run" : "read-only")
  expect(catalog.operations).toEqual([
    "capabilities",
    "worktrees",
    "status",
    "report",
    ...(run ? ["check", "bench", "stop", "resume"] : [])
  ])
  expect(catalog.benchmark?.background).toBe(run ? true : undefined)
  expect(refused.result.isError).toBe(true)
}, 65000)

it("hands off the default benchmark and can inspect and stop it by saved ID over stdio", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-mcp-bench-"))
  const home = mkdtempSync(join(tmpdir(), "ci-mcp-home-"))
  try {
    execFileSync("git", ["init", "-q"], { cwd })
    execFileSync("git", [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "--allow-empty",
      "-qm",
      "fixture"
    ], { cwd })
    const input = cell(
      1,
      `
      const started = await ctx.call("bench", {})
      if (!started.ok) ctx.done(JSON.stringify(started))
      const {id} = started.result
      const status = await ctx.call("status", {id})
      const stopped = await ctx.call("stop", {id})
      ctx.done(JSON.stringify({started, status, stopped}))
    `
    ) + "\n"
    const child = spawnSync(process.execPath, [entry, "mcp", "--allow-run"], {
      cwd,
      env: { PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: join(home, "state"), TMPDIR: process.env.TMPDIR },
      input,
      encoding: "utf8",
      timeout: 90000
    })
    expect(child.status, child.stderr.slice(-800)).toBe(0)
    const frame = JSON.parse(child.stdout)
    expect(frame.result.isError, frame.result.content[0].text).toBe(false)
    const { started, status, stopped } = JSON.parse(frame.result.content[0].text)
    expect(started.result.id).toMatch(/^[a-f0-9]{32}$/)
    for (const step of [started, status, stopped]) {
      expect(step).toMatchObject({ ok: true, result: { id: started.result.id, commits: 3, attempt: 1 } })
    }
    expect(stopped.result.code).not.toBeNull()
  } finally {
    for (const path of [cwd, home]) rmSync(path, { recursive: true, force: true })
  }
}, 95000)
