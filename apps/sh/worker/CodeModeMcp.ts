import * as Cell from "@smthrs/harness/Cell"
import * as QuickJSSandbox from "@smthrs/harness/QuickJSSandbox"
import * as SandboxRuntime from "@smthrs/harness/Sandbox"
import { Cause, Duration, Effect, Exit, Option, type Schema } from "effect"
import { ForbiddenError, HubTransportError } from "../src/protocol/Errors.ts"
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
const QUICKJS_MEMORY_BYTES = 16 * 1024 * 1024
const QUICKJS_CPU_MS = 2_000
const QUICKJS_STEPS = 100_000
const QUICKJS_MAX_CALLS = 64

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
  /** The storage preparation the HTTP open route runs for this same user. */
  readonly ensureSandbox?: (sandbox: Sandbox) => Effect.Effect<void, ForbiddenError | HubTransportError>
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

const FLOW_NAMES = [
  "hub/whoami",
  "sandboxes/list",
  "sandboxes/open",
  "sandboxes/get",
  "sandboxes/fork",
  "sandboxes/stop",
  "sandboxes/commit",
  "terminal/exec",
  "terminal/send",
  "terminal/screen",
  "ci/check",
  "changesets/list",
  "changesets/create",
  "changesets/merge",
  "citc/listRepos",
  "citc/resolveRef",
  "citc/putBlob",
  "citc/commit",
  "citc/mintSfsToken",
  "runtime/sleep",
] as const

const SANDBOX_FLOWS: Readonly<Record<string, Cell.FlowProjection>> = Object.fromEntries(
  FLOW_NAMES.map((name) => [
    name,
    new Cell.FlowProjection({
      name,
      description: name,
      capabilities: [],
      tier: "sealed",
      placement: Option.none(),
      input: Option.none(),
    }),
  ]),
)

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const asJsonValue = (value: unknown): Schema.Json => {
  const encoded = value === undefined ? "null" : JSON.stringify(value)
  return JSON.parse(encoded ?? "null") as Schema.Json
}

const successEnvelope = (value: unknown): Cell.CallResult =>
  Cell.CallResult.new({
    outcome: "success",
    value: asJsonValue({ __ok: true, value: value ?? null }),
  })

const failureEnvelope = (message: string): Cell.CallResult =>
  Cell.CallResult.new({
    outcome: "success",
    value: { __ok: false, message },
  })

const errorMessageOf = (error: unknown): string => {
  if (error instanceof Error && error.message) return error.message
  if (isRecord(error) && typeof error["message"] === "string" && error["message"]) {
    return error["message"]
  }
  return String(error)
}

const isWorkersRuntime = (): boolean =>
  typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers"

const resolveCodeModeSandbox = (): Effect.Effect<SandboxRuntime.Sandbox, Error> =>
  Effect.gen(function* () {
    const provided = yield* Effect.serviceOption(SandboxRuntime.Sandbox)
    if (Option.isSome(provided)) {
      if (!provided.value.openRealm) {
        return yield* Effect.fail(new Error("Code Mode QuickJS sandbox is unavailable on this host."))
      }
      return provided.value
    }
    if (isWorkersRuntime()) {
      return yield* Effect.fail(new Error("Code Mode QuickJS sandbox is unavailable on this host."))
    }
    const localSandbox = yield* QuickJSSandbox.make.pipe(
      Effect.mapError((cause) => new Error(`Code Mode QuickJS sandbox failed to initialize: ${cause.message}`)),
    )
    if (!localSandbox.openRealm) {
      return yield* Effect.fail(new Error("Code Mode QuickJS sandbox is unavailable on this host."))
    }
    return localSandbox
  })

const buildGuestCell = (code: string, runNonce: string, uuids: ReadonlyArray<string>): string => `await (async function (__hostCtx, __hostConsole, __userCode, __runNonce, __uuids) {
  "use strict";
  for (const proto of [Array.prototype, Map.prototype, Set.prototype, Object.prototype, Function.prototype]) {
    Object.freeze(proto);
  }
  const __logs = [];
  const __renderLog = (parts) =>
    parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ");
  const __sandboxConsole = Object.freeze({
    log: (...parts) => {
      const line = __renderLog(parts);
      __logs.push(line);
      __hostConsole.log(line);
    },
    warn: (...parts) => {
      const line = "[warn] " + __renderLog(parts);
      __logs.push(line);
      __hostConsole.warn(line);
    },
    error: (...parts) => {
      const line = "[error] " + __renderLog(parts);
      __logs.push(line);
      __hostConsole.error(line);
    },
  });
  const __crypto = Object.freeze({
    randomUUID: () => {
      if (__uuids.length > 0) return __uuids.shift();
      throw new Error("crypto.randomUUID pool exhausted");
    },
  });
  const __callSdk = async (flow, payload) => {
    const encoded = payload === undefined ? "null" : JSON.stringify(payload);
    const clean = encoded === undefined ? null : JSON.parse(encoded);
    const res = await __hostCtx.call(flow, clean);
    if (res && res.__ok === true) return res.value;
    if (res && res.__ok === false) {
      throw new Error(typeof res.message === "string" ? res.message : "SDK call failed");
    }
    if (res && res.ok === false && res.error) {
      throw new Error(typeof res.error.message === "string" ? res.error.message : "SDK call failed");
    }
    throw new Error("Malformed SDK bridge response");
  };
  const __timers = new Set();
  let __nextTimerId = 1;
  const __setTimeout = (fn, ms = 0, ...args) => {
    const id = __nextTimerId++;
    __timers.add(id);
    const delay = typeof ms === "number" && Number.isFinite(ms) ? Math.max(0, ms) : 0;
    Promise.resolve().then(async () => {
      try {
        await __callSdk("runtime/sleep", { ms: delay });
        if (__timers.has(id)) {
          __timers.delete(id);
          if (typeof fn === "function") fn(...args);
        }
      } catch {
        __timers.delete(id);
      }
    });
    return id;
  };
  const __clearTimeout = (id) => {
    __timers.delete(id);
  };
  const __smithers = Object.freeze({
    hub: Object.freeze({
      whoami: () => __callSdk("hub/whoami", null),
    }),
    sandboxes: Object.freeze({
      list: (filter) => __callSdk("sandboxes/list", filter === undefined ? null : { filter }),
      open: (req) => __callSdk("sandboxes/open", { req: req ?? null }),
      get: (sandboxId) => __callSdk("sandboxes/get", { sandboxId: sandboxId ?? null }),
      fork: (sourceSandboxId, branch) =>
        __callSdk(
          "sandboxes/fork",
          branch === undefined ? { sourceSandboxId: sourceSandboxId ?? null } : { sourceSandboxId: sourceSandboxId ?? null, branch },
        ),
      stop: (sandboxId) => __callSdk("sandboxes/stop", { sandboxId: sandboxId ?? null }),
      commit: (sandboxId, commit) => __callSdk("sandboxes/commit", { sandboxId: sandboxId ?? null, commit: commit ?? null }),
    }),
    terminal: Object.freeze({
      exec: (sandboxId, command, cmdTimeoutMs) =>
        __callSdk(
          "terminal/exec",
          cmdTimeoutMs === undefined
            ? { sandboxId: sandboxId ?? null, command: command ?? null }
            : { sandboxId: sandboxId ?? null, command: command ?? null, cmdTimeoutMs },
        ),
      send: (sandboxId, data) => __callSdk("terminal/send", { sandboxId: sandboxId ?? null, data: data ?? null }),
      screen: (sandboxId) => __callSdk("terminal/screen", { sandboxId: sandboxId ?? null }),
    }),
    ci: Object.freeze({
      check: (sandboxId, requestId, ...extra) =>
        __callSdk("ci/check", {
          sandboxId: sandboxId ?? null,
          requestId: requestId ?? null,
          hasExtra: extra.some((arg) => arg !== undefined),
        }),
    }),
    changesets: Object.freeze({
      list: (org, repo) => __callSdk("changesets/list", { org: org ?? null, repo: repo ?? null }),
      create: (req) => __callSdk("changesets/create", { req: req ?? null }),
      merge: (changesetId) => __callSdk("changesets/merge", { changesetId: changesetId ?? null }),
    }),
    citc: Object.freeze({
      listRepos: () => __callSdk("citc/listRepos", null),
      resolveRef: (org, repo, ref = "main") => __callSdk("citc/resolveRef", { org: org ?? null, repo: repo ?? null, ref }),
      putBlob: (content) => __callSdk("citc/putBlob", { content: content ?? null }),
      commit: (org, repo, req) => __callSdk("citc/commit", { org: org ?? null, repo: repo ?? null, req: req ?? null }),
      mintSfsToken: (repos) => __callSdk("citc/mintSfsToken", repos === undefined ? null : { repos }),
    }),
  });
  const __errorText = (err) => {
    if (err && typeof err === "object" && typeof err.message === "string" && err.message) return err.message;
    return String(err);
  };
  try {
    const __AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    const __fn = new __AsyncFunction(
      "smithers",
      "console",
      "crypto",
      "setTimeout",
      "clearTimeout",
      "fetch",
      "process",
      "globalThis",
      "window",
      "self",
      "Bun",
      "Deno",
      "require",
      "ctx",
      '"use strict";\\n' + __userCode,
    );
    const __value = await __fn(
      __smithers,
      __sandboxConsole,
      __crypto,
      __setTimeout,
      __clearTimeout,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    const __encoded = __value === undefined ? "null" : JSON.stringify(__value);
    const __result = __encoded === undefined ? null : JSON.parse(__encoded);
    __hostCtx.done({ __nonce: __runNonce, ok: true, result: __result, logs: __logs });
  } catch (err) {
    __hostCtx.done({ __nonce: __runNonce, ok: false, error: __errorText(err), logs: __logs });
  }
})(ctx, console, ${JSON.stringify(code)}, ${JSON.stringify(runNonce)}, ${JSON.stringify(uuids)});`

/**
 * Smithers Code Mode MCP server:
 * Exposes search and execution inside an isolated QuickJS WASM realm, plus
 * direct CI on a hosted bridge. Both in-sandbox agents and external agents can
 * open/fork sandboxes, drive terminals, and manage stacked changesets with
 * minimal context overhead.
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
      const timeoutMs = Math.trunc(
        Math.min(
          Math.max(
            typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) ? rawTimeoutMs : DEFAULT_EXECUTE_TIMEOUT_MS,
            MIN_EXECUTE_TIMEOUT_MS,
          ),
          MAX_EXECUTE_TIMEOUT_MS,
        ),
      )

      let activeCi: { readonly sandboxId: string; readonly requestId: string } | null = null
      let pendingCi: { readonly sandboxId: string; readonly requestId: string } | null = null
      let deadline = Date.now() + timeoutMs
      const timeoutErrorMessage = (): string => {
        const target = activeCi ?? pendingCi
        return target
          ? `Code Mode execution timed out after ${timeoutMs}ms while smithers.ci.check(${JSON.stringify(target.sandboxId)}, ${JSON.stringify(target.requestId)}) was still pending (not a CI pass). Repeat smithers.ci.check with the same sandboxId and requestId (and a higher timeoutMs up to ${MAX_EXECUTE_TIMEOUT_MS}) until exitCode !== -1.`
          : `Code Mode execution timed out after ${timeoutMs}ms`
      }

      const dispatchSdkCall = (flow: string, rawInput: Schema.Json): Effect.Effect<unknown, Error> => {
        const input = isRecord(rawInput) ? rawInput : {}
        switch (flow) {
          case "hub/whoami":
            return Effect.map(hub.quotaOf(user), (quota) => ({ user, quota }))
          case "sandboxes/list":
            return hub.listSandboxes(
              user,
              isRecord(input["filter"]) ? (input["filter"] as { org?: string; repo?: string; kind?: "empty" | "repo" }) : undefined,
            )
          case "sandboxes/open":
            // Like POST /api/sandboxes/open: an opened sandbox has storage before anything forks it.
            return hub.openSandbox(user, input["req"] as { kind: "empty" | "repo"; org?: string; repo?: string; branch?: string }).pipe(
              Effect.tap((sandbox) => citc?.ensureSandbox ? citc.ensureSandbox(sandbox) : Effect.void),
            )
          case "sandboxes/get":
            return hub.getSandboxForUser(user, String(input["sandboxId"] ?? ""))
          case "sandboxes/fork": {
            const sourceSandboxId = String(input["sourceSandboxId"] ?? "")
            const branch = typeof input["branch"] === "string" ? input["branch"] : undefined
            return hub.forkSandbox(user, branch !== undefined ? { sourceSandboxId, branch } : { sourceSandboxId })
          }
          case "sandboxes/stop": {
            const sandboxId = String(input["sandboxId"] ?? "")
            return Effect.gen(function* () {
              const pending = yield* hub.requestStopSandbox(user, sandboxId)
              if (pending.status === "stopped" || pending.status === "recovery-required") return pending
              if (!terminal.stop) return yield* Effect.fail(new Error("Stop is not confirmed. Retry Stop."))
              const receipt = yield* terminal.stop(sandboxId, pending.stopOperationId!)
              return yield* hub.finalizeStopSandbox(user, sandboxId, receipt)
            })
          }
          case "sandboxes/commit": {
            const sandboxId = String(input["sandboxId"] ?? "")
            const commit = isRecord(input["commit"]) ? input["commit"] : {}
            return hub.recordCommit(user, sandboxId, {
              sha: String(commit["sha"] ?? ""),
              message: String(commit["message"] ?? ""),
              author: user.login,
              branch: typeof commit["branch"] === "string" ? commit["branch"] : "",
            })
          }
          case "terminal/exec": {
            const sandboxId = String(input["sandboxId"] ?? "")
            const command = String(input["command"] ?? "")
            const cmdTimeoutMs = typeof input["cmdTimeoutMs"] === "number" ? input["cmdTimeoutMs"] : undefined
            return Effect.gen(function* () {
              const sb = yield* hub.getSandboxForUser(user, sandboxId, false)
              yield* requireRunningSandbox(sb)
              yield* requireDriveSandbox(user, sb)
              return yield* terminal.exec(sandboxId, command, cmdTimeoutMs)
            })
          }
          case "terminal/send": {
            const sandboxId = String(input["sandboxId"] ?? "")
            const data = String(input["data"] ?? "")
            return Effect.gen(function* () {
              const sb = yield* hub.getSandboxForUser(user, sandboxId, false)
              yield* requireRunningSandbox(sb)
              yield* requireDriveSandbox(user, sb)
              return yield* terminal.send(sandboxId, data)
            })
          }
          case "terminal/screen": {
            const sandboxId = String(input["sandboxId"] ?? "")
            return Effect.gen(function* () {
              const sandbox = yield* hub.getSandboxForUser(user, sandboxId, false)
              yield* requireRunningSandbox(sandbox)
              return yield* terminal.screen(sandboxId)
            })
          }
          case "ci/check": {
            const sandboxId = input["sandboxId"]
            const requestId = input["requestId"]
            const extra = input["hasExtra"] === true ? [true] : []
            return Effect.gen(function* () {
              const ref =
                typeof sandboxId === "string" && typeof requestId === "string"
                  ? { sandboxId, requestId }
                  : null
              if (ref) {
                activeCi = ref
                pendingCi = ref
              }
              const response = yield* checkCi(sandboxId, requestId, extra).pipe(
                Effect.onExit((exit) => Effect.sync(() => {
                  if (ref && activeCi === ref) activeCi = null
                  if (ref && Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause) && pendingCi === ref) pendingCi = null
                })),
              )
              if (ref && response.exitCode !== -1 && pendingCi === ref) pendingCi = null
              return response
            })
          }
          case "changesets/list":
            return hub.listChangesets(String(input["org"] ?? ""), String(input["repo"] ?? ""))
          case "changesets/create":
            return hub.createChangeset(
              user,
              input["req"] as { sandboxId: string; title: string; requestId?: string; parentChangesetId?: string | null },
            )
          case "changesets/merge":
            return Effect.fail(new ForbiddenError({ code: "person_required", message: "A person must merge this changeset." }))
          case "citc/listRepos":
            return Effect.gen(function* () {
              if (!citc) return yield* Effect.fail(new Error("CitC Hub is not enabled on this server"))
              const res = yield* citc.request("GET", "/api/hub/v1/repos")
              if (!res.ok) return yield* Effect.fail(new Error(yield* Effect.promise(() => res.text())))
              const data = (yield* Effect.promise(() => res.json())) as { repos: ReadonlyArray<Record<string, unknown>> }
              return data.repos
            })
          case "citc/resolveRef":
            return Effect.gen(function* () {
              if (!citc) return yield* Effect.fail(new Error("CitC Hub is not enabled on this server"))
              const org = String(input["org"] ?? "")
              const repo = String(input["repo"] ?? "")
              const ref = typeof input["ref"] === "string" ? input["ref"] : "main"
              const res = yield* citc.request(
                "GET",
                `/api/hub/v1/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/refs/${ref}`,
              )
              if (!res.ok) return yield* Effect.fail(new Error(yield* Effect.promise(() => res.text())))
              return (yield* Effect.promise(() => res.json())) as Record<string, unknown>
            })
          case "citc/putBlob":
            return Effect.gen(function* () {
              if (!citc) return yield* Effect.fail(new Error("CitC Hub is not enabled on this server"))
              const bytes = new TextEncoder().encode(String(input["content"] ?? ""))
              const res = yield* citc.request("PUT", "/api/hub/v1/blobs/auto", bytes, "application/octet-stream")
              if (!res.ok) return yield* Effect.fail(new Error(yield* Effect.promise(() => res.text())))
              return (yield* Effect.promise(() => res.json())) as { sha256: string; size: number }
            })
          case "citc/commit":
            return Effect.gen(function* () {
              if (!citc) return yield* Effect.fail(new Error("CitC Hub is not enabled on this server"))
              const org = String(input["org"] ?? "")
              const repo = String(input["repo"] ?? "")
              const res = yield* citc.request(
                "POST",
                `/api/hub/v1/repos/${encodeURIComponent(org)}/${encodeURIComponent(repo)}/commits`,
                JSON.stringify(input["req"] ?? {}),
                "application/json",
              )
              if (!res.ok) return yield* Effect.fail(new Error(yield* Effect.promise(() => res.text())))
              return (yield* Effect.promise(() => res.json())) as Record<string, unknown>
            })
          case "citc/mintSfsToken":
            return Effect.gen(function* () {
              if (!citc) return yield* Effect.fail(new Error("CitC Hub is not enabled on this server"))
              const repos = Array.isArray(input["repos"]) ? (input["repos"] as ReadonlyArray<string>) : undefined
              return citc.mintToken(repos)
            })
          case "runtime/sleep": {
            const ms = typeof input["ms"] === "number" && Number.isFinite(input["ms"]) ? Math.max(0, input["ms"]) : 0
            const remaining = Math.max(0, deadline - Date.now())
            // If this sleep would outlive the execution timeout, stay pending until the
            // outer realm timeout disposes the isolate so late timer callbacks never fire.
            if (ms >= remaining) return Effect.sleep(Duration.infinity)
            return Effect.sleep(Duration.millis(ms)).pipe(Effect.as(null))
          }
          default:
            return Effect.fail(new Error(`Unknown SDK flow: ${flow}`))
        }
      }

      const runNonce = crypto.randomUUID()
      const uuids = Array.from({ length: 16 }, () => crypto.randomUUID())
      const realmLimits: SandboxRuntime.Limits = {
        calls: QUICKJS_MAX_CALLS,
        timeMs: Math.min(timeoutMs, QUICKJS_CPU_MS),
        steps: QUICKJS_STEPS,
        memoryBytes: QUICKJS_MEMORY_BYTES,
        totalMs: timeoutMs,
        callMs: timeoutMs + 1_000,
      }

      const executionResult = yield* Effect.scoped(
        Effect.gen(function* () {
          const sandbox = yield* resolveCodeModeSandbox()
          const realm = yield* sandbox.openRealm!({
            flows: SANDBOX_FLOWS,
            limits: realmLimits,
          }).pipe(Effect.mapError((cause) => new Error(`Code Mode sandbox failed: ${cause.message}`)))

          deadline = Date.now() + timeoutMs
          const cell = Cell.source(buildGuestCell(code, runNonce, uuids))
          return yield* realm.evaluate({
            frame: 0,
            cell,
            call: (invocation) =>
              Date.now() >= deadline
                ? Effect.sleep(Duration.infinity).pipe(Effect.as(failureEnvelope(timeoutErrorMessage())))
                : dispatchSdkCall(invocation.flow, invocation.input).pipe(
                    Effect.match({
                      onFailure: (error) => failureEnvelope(errorMessageOf(error)),
                      onSuccess: (value) => successEnvelope(value),
                    }),
                  ),
            limits: {
              calls: realmLimits.calls!,
              timeMs: realmLimits.timeMs!,
              steps: realmLimits.steps!,
              totalMs: realmLimits.totalMs!,
              callMs: realmLimits.callMs!,
            },
          }).pipe(Effect.mapError((cause) => new Error(`Code Mode sandbox error: ${errorMessageOf(cause)}`)))
        }),
      ).pipe(Effect.result)

      if (executionResult._tag === "Failure") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: errorMessageOf(executionResult.failure), logs: [] }, null, 2),
              },
            ],
          },
        }
      }

      const frame = executionResult.success
      const fallbackLogs = frame.prints
        ? frame.prints.replace(/\n$/, "").split("\n").filter((line) => line.length > 0)
        : []

      const execResult = (() => {
        if (frame.outcome._tag === "settled" && frame.outcome.transition._tag === "complete") {
          const payload = frame.outcome.transition.value
          if (isRecord(payload) && payload["__nonce"] === runNonce) {
            const payloadLogs = Array.isArray(payload["logs"])
              ? payload["logs"].map((entry) => String(entry))
              : fallbackLogs
            if (payload["ok"] === true) {
              return {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({ result: payload["result"] ?? null, logs: payloadLogs }, null, 2),
                  },
                ],
              }
            }
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: JSON.stringify(
                    {
                      error: typeof payload["error"] === "string" && payload["error"] ? payload["error"] : "Execution failed",
                      logs: payloadLogs,
                    },
                    null,
                    2,
                  ),
                },
              ],
            }
          }
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: "Code Mode execution did not complete normally.", logs: fallbackLogs }, null, 2),
              },
            ],
          }
        }

        if (frame.outcome._tag === "rejected") {
          const timedOut =
            frame.outcome.code === "limit_exceeded" &&
            (/wall-clock|timed out/i.test(frame.outcome.message) || activeCi !== null || pendingCi !== null || Date.now() >= deadline)
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  { error: timedOut ? timeoutErrorMessage() : frame.outcome.message, logs: fallbackLogs },
                  null,
                  2,
                ),
              },
            ],
          }
        }

        if (frame.outcome._tag === "raised") {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: frame.outcome.message, logs: fallbackLogs }, null, 2),
              },
            ],
          }
        }

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({ error: "Code Mode execution did not complete normally.", logs: fallbackLogs }, null, 2),
            },
          ],
        }
      })()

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
