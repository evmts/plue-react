/**
 * Local stdio code mode. No network listener, shell, arbitrary path argument
 * or inherited repository credentials are exposed to the cell.
 *
 * @since 1.0.0
 */

import type { Schema } from "effect"
import { execFile } from "node:child_process"
import { once } from "node:events"
import { evaluate } from "./Cell.vibe"

const record = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === "object" && !Array.isArray(x)

const inspection = ["capabilities", "worktrees", "status", "report"]
const actions = ["check", "bench", "stop", "resume"]
const operators = (allowRun: boolean) => allowRun ? [...inspection, ...actions] : inspection

/**
 * The only bridge from cell values to command-line arguments. No raw argv,
 * options, repository location or executable ever comes from code mode.
 *
 * @category validation
 * @since 1.0.0
 */
export const argumentsFor = (name: string, value: unknown, allowRun: boolean): Array<string> | undefined => {
  if (!record(value) || !operators(allowRun).includes(name)) return undefined
  const only = (...keys: Array<string>) => Object.keys(value).every((key) => keys.includes(key))
  const count = (n: unknown, max: number): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= max
  if (name === "worktrees") return only() ? ["worktree", "list"] : undefined
  if (name === "check") {
    if (!only("jobs", "fast", "base")) return undefined
    const { base, fast, jobs } = value
    if (
      base !== undefined && (typeof base !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,120}$/.test(base) ||
        base.includes(".."))
    ) return undefined
    if (jobs !== undefined && !count(jobs, 32)) return undefined
    if (fast !== undefined && typeof fast !== "boolean") return undefined
    return [
      "check",
      "--json",
      ...(fast ? ["--fast"] : []),
      ...(jobs ? ["--jobs", String(jobs)] : []),
      ...(base ? ["--base", base] : [])
    ]
  }
  if (name === "bench") {
    const { commits, background } = value
    if (
      !only("commits", "background") || (commits !== undefined && !count(commits, 20)) ||
      (background !== undefined && typeof background !== "boolean")
    ) return undefined
    return ["bench", "--json", "--commits", String(commits ?? 3), ...(background === false ? [] : ["--background"])]
  }
  return only("id") && typeof value.id === "string" &&
      (/^[a-f0-9]{32}$/.test(value.id) || (name === "report" && value.id === "list"))
    ? [name, value.id, "--json"]
    : undefined
}

type Host = Readonly<{ state: string | undefined; strict: boolean }>

const execute = (
  cwd: string,
  entry: string,
  argv: Array<string>,
  signal: AbortSignal,
  host: Host
): Promise<Schema.Json> =>
  new Promise((resolve) => {
    const child = execFile(process.execPath, [entry, ...argv], {
      cwd,
      signal,
      timeout: 300000,
      maxBuffer: 1024 * 1024,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
        XDG_STATE_HOME: host.state,
        XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
        ...(host.strict || process.platform !== "darwin" ? { SMITHERS_CI_REQUIRE_JAIL: "1" } : {})
      }
    }, (error, stdout) => {
      if (error && typeof error.code !== "number") {
        resolve({ ok: false, reason: "CI invocation unavailable, timed out or too large" })
        return
      }
      const exitCode = error?.code ?? 0
      const raw = stdout.trim()
      try {
        const result: Schema.Json = JSON.parse(raw)
        resolve({ ok: !error, exitCode, result })
      } catch {
        resolve({ ok: !error, exitCode, result: raw || null })
      }
    })
    child.stdin?.end()
  })

// The catalog and advertised examples use the same operation names as the
// cell. Discovery requires no repository access or child process.
const catalog = (run: boolean) => ({
  mode: run ? "allow-run" : "read-only",
  operations: operators(run),
  limits: { calls: 8, codeCharacters: 16384, resultCharacters: 262144 },
  savedRuns: {
    list: { operation: "report", input: { id: "list" } },
    poll: "Call status({id}) in a later cell. Read completedPairs, commits, elapsedMs and reason.",
    report: "Call report({id}) for complete or mismatch. A mismatch is a failed comparison."
  },
  ...(run ?
    {
      benchmark: { commits: { min: 1, max: 20, default: 3 }, background: true },
      check: { jobs: { min: 1, max: 32 }, fast: "Order checks by risk. Verify all required results." }
    } :
    {})
})

const tool = (run: boolean) => ({
  name: "smithers_ci",
  description: "Execute a bounded JavaScript cell in a fresh Smithers QuickJS realm. " +
    "Discover operations with ctx.done(JSON.stringify(await ctx.call('capabilities', {}))). " +
    "Use await ctx.call(name, input) to get {ok,exitCode,result}, then ctx.done(JSON.stringify(result)). " +
    "Available: worktrees({}), status({id}), report({id}) or report({id:'list'})." +
    (run ?
      " Also check({fast?,base?,jobs?}), bench({commits?,background?}), stop({id}), resume({id}). " +
      "Bench returns a saved run by default. Poll status({id: run.result.id}) in a later cell." :
      " Running repository scripts requires starting this server with --allow-run.") +
    " No filesystem or host process access. At most eight calls.",
  inputSchema: {
    type: "object",
    properties: { code: { type: "string", minLength: 1, maxLength: 16384 } },
    required: ["code"],
    additionalProperties: false
  },
  annotations: { readOnlyHint: !run, destructiveHint: run }
})

const answer = (text: string, isError: boolean) => ({ content: [{ type: "text", text }], isError })

/**
 * Handle one MCP request using the fixed, local CLI installation.
 *
 * @category transport
 * @since 1.0.0
 */
export const handle = async (frame: string, cwd: string, entry: string, allowRun: boolean, host: Host) => {
  let message: unknown
  let id: number | string | null = null
  const fail = (code: number, text: string) => ({ jsonrpc: "2.0", id, error: { code, message: text } })
  const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result })
  try {
    message = JSON.parse(frame)
  } catch {
    return fail(-32700, "Parse error")
  }
  if (!record(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return fail(-32600, "Invalid Request")
  }
  if (!Object.hasOwn(message, "id")) return undefined
  if (typeof message.id !== "string" && typeof message.id !== "number") return fail(-32600, "Invalid Request")
  id = message.id
  switch (message.method) {
    case "initialize":
      return ok({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "smithers-ci", version: "1" }
      })
    case "ping":
      return ok({})
    case "tools/list":
      return ok({ tools: [tool(allowRun)] })
    case "tools/call": {
      const params = message.params
      if (!record(params) || params.name !== "smithers_ci" || !record(params.arguments)) {
        return fail(-32602, "Invalid tool call")
      }
      const { code } = params.arguments
      if (
        Object.keys(params.arguments).length !== 1 || typeof code !== "string" || code.length > 16384 || !code.trim()
      ) {
        return fail(-32602, "Expected one JavaScript cell")
      }
      let refused = false
      try {
        const result = await evaluate(code, operators(allowRun), async (name, input, signal) => {
          if (name === "capabilities" && record(input) && Object.keys(input).length === 0) {
            return { ok: true, exitCode: 0, result: catalog(allowRun) }
          }
          const argv = argumentsFor(name, input, allowRun)
          if (!argv) {
            refused = true
            return { ok: false, reason: "Unsupported operation or arguments" }
          }
          return await execute(cwd, entry, argv, signal, host)
        })
        if (refused) return ok(answer("Unsupported operation or arguments", true))
        return ok(
          result.length > 262144
            ? answer("Result too large. Return a smaller projection.", true)
            : answer(result, false)
        )
      } catch {
        return ok(answer("Cell failed or reached a limit. Finish with ctx.done(text).", true))
      }
    }
    default:
      return fail(-32601, "Method not found")
  }
}

/**
 * Serve newline-delimited JSON-RPC with a bounded frame. Reject oversized
 * frames before parsing and recover at the next newline.
 *
 * @category running
 * @since 1.0.0
 */
export const serve = async (args: ReadonlyArray<string>, cwd: string, entry: string, host: Host): Promise<number> => {
  const allowRun = args.length === 1 && args[0] === "--allow-run"
  if (args.length && !allowRun) {
    process.stderr.write("Usage: smithers-ci mcp [--allow-run]\n")
    return args[0] === "--help" ? 0 : 2
  }
  let pending = ""
  let overflow = false
  process.stdin.setEncoding("utf8")
  for await (const chunk of process.stdin) {
    const parts = String(chunk).split("\n")
    for (const [index, part] of parts.entries()) {
      overflow ||= pending.length + part.length > 65536
      if (!overflow) pending += part
      if (index === parts.length - 1) break
      const result = await handle(overflow ? "" : pending, cwd, entry, allowRun, host)
      if (result && !process.stdout.write(JSON.stringify(result) + "\n")) await once(process.stdout, "drain")
      pending = ""
      overflow = false
    }
  }
  return 0
}
