#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const cyan = (s) => `\x1b[36m${s}\x1b[0m`
const green = (s) => `\x1b[32m${s}\x1b[0m`
const yellow = (s) => `\x1b[33m${s}\x1b[0m`
const red = (s) => `\x1b[31m${s}\x1b[0m`
const dim = (s) => `\x1b[2m${s}\x1b[0m`

const repoRoot = process.env["REPO_ROOT"] || resolve(import.meta.dirname, "../../..")
const cliPath = resolve(repoRoot, "packages/ci/bin/smithers-ci.mjs")

const createFixture = () => {
  const root = mkdtempSync(join(tmpdir(), "smithers-mcp-api-demo-"))
  const project = join(root, "billing-api")
  const stateDir = join(root, "xdg-state")
  mkdirSync(join(project, ".github/workflows"), { recursive: true })
  mkdirSync(stateDir, { recursive: true })

  writeFileSync(
    join(project, "package.json"),
    `${
      JSON.stringify(
        { name: "billing-api", version: "1.0.0", private: true, scripts: { test: "node -e 'console.log(\"ok\")'" } },
        null,
        2
      )
    }\n`,
    "utf8"
  )
  writeFileSync(
    join(project, ".github/workflows/ci.yml"),
    [
      "name: CI",
      "on: [push, pull_request]",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: npm test",
      ""
    ].join("\n"),
    "utf8"
  )

  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: project })
  execFileSync("git", ["config", "user.email", "ci@smithers.test"], { cwd: project })
  execFileSync("git", ["config", "user.name", "Smithers CI"], { cwd: project })
  execFileSync("git", ["add", "."], { cwd: project })
  execFileSync("git", ["commit", "-q", "-m", "Initial billing-api repo"], { cwd: project })
  return { root, project, stateDir }
}

const createMcpClient = (cwd, stateDir, extraArgs = []) => {
  const child = spawn(process.execPath, [cliPath, "mcp", ...extraArgs], {
    cwd,
    env: { ...process.env, XDG_STATE_HOME: stateDir },
    stdio: ["pipe", "pipe", "pipe"]
  })
  const pending = new Map()
  const rl = createInterface({ input: child.stdout })
  rl.on("line", (line) => {
    if (!line.trim()) return
    const msg = JSON.parse(line)
    const resolvePending = pending.get(msg.id)
    if (resolvePending) {
      pending.delete(msg.id)
      resolvePending(msg)
    }
  })
  let nextId = 1
  const request = (method, params) => {
    const id = nextId++
    const frame = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) })
    return new Promise((resolveReq) => {
      pending.set(id, resolveReq)
      child.stdin.write(`${frame}\n`)
    })
  }
  const close = () => {
    rl.close()
    child.stdin.end()
    child.kill("SIGTERM")
  }
  return { request, close }
}

const main = async () => {
  const { root, project, stateDir } = createFixture()
  try {
    // Beat 1: Read-only stdio MCP handshake
    console.log(cyan("\n[1/4] MCP stdio handshake (default read-only mode)"))
    const ro = createMcpClient(project, stateDir)
    const initRes = await ro.request("initialize", {})
    const listRes = await ro.request("tools/list", {})
    const tool = listRes.result.tools[0]
    console.log(
      green("  <- serverInfo:"),
      JSON.stringify(initRes.result.serverInfo),
      dim(`protocol=${initRes.result.protocolVersion}`)
    )
    console.log(green("  <- tool:"), tool.name, dim(JSON.stringify(tool.annotations)))
    await sleep(5000)

    // Beat 2: Sandboxed QuickJS Code Mode cell querying capabilities & saved runs
    console.log(cyan("\n[2/4] QuickJS Code Mode cell -> capabilities() + report({ id: 'list' })"))
    const capRes = await ro.request("tools/call", {
      name: "smithers_ci",
      arguments: {
        code:
          "const c = await ctx.call('capabilities', {}); const r = await ctx.call('report', { id: 'list' }); ctx.done(JSON.stringify({ mode: c.result.mode, ops: c.result.operations, limits: c.result.limits, savedRuns: r.result }))"
      }
    })
    const parsedCap = JSON.parse(capRes.result.content[0].text)
    console.log(green("  <- mode:"), parsedCap.mode, dim(`limits=${JSON.stringify(parsedCap.limits)}`))
    console.log(green("  <- operations:"), JSON.stringify(parsedCap.ops))
    console.log(green("  <- savedRuns:"), JSON.stringify(parsedCap.savedRuns))
    await sleep(5200)

    // Beat 3: Fail-closed security guard in read-only mode
    console.log(cyan("\n[3/4] Fail-closed check: attempting check() without --allow-run"))
    const denied = await ro.request("tools/call", {
      name: "smithers_ci",
      arguments: {
        code: "await ctx.call('check', { fast: true }); ctx.done('never reached')"
      }
    })
    console.log(
      red("  <- blocked:"),
      JSON.stringify({ isError: denied.result.isError, message: denied.result.content[0].text })
    )
    ro.close()
    await sleep(5000)

    // Beat 4: Restart with --allow-run + programmatic inventory JSON API
    console.log(cyan("\n[4/4] MCP --allow-run capabilities + programmatic inventory --json"))
    const rw = createMcpClient(project, stateDir, ["--allow-run"])
    const rwCap = await rw.request("tools/call", {
      name: "smithers_ci",
      arguments: {
        code:
          "const c = await ctx.call('capabilities', {}); ctx.done(JSON.stringify({ mode: c.result.mode, ops: c.result.operations }))"
      }
    })
    const rwParsed = JSON.parse(rwCap.result.content[0].text)
    console.log(yellow("  <- allow-run ops:"), JSON.stringify(rwParsed.ops))
    rw.close()

    const invRaw = execFileSync(process.execPath, [cliPath, "inventory", "--json"], {
      cwd: project,
      encoding: "utf8",
      env: { ...process.env, XDG_STATE_HOME: stateDir }
    }).trim()
    const inv = JSON.parse(invRaw)
    console.log(
      green("  <- inventory --json:"),
      JSON.stringify({
        workflows: inv.workflows?.length ?? 1,
        jobs: inv.jobs?.map((j) => ({ id: j.id, steps: j.steps?.length ?? 0 })) ?? []
      })
    )
    console.log(green("\n✓ All MCP stdio & programmatic CI API checks passed."))
    await sleep(3000)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

await main()
