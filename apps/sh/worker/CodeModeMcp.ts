import { ForbiddenError, HubTransportError } from "../src/protocol/Errors.ts"
import { Effect, Exit } from "effect"
import type {
  Changeset,
  Sandbox,
  SandboxExecResponse,
  User,
} from "../src/protocol/Schemas.ts"
import { paidBox } from "./cloud/Cloud.ts"
import type { HubCore } from "./HubCore.ts"
import { requireDriveSandbox, requireRunningSandbox } from "./Policy.ts"
import type { SandboxStopOutcome } from "./SandboxStop.ts"

export interface SandboxTerminalBridge {
  readonly stop?: (sandboxId: string, operationId: string) => Effect.Effect<SandboxStopOutcome, Error>
  readonly ci?: (sandboxId: string, requestId: string) => Effect.Effect<SandboxExecResponse, Error>
  readonly exec: (
    sandboxId: string,
    command: string,
    timeoutMs?: number,
  ) => Effect.Effect<SandboxExecResponse, Error>
  readonly screen: (sandboxId: string) => Effect.Effect<string, Error>
  readonly send: (sandboxId: string, data: string) => Effect.Effect<void, Error>
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DEFAULT_EXECUTE_TIMEOUT_MS = 15_000
const MIN_EXECUTE_TIMEOUT_MS = 100
const MAX_EXECUTE_TIMEOUT_MS = 60_000

export interface CitcMcpBridge {
  readonly request: (
    method: string,
    path: string,
    body?: string | Uint8Array,
    contentType?: string,
  ) => Effect.Effect<Response>
  readonly mintToken: (repos?: ReadonlyArray<string>) => {
    readonly token: string
    readonly actor: string
    readonly hubUrl: string
  }
}

interface SdkDocEntry {
  readonly name: string
  readonly category: "sandboxes" | "changesets" | "terminal" | "ci" | "hub" | "citc"
  readonly signature: string
  readonly description: string
}

export const CODE_MODE_SDK_CATALOG: ReadonlyArray<SdkDocEntry> = [
  {
    name: "smithers.hub.whoami",
    category: "hub",
    signature: "smithers.hub.whoami(): Promise<{ user: User; quota: QuotaUsage }>",
    description: "Return the authenticated GitHub user, role (maintainer | user), and current quota.",
  },
  {
    name: "smithers.sandboxes.list",
    category: "sandboxes",
    signature: "smithers.sandboxes.list(filter?: { org?: string; repo?: string; kind?: 'empty' | 'repo' }): Promise<Sandbox[]>",
    description: "List active sandboxes visible to the authenticated user.",
  },
  {
    name: "smithers.sandboxes.open",
    category: "sandboxes",
    signature: "smithers.sandboxes.open(req: { kind: 'empty' | 'repo'; org?: string; repo?: string; branch?: string }): Promise<Sandbox>",
    description: "Open or reuse an empty sandbox or a repository sandbox (e.g. org/repo on main or a branch).",
  },
  {
    name: "smithers.sandboxes.get",
    category: "sandboxes",
    signature: "smithers.sandboxes.get(sandboxId: string): Promise<Sandbox>",
    description: "Fetch metadata, commits, and current driver/viewer lease for a sandbox.",
  },
  {
    name: "smithers.sandboxes.fork",
    category: "sandboxes",
    signature: "smithers.sandboxes.fork(sourceSandboxId: string, branch?: string): Promise<Sandbox>",
    description: "Fork any sandbox into a new writable sandbox on a new branch.",
  },
  {
    name: "smithers.sandboxes.stop",
    category: "sandboxes",
    signature: "smithers.sandboxes.stop(sandboxId: string): Promise<Sandbox>",
    description: "Stop a non-main sandbox you own (frees active sandbox quota).",
  },
  {
    name: "smithers.sandboxes.commit",
    category: "sandboxes",
    signature: "smithers.sandboxes.commit(sandboxId: string, commit: { sha: string; message: string; branch?: string }): Promise<{ sandbox: Sandbox; commit: CommitInfo }>",
    description: "Record a commit in a sandbox directly onto the hub (maintainer-only on main).",
  },
  {
    name: "smithers.terminal.exec",
    category: "terminal",
    signature: "smithers.terminal.exec(sandboxId: string, command: string, timeoutMs?: number): Promise<{ exitCode: number; output: string; durationMs: number }>",
    description: "Run a command in a separate process and return exitCode + output (requires drive permission).",
  },
  {
    name: "smithers.terminal.send",
    category: "terminal",
    signature: "smithers.terminal.send(sandboxId: string, data: string): Promise<void>",
    description: "Send raw keystrokes/text to the sandbox terminal PTY (requires drive permission).",
  },
  {
    name: "smithers.terminal.screen",
    category: "terminal",
    signature: "smithers.terminal.screen(sandboxId: string): Promise<string>",
    description: "Capture the current plain-text terminal screen rendered by zmux.",
  },
  {
    name: "smithers.ci.check",
    category: "ci",
    signature:
      "smithers.ci.check(sandboxId: string, requestId: string): Promise<{ exitCode: number; output: string; durationMs: number }>",
    description:
      "Run full CI in your existing paid Cloud fork. This never starts a new machine. Use a unique lowercase UUID per edit. Repeat the same call to poll while exitCode === -1. Only exitCode === 0 is a pass. Team ranking changes order only. Takes no options.",
  },
  {
    name: "smithers.changesets.list",
    category: "changesets",
    signature: "smithers.changesets.list(org: string, repo: string): Promise<Changeset[]>",
    description: "List stacked changesets for a repository in stack order.",
  },
  {
    name: "smithers.changesets.create",
    category: "changesets",
    signature: "smithers.changesets.create(req: { sandboxId: string; title: string; requestId?: string; parentChangesetId?: string | null }): Promise<Changeset>",
    description: "Create a stacked changeset from a forked repo sandbox.",
  },
  {
    name: "smithers.citc.listRepos",
    category: "citc",
    signature: "smithers.citc.listRepos(): Promise<Array<{ id: string; org: string; name: string; defaultBranch: string; visibility: string }>>",
    description: "List virtual monorepo repositories in the Layer 1 CitC Hub (R2 + DO SQLite).",
  },
  {
    name: "smithers.citc.resolveRef",
    category: "citc",
    signature: "smithers.citc.resolveRef(org: string, repo: string, ref?: string): Promise<{ repoId: string; ref: string; commitId: string; role: string; writable: boolean }>",
    description: "Resolve a CitC branch/stack ref to its snapshot commitId and writability.",
  },
  {
    name: "smithers.citc.putBlob",
    category: "citc",
    signature: "smithers.citc.putBlob(content: string): Promise<{ sha256: string; size: number }>",
    description: "Store content-addressed UTF-8 text bytes into the CitC Hub object store (R2).",
  },
  {
    name: "smithers.citc.commit",
    category: "citc",
    signature: "smithers.citc.commit(org: string, repo: string, req: { targetRef: string; message: string; delta: Array<{ path: string; op: 'put' | 'mkdir' | 'symlink' | 'tombstone'; sha256?: string; mode?: number; target?: string }> }): Promise<Record<string, unknown>>",
    description: "Atomically publish a new CitC snapshot commit onto a branch or stack ref.",
  },
  {
    name: "smithers.citc.mintSfsToken",
    category: "citc",
    signature: "smithers.citc.mintSfsToken(repos?: string[]): Promise<{ token: string; actor: string; hubUrl: string }>",
    description: "Mint a signed sh1. bearer token for mounting `/s` via `sfsd`.",
  },
]

export const searchCatalog = (query?: string): ReadonlyArray<SdkDocEntry> => {
  const q = (query ?? "").trim().toLowerCase()
  if (!q) return CODE_MODE_SDK_CATALOG
  return CODE_MODE_SDK_CATALOG.filter(
    (entry) =>
      entry.name.toLowerCase().includes(q) ||
      entry.category.toLowerCase().includes(q) ||
      entry.description.toLowerCase().includes(q) ||
      entry.signature.toLowerCase().includes(q),
  )
}

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0"
  readonly id?: string | number | null
  readonly method: string
  readonly params?: Record<string, unknown>
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0"
  readonly id: string | number | null
  readonly result?: unknown
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
}

const AsyncFunction = Object.getPrototypeOf(async function () { }).constructor as new (
  ...args: Array<string>
) => (...values: Array<unknown>) => Promise<unknown>

/**
 * Smithers Code Mode MCP server:
 * Exposes search and execution, plus direct CI on a hosted bridge. Both in-sandbox agents
 * and external agents can open/fork sandboxes, drive terminals,
 * and manage stacked changesets with minimal context overhead.
 */
export const handleCodeModeMcp = (
  hub: HubCore,
  terminal: SandboxTerminalBridge,
  user: User,
  rpc: JsonRpcRequest,
  citc?: CitcMcpBridge,
): Effect.Effect<JsonRpcResponse> =>
  Effect.gen(function* () {
    const id = rpc.id ?? null

    if (rpc.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2025-03-26",
          serverInfo: { name: "smithers-code-mode", version: "0.1.0" },
          capabilities: { tools: {} },
        },
      }
    }

    if (rpc.method === "notifications/initialized" || rpc.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} }
    }

    if (rpc.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            {
              name: "smithers_search",
              description:
                "Search the typed Smithers Code Mode SDK (`sandboxes`, `changesets`, `terminal`, `ci`, `hub`, `citc`) to discover available methods before calling `smithers_execute`.",
              inputSchema: {
                type: "object",
                properties: {
                  query: {
                    type: "string",
                    description: "Optional keyword filter (e.g. 'ci', 'fork', 'changeset', 'terminal', 'merge').",
                  },
                },
              },
            },
            {
              name: "smithers_execute",
              description:
                "Execute an async JavaScript snippet against the authenticated `smithers` SDK (Code Mode). Return a JSON-serializable value. All permissions and quotas are enforced.",
              inputSchema: {
                type: "object",
                required: ["code"],
                properties: {
                  code: {
                    type: "string",
                    description:
                      "Async JS body with `smithers` and `console` in scope (e.g. `const sb = await smithers.sandboxes.open({ kind: 'empty' }); return sb;`).",
                  },
                  timeoutMs: {
                    type: "number",
                    description: "Optional timeout in milliseconds (default 15000, max 60000).",
                  },
                },
              },
            },
            ...(terminal.ci ? [{
              name: "smithers_ci",
              description: "Run all CI targets in your running prepaid Cloud fork. Use one fresh lowercase UUID per edit. Poll the same ID for exitCode -1. Only 0 passes. No new machine is purchased.",
              inputSchema: {
                type: "object", additionalProperties: false, required: ["sandboxId", "requestId"],
                properties: { sandboxId: { type: "string" }, requestId: { type: "string", format: "uuid" } },
              },
            }] : []),
          ],
        },
      }
    }

    if (rpc.method !== "tools/call") {
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${rpc.method}` },
      }
    }

    const params = rpc.params ?? {}
    const toolName = String(params["name"] ?? "")
    const args = (params["arguments"] ?? {}) as Record<string, unknown>

    const checkCi = (sandboxId: unknown, requestId: unknown, extra: ReadonlyArray<unknown>) => Effect.gen(function* () {
      if (extra.some((arg) => arg !== undefined)) {
        return yield* Effect.fail(new Error("smithers.ci.check accepts only (sandboxId, requestId) and exposes no options."))
      }
      if (typeof sandboxId !== "string" || !paidBox(sandboxId) || sandboxId.length <= "cloud-".length) {
        return yield* Effect.fail(new ForbiddenError({
          code: "cloud_sandbox_required",
          message: "Smithers Cloud CI requires an existing running prepaid cloud fork (sandboxId starting with 'cloud-').",
        }))
      }
      if (typeof requestId !== "string" || !CANONICAL_UUID.test(requestId)) {
        return yield* Effect.fail(new Error("requestId must be a canonical lowercase UUID (e.g. from crypto.randomUUID())."))
      }
      const sb = yield* hub.getSandboxForUser(user, sandboxId, false)
      yield* requireRunningSandbox(sb)
      yield* requireDriveSandbox(user, sb)
      if (sb.isMain || sb.ownerId !== user.id) {
        return yield* Effect.fail(new ForbiddenError({
          code: "cloud_owner_required",
          message: "Only the owner of a prepaid cloud fork can run Smithers Cloud CI on it.",
        }))
      }
      if (!terminal.ci) {
        return yield* Effect.fail(new HubTransportError({
          code: "ci_unavailable",
          status: 503,
          message: "Smithers Cloud CI is not available on this server.",
        }))
      }
      return yield* terminal.ci(sandboxId, requestId)
    })

    // Direct invocation works on hosts without dynamic JS evaluation.
    if (toolName === "smithers_ci" && terminal.ci) {
      const extra = Object.keys(args).filter(k => k !== "sandboxId" && k !== "requestId")
      const response = yield* Effect.result(checkCi(args["sandboxId"], args["requestId"], extra))
      const failed = response._tag === "Failure"
      const payload = failed ? { error: response.failure.message } : response.success
      return {
        jsonrpc: "2.0", id,
        result: { isError: failed, content: [{ type: "text", text: JSON.stringify(payload) }] },
      }
    }

    if (toolName === "smithers_search") {
      const entries = searchCatalog(typeof args["query"] === "string" ? args["query"] : undefined)
      const text = entries
        .map((e) => `// [${e.category}] ${e.description}\n${e.signature}`)
        .join("\n\n")
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: text || "No matching SDK methods." }],
        },
      }
    }

    if (toolName === "smithers_execute") {
      const code = typeof args["code"] === "string" ? args["code"] : ""
      if (!code.trim()) {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [{ type: "text", text: "Error: `code` must be a non-empty JavaScript string." }],
          },
        }
      }

      const rawTimeoutMs = args["timeoutMs"]
      const timeoutMs = Math.min(
        Math.max(
          typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) ? rawTimeoutMs : DEFAULT_EXECUTE_TIMEOUT_MS,
          MIN_EXECUTE_TIMEOUT_MS,
        ),
        MAX_EXECUTE_TIMEOUT_MS,
      )
      const logs: Array<string> = []
      let timedOut = false
      let activeCi: { readonly sandboxId: string; readonly requestId: string } | null = null
      let pendingCi: { readonly sandboxId: string; readonly requestId: string } | null = null
      const timeoutErrorMessage = (): string => {
        const target = activeCi ?? pendingCi
        return target
          ? `Code Mode execution timed out after ${timeoutMs}ms while smithers.ci.check(${JSON.stringify(target.sandboxId)}, ${JSON.stringify(target.requestId)}) was still pending (not a CI pass). Repeat smithers.ci.check with the same sandboxId and requestId (and a higher timeoutMs up to ${MAX_EXECUTE_TIMEOUT_MS}) until exitCode !== -1.`
          : `Code Mode execution timed out after ${timeoutMs}ms`
      }

      const runEff = <A, E>(eff: Effect.Effect<A, E>): Promise<A> =>
        timedOut ? Promise.reject(new Error(timeoutErrorMessage())) : Effect.runPromise(eff)

      const sdk = Object.freeze({
        hub: Object.freeze({
          whoami: () =>
            runEff(
              Effect.map(hub.quotaOf(user), (quota) => ({ user, quota })),
            ),
        }),
        sandboxes: Object.freeze({
          list: (filter?: { org?: string; repo?: string; kind?: "empty" | "repo" }): Promise<ReadonlyArray<Sandbox>> =>
            runEff(hub.listSandboxes(user, filter)),
          open: (req: { kind: "empty" | "repo"; org?: string; repo?: string; branch?: string }): Promise<Sandbox> =>
            runEff(hub.openSandbox(user, req)),
          get: (sandboxId: string): Promise<Sandbox> =>
            runEff(hub.getSandboxForUser(user, sandboxId)),
          fork: (sourceSandboxId: string, branch?: string): Promise<Sandbox> =>
            runEff(hub.forkSandbox(user, branch !== undefined ? { sourceSandboxId, branch } : { sourceSandboxId })),
          stop: (sandboxId: string): Promise<Sandbox> =>
            runEff(Effect.gen(function* () {
              const pending = yield* hub.requestStopSandbox(user, sandboxId)
              if (pending.status === "stopped" || pending.status === "recovery-required") return pending
              if (!terminal.stop) return yield* Effect.fail(new Error("Stop is not confirmed. Retry Stop."))
              const receipt = yield* terminal.stop(sandboxId, pending.stopOperationId!)
              return yield* hub.finalizeStopSandbox(user, sandboxId, receipt)
            })),
          commit: (
            sandboxId: string,
            commit: { sha: string; message: string; branch?: string },
          ) =>
            runEff(
              hub.recordCommit(user, sandboxId, {
                sha: commit.sha,
                message: commit.message,
                author: user.login,
                branch: commit.branch ?? "",
              }),
            ),
        }),
        terminal: Object.freeze({
          exec: (sandboxId: string, command: string, cmdTimeoutMs?: number) =>
            runEff(
              Effect.gen(function* () {
                const sb = yield* hub.getSandboxForUser(user, sandboxId, false)
                yield* requireRunningSandbox(sb)
                yield* requireDriveSandbox(user, sb)
                return yield* terminal.exec(sandboxId, command, cmdTimeoutMs)
              }),
            ),
          send: (sandboxId: string, data: string) =>
            runEff(
              Effect.gen(function* () {
                const sb = yield* hub.getSandboxForUser(user, sandboxId, false)
                yield* requireRunningSandbox(sb)
                yield* requireDriveSandbox(user, sb)
                return yield* terminal.send(sandboxId, data)
              }),
            ),
          screen: (sandboxId: string) =>
            runEff(
              Effect.gen(function* () {
                const sandbox = yield* hub.getSandboxForUser(user, sandboxId, false)
                yield* requireRunningSandbox(sandbox)
                return yield* terminal.screen(sandboxId)
              }),
            ),
        }),
        ci: Object.freeze({
          check: (sandboxId: string, requestId: string, ...extra: ReadonlyArray<unknown>): Promise<SandboxExecResponse> =>
            runEff(Effect.gen(function* () {
              const ref = { sandboxId, requestId }
              activeCi = ref
              pendingCi = ref
              const response = yield* checkCi(sandboxId, requestId, extra).pipe(
                Effect.onExit((exit) => Effect.sync(() => {
                  if (activeCi === ref) activeCi = null
                  if (Exit.isFailure(exit) && pendingCi === ref) pendingCi = null
                })),
              )
              if (response.exitCode !== -1 && pendingCi === ref) pendingCi = null
              return response
            })),
        }),
        changesets: Object.freeze({
          list: (org: string, repo: string): Promise<ReadonlyArray<Changeset>> =>
            runEff(hub.listChangesets(org, repo)),
          create: (req: { sandboxId: string; title: string; requestId?: string; parentChangesetId?: string | null }): Promise<Changeset> =>
            runEff(hub.createChangeset(user, req)),
          merge: (_changesetId: string) =>
            runEff(Effect.fail(new ForbiddenError({ code: "person_required", message: "A person must merge this changeset." }))),
        }),
        citc: Object.freeze({
          listRepos: async () => {
            if (!citc) throw new Error("CitC Hub is not enabled on this server")
            const res = await runEff(citc.request("GET", "/api/hub/v1/repos"))
            if (!res.ok) throw new Error(await res.text())
            const data = (await res.json()) as { repos: ReadonlyArray<Record<string, unknown>> }
            return data.repos
          },
          resolveRef: async (org: string, repo: string, ref = "main") => {
            if (!citc) throw new Error("CitC Hub is not enabled on this server")
            const res = await runEff(
              citc.request(
                "GET",
                `/api/hub/v1/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/refs/${ref}`,
              ),
            )
            if (!res.ok) throw new Error(await res.text())
            return (await res.json()) as Record<string, unknown>
          },
          putBlob: async (content: string) => {
            if (!citc) throw new Error("CitC Hub is not enabled on this server")
            const bytes = new TextEncoder().encode(content)
            const res = await runEff(
              citc.request("PUT", "/api/hub/v1/blobs/auto", bytes, "application/octet-stream"),
            )
            if (!res.ok) throw new Error(await res.text())
            return (await res.json()) as { sha256: string; size: number }
          },
          commit: async (
            org: string,
            repo: string,
            req: {
              readonly targetRef: string
              readonly message: string
              readonly baseCommitId?: string
              readonly expectedHeadCommitId?: string
              readonly delta: ReadonlyArray<Record<string, unknown>>
            },
          ) => {
            if (!citc) throw new Error("CitC Hub is not enabled on this server")
            const res = await runEff(
              citc.request(
                "POST",
                `/api/hub/v1/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/commits`,
                JSON.stringify(req),
                "application/json",
              ),
            )
            if (!res.ok) throw new Error(await res.text())
            return (await res.json()) as Record<string, unknown>
          },
          mintSfsToken: async (repos?: ReadonlyArray<string>) => {
            if (!citc) throw new Error("CitC Hub is not enabled on this server")
            return citc.mintToken(repos)
          },
        }),
      })

      const sandboxConsole = Object.freeze({
        log: (...parts: Array<unknown>) => {
          logs.push(parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" "))
        },
        warn: (...parts: Array<unknown>) => {
          logs.push("[warn] " + parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" "))
        },
        error: (...parts: Array<unknown>) => {
          logs.push("[error] " + parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" "))
        },
      })

      const execResult = yield* Effect.tryPromise({
        try: async () => {
          // Shadow host globals inside the Code Mode function body so snippets only touch `smithers`.
          const fn = new AsyncFunction(
            "smithers", "console", "fetch", "process", "globalThis", "window", "self", "Bun", "Deno", "require",
            `"use strict";\n${code}`,
          )
          let timer: ReturnType<typeof setTimeout> | undefined
          const execution = Promise.resolve().then(() =>
            fn(sdk, sandboxConsole, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined),
          )
          execution.catch(() => {})
          try {
            return await Promise.race([
              execution,
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                  timedOut = true
                  reject(new Error(timeoutErrorMessage()))
                }, timeoutMs)
              }),
            ])
          } finally {
            if (timer !== undefined) clearTimeout(timer)
          }
        },
        catch: (err) => (err instanceof Error && err.message ? err.message : String(err)),
      }).pipe(
        Effect.match({
          onFailure: (errorMessage) => ({
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: errorMessage, logs }, null, 2),
              },
            ],
          }),
          onSuccess: (value) => ({
            content: [
              {
                type: "text",
                text: JSON.stringify({ result: value ?? null, logs }, null, 2),
              },
            ],
          }),
        }),
      )

      return {
        jsonrpc: "2.0",
        id,
        result: execResult,
      }
    }

    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32602, message: `Unknown tool: ${toolName}` },
    }
  })
