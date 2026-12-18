import { cloudGifts } from "./cloud/Gifts.ts"
import { giftActivatePath, giftForkPath, redeemGiftPath } from "../src/protocol/CloudGift.ts"
import { CLOUD_FORK_INSTANCE } from "../../mvp/src/features/billing/contract.ts"
import { agentCi } from "./cloud/AgentCi.ts"
import { cloudSessions, paidBox } from "./cloud/Cloud.ts"
import { digest, workspaceCache } from "./cloud/Cache.ts"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { ContainerSession, ContainerTerminal, SandboxObject as SandboxHost } from "@smthrs/platform-cloudflare"
import type { RuntimeContext } from "alchemy"
import * as Output from "alchemy/Output"
import { Cause, Config, Context, Effect, Layer, Option, type Redacted, Scope, Semaphore, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { ShBlobs, shWorkerBuild } from "../infra/HubStorage.ts"
import { ShSandboxContainer } from "../infra/SandboxContainer.ts"
import type { Sandbox, SandboxExecResponse, User } from "../src/protocol/Schemas.ts"
import { HubTransportError, UnauthorizedError } from "../src/protocol/Errors.ts"
import { createHash } from "node:crypto"
import { type AuthUpstreamFetcher, authenticateRequest, isAuthFetcher, lookupSession, workerAuthConfig } from "./Auth.ts"
import { admittedCitcHub } from "./CitcAdmission.ts"
import {
  authorizeCitcSandboxRead,
  deriveCitcHubSecret,
  ensureCitcSandbox,
  forkCitcSandbox,
  handleCitcHubHttp,
  normalizeCitcActor,
  prepareCitcRepository,
  changesetStorageCallbacks,
} from "./CitcBridge.ts"
import {
  authenticateHubRequest,
  citcErrorToStatus,
  DEFAULT_MAX_BLOB_BYTES,
  DEFAULT_MAX_STREAM_BLOB_BYTES,
  Hub,
  HubLive,
  makeDoSqlExecutor,
  MetadataStoreSql,
  ObjectStoreR2,
  type AuthenticatedPrincipal,
  type R2BucketBinding,
  type R2ObjectHandle,
  type StreamingR2BucketBinding,
  verifyAuthToken,
} from "./citc/index.ts"
import {
  classifyRouterRateRoute,
  clientRateIdentity,
  createEdgeRateLimiter,
  type EdgeRateLimiter,
  type RateLimitBindingLike,
  rateLimitedResponse,
  type ShRateRoute,
} from "./RateLimit.ts"
import type { SandboxTerminalBridge } from "./CodeModeMcp.ts"
import * as QuickJSSandbox from "@smthrs/harness/QuickJSSandbox"
import * as QuickJSWorkerd from "@smthrs/harness/QuickJSWorkerd"
import * as SandboxRuntime from "@smthrs/harness/Sandbox"
import { HubCore } from "./HubCore.ts"
import { FetchHttpClient } from "effect/http"
import { repositorySources } from "./RepositorySource.ts"
import * as PublicSource from "./PublicSource.ts"
import { makeCloudflareRepositorySourceOperations } from "./CloudflareRepositorySourceFlowHost.vibe"
import { makeCloudflareChangesetOperations } from "./CloudflareChangesetFlowHost.vibe"
import type { ObjectDatabase } from "@smthrs/platform-cloudflare"
import { makeDurableObjectHubStore, operatorAddedRepository } from "./HubObject.ts"
import { handleRequest } from "./Router.ts"
import { requireDriveSandbox, requireRunningSandbox } from "./Policy.ts"
import { runCloudflareStop } from "./CloudflareStopFlowHost.vibe"
import { stopHostedRuntime, wakeHostedRuntime, requireSettledHostedAbsence, settleHostedLiveStart } from "./HostedStop.ts"
import { verifiedSfsGeneration } from "./SfsStopCheckpoint.ts"
import { stopBudget, validStopOutcome } from "./SandboxStop.ts"
import { HostedTerminalSession } from "./HostedTerminal.ts"
import { forwardWaitlistJoin, isWaitlistJoin } from "./WaitlistProxy.ts"
import { requestIdOf } from "./RequestId.ts"
import { requestRoute, requestMethod, logRequestOutcome, logRequestFailure, responseStatus } from "./RequestTelemetry.ts"
import { repositoryAdmission } from "./RepositoryAdmission.ts"
import { resolveSandboxExecution, type SandboxExecutionDescriptor } from "./SandboxExecution.ts"
import { BoxStorageIdentity, delegateStorageRequest, executionDescriptor, executionFromProps, executionProps, storageBoundaryDecision, storageBoundaryKey } from "./BoxStorageScope.ts"
import { redactCredentials } from "./Redaction.ts"

export class SessionSecret extends Context.Service<
  SessionSecret,
  { readonly value: Output.Output<Redacted.Redacted<string>> }
>()("@smthrs/sh/SessionSecret") { }

export class DevelopmentLogin extends Context.Service<DevelopmentLogin, { readonly enabled: boolean }>()("@smthrs/sh/DevelopmentLogin") { }

export class ChatApiService extends Context.Service<
  ChatApiService,
  { readonly service: string }
>()("@smthrs/sh/ChatApiService") { }

export class CloudSales extends Context.Service<CloudSales, { readonly policy: "enabled" | "waitlist" }>()("@smthrs/sh/CloudSales") { }

export class PublicRepositoryHosting extends Context.Service<
  PublicRepositoryHosting,
  { readonly slugs: string; readonly provisioners: string }
>()("@smthrs/sh/PublicRepositoryHosting") { }

interface DoSqlStorage {
  exec(query: string, ...bindings: Array<unknown>): { toArray(): Array<Record<string, unknown>> }
}


interface LoopbackExports {
  readonly exports: {
    readonly default: (options: { readonly props: Record<string, string> }) => unknown
  }
}

const BOX_PROP = "shBoxId"
const HUB_INTERCEPT_ADDR = "169.254.1.1:80"
const MAX_EXEC_OUTPUT_BYTES = 256 * 1024
const MAX_BATCH_BLOBS = 128
const MAX_STREAM_BATCH_BYTES = 32 * 1024 * 1024
const MAX_BATCH_JSON_BYTES = 16 * 1024
const SHA256_HEX_RE = /^[0-9a-f]{64}$/
const edgeEncoder = new TextEncoder()

const isRateLimitBinding = (value: unknown): value is RateLimitBindingLike =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { limit?: unknown }).limit === "function"

const isStreamingR2BucketBinding = (value: unknown): value is StreamingR2BucketBinding =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { get?: unknown }).get === "function" &&
  typeof (value as { put?: unknown }).put === "function" &&
  typeof (value as { head?: unknown }).head === "function"

const edgeLimiterCache = new Map<string, EdgeRateLimiter>()

const edgeRateLimiterFor = (env: Readonly<Record<string, unknown>>): EdgeRateLimiter => {
  const bindings: Partial<Record<ShRateRoute, RateLimitBindingLike | undefined>> = {
    sandbox_create: isRateLimitBinding(env["SH_LIMIT_SANDBOX_CREATE"]) ? env["SH_LIMIT_SANDBOX_CREATE"] : undefined,
    sandbox_write: isRateLimitBinding(env["SH_LIMIT_SANDBOX_WRITE"]) ? env["SH_LIMIT_SANDBOX_WRITE"] : undefined,
    blob_io: isRateLimitBinding(env["SH_LIMIT_BLOB_IO"]) ? env["SH_LIMIT_BLOB_IO"] : undefined,
    auth: isRateLimitBinding(env["SH_LIMIT_AUTH"]) ? env["SH_LIMIT_AUTH"] : undefined,
  }
  const cacheKey = [
    bindings.sandbox_create ? "1" : "0",
    bindings.sandbox_write ? "1" : "0",
    bindings.blob_io ? "1" : "0",
    bindings.auth ? "1" : "0",
  ].join("")
  let limiter = edgeLimiterCache.get(cacheKey)
  if (!limiter) {
    limiter = createEdgeRateLimiter({ bindings })
    edgeLimiterCache.set(cacheKey, limiter)
  }
  return limiter
}

const localRateUserId = (
  request: Request,
  env: Readonly<Record<string, unknown>>,
): Effect.Effect<string | undefined> => {
  const secret = typeof env["SESSION_SECRET"] === "string" ? env["SESSION_SECRET"] : undefined
  if (!secret) return Effect.succeed(undefined)
  const authz = request.headers.get("authorization")
  if (authz && authz.startsWith("Bearer sh1.")) {
    const verified = verifyAuthToken(deriveCitcHubSecret(secret), authz.slice("Bearer ".length).trim(), Date.now())
    return Effect.succeed(verified.ok ? `citc:${verified.payload.actor}` : undefined)
  }
  const authCfg = workerAuthConfig(env)
  const localAuthCfg = {
    sessionSecret: authCfg.sessionSecret,
    maintainerLogins: authCfg.maintainerLogins,
    allowDevLogin: authCfg.allowDevLogin,
    ...(authCfg.githubClientId !== undefined ? { githubClientId: authCfg.githubClientId } : {}),
    ...(authCfg.githubClientSecret !== undefined ? { githubClientSecret: authCfg.githubClientSecret } : {}),
  }
  return lookupSession(request, localAuthCfg).pipe(
    Effect.map((user) => user?.id),
    Effect.catchCause(() => Effect.succeed(undefined)),
  )
}

type ParsedBlobRoute =
  | { readonly kind: "batch" }
  | { readonly kind: "blob"; readonly sha256: string }
  | { readonly invalid: true }

const parseHubBlobRoute = (pathname: string): ParsedBlobRoute | undefined => {
  let rawSegs: Array<string>
  try {
    rawSegs = pathname.split("/").filter((s) => s.length > 0).map(decodeURIComponent)
  } catch {
    return pathname.includes("/blobs/") ? { invalid: true } : undefined
  }
  const segs = rawSegs[0] === "api" && rawSegs[1] === "hub" ? rawSegs.slice(2) : rawSegs
  if (segs[0] !== "v1" || segs[1] !== "blobs" || segs.length !== 3) return undefined
  const target = segs[2]!
  return target === "batch" ? { kind: "batch" } : { kind: "blob", sha256: target }
}

const hexOfBytes = (bytes: Uint8Array): string => {
  let out = ""
  for (const b of bytes) out += b.toString(16).padStart(2, "0")
  return out
}

const readBoundedBodyInWorker = async (
  request: Request,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly bytes: Uint8Array } | { readonly ok: false; readonly response: Response }> => {
  const cl = request.headers.get("content-length")
  if (cl !== null) {
    const parsed = Number.parseInt(cl, 10)
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return {
        ok: false,
        response: Response.json({ error: `PAYLOAD_TOO_LARGE:${parsed}:${maxBytes}`, tag: "HubStorageError" }, { status: 413 }),
      }
    }
  }
  if (!request.body) {
    const arr = new Uint8Array(await request.arrayBuffer())
    if (arr.byteLength > maxBytes) {
      return {
        ok: false,
        response: Response.json({ error: `PAYLOAD_TOO_LARGE:${arr.byteLength}:${maxBytes}`, tag: "HubStorageError" }, { status: 413 }),
      }
    }
    return { ok: true, bytes: arr }
  }
  const reader = request.body.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value && value.byteLength > 0) {
        total += value.byteLength
        if (total > maxBytes) {
          await reader.cancel().catch(() => {})
          return {
            ok: false,
            response: Response.json({ error: `PAYLOAD_TOO_LARGE:${total}:${maxBytes}`, tag: "HubStorageError" }, { status: 413 }),
          }
        }
        chunks.push(value)
      }
    }
  } finally {
    reader.releaseLock()
  }
  if (chunks.length === 1) return { ok: true, bytes: chunks[0]! }
  const out = new Uint8Array(total)
  let off = 0
  for (const chunk of chunks) {
    out.set(chunk, off)
    off += chunk.byteLength
  }
  return { ok: true, bytes: out }
}

const logStructured = (
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
) => {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...fields,
  })
  if (level === "error") console.error(line)
  else if (level === "warn") console.warn(line)
  else console.log(line)
}

const internalErrorResponse = (
  stage: "sh_api" | "sh_hub",
  requestId: string,
  method: string,
  path: string,
  cause: Cause.Cause<unknown>,
): HttpServerResponse.HttpServerResponse => {
  logRequestFailure(stage, requestId, method, path, cause)
  return HttpServerResponse.raw(
    new Response(
      JSON.stringify({
        error: "internal_error",
        stage,
        requestId,
        message: "An unexpected error occurred.",
      }),
      {
        status: 500,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-smithers-request-id": requestId,
        },
      },
    ),
  )
}

const collectBoundedText = (
  stream: Stream.Stream<Uint8Array, unknown>,
  maxBytes = MAX_EXEC_OUTPUT_BYTES,
): Effect.Effect<string> =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = []
    let total = 0
    return Stream.runForEach(stream, (chunk) =>
      Effect.sync(() => {
        if (total >= maxBytes) return
        const slice =
          total + chunk.byteLength > maxBytes ? chunk.subarray(0, maxBytes - total) : chunk
        chunks.push(slice)
        total += slice.byteLength
      }),
    ).pipe(
      Effect.catchCause(() => Effect.void),
      Effect.map(() => {
        const merged = new Uint8Array(total)
        let off = 0
        for (const c of chunks) {
          merged.set(c, off)
          off += c.byteLength
        }
        return new TextDecoder().decode(merged)
      }),
    )
  })

/**
 * Per-sandbox Container-enabled Durable Object (`ShBoxObject`):
 * - Owns the real Cloudflare Container (`ShSandboxContainer` with pure-Zig `sfs`/`sfsd`, `jj`, `git`, `bun`, `node`, `pnpm`).
 * - Intercepts outbound HTTP to `http://169.254.1.1:80` -> `ShApi` -> Layer 1 CitC Hub (R2 + DO SQLite).
 * - Owns the single-driver lease; ordinary scoped sockets stream the retained zmux PTY and its native VT replay.
 */
export class ShBoxObject extends Cloudflare.DurableObject<ShBoxObject>()(
  "ShBoxObject",
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState
    const box = yield* ShSandboxContainer

    return Effect.gen(function* () {
      const terminalScope = yield* Scope.Scope
      let sandboxId = "sandbox"
      const storageIdentity = new BoxStorageIdentity()
      let storageReady = false
      let sfsBooted = false
      // One opaque name inside each isolated container; no repository path in telemetry.
      const terminalName = "00000000-0000-4000-8000-000000000001"
      const lifecycleSql = (state.raw as unknown as {storage:{sql:DoSqlStorage}}).storage.sql
      lifecycleSql.exec("CREATE TABLE IF NOT EXISTS sh_terminal_lifecycle (k TEXT PRIMARY KEY, value TEXT NOT NULL)")
      const lifecycleGet = (key:string) => {
        const row=lifecycleSql.exec("SELECT value FROM sh_terminal_lifecycle WHERE k = ?",key).toArray()[0]
        return typeof row?.value === "string" ? row.value : null
      }
      const lifecyclePut = (key:string,value:string) => {lifecycleSql.exec("INSERT INTO sh_terminal_lifecycle(k,value) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET value=excluded.value",key,value)}
      const stopJournal = {
        get: (key: string) => Effect.sync(() => lifecycleGet(key)),
        put: (key: string, value: string) =>
          Effect.sync(() => lifecyclePut(key, value)),
        claim: (key: string, value: string) =>
          Effect.sync(() => {
            lifecycleSql.exec(
              "INSERT OR IGNORE INTO sh_terminal_lifecycle(k,value) VALUES(?,?)",
              key,
              value,
            )
            return lifecycleGet(key) === value
          }),
        list: (prefix: string) =>
          Effect.sync(() =>
            lifecycleSql
              .exec(
                "SELECT k,value FROM sh_terminal_lifecycle WHERE substr(k,1,?) = ?",
                prefix.length,
                prefix,
              )
              .toArray()
              .map((row) => ({ key: String(row.k), value: String(row.value) })),
          ),
      }
      let activityMarked = lifecycleGet("pristine") === "false"
      const markActivity = () => {
        if (activityMarked) return
        lifecyclePut("pristine", "false")
        activityMarked = true
      }
      let freshBoundary = false
      const cacheEnv = (): Record<string, string> => paidBox(sandboxId) ? {
        SMITHERS_CACHE_URL: "http://127.0.0.1:7782",
        SMITHERS_CACHE_TOKEN: "workspace-local-proxy",
      } : {}
      const terminal = new HostedTerminalSession(box, {
        name: terminalName, user: "1000:1000", onActivity: markActivity,
        env: { HOME: "/home/smithers", TERM: "xterm-256color" },
      })

      const ownFor = (binding: SandboxExecutionDescriptor) => Cloudflare.fromCloudflareFetcher(
        (state.raw as unknown as LoopbackExports).exports.default({
          props: { [BOX_PROP]: state.id.toString(), ...executionProps(binding) },
        }) as unknown as Parameters<typeof Cloudflare.fromCloudflareFetcher>[0],
      )

      const ensureInit = (sandbox: Sandbox, execution: unknown, _label: string): boolean => {
        if (!storageIdentity.bind(sandbox, execution)) return false
        sandboxId = sandbox.id
        return true
      }

      // Legacy processes may retain broad credentials and unflushed state.
      // Refuse them; only an operator may flush/migrate them. Never destroy here.
      const prepareStorageBoundary = (): Effect.Effect<boolean, never, RuntimeContext> => Effect.gen(function* () {
        const binding = storageIdentity.binding
        if (!binding) return false
        if (storageReady) return true
        const storage = (state.raw as unknown as {
          storage: {
            get(key: string): Promise<unknown>; put(key: string, value: unknown): Promise<void>
          }
        }).storage
        const boundary = storageBoundaryKey(binding)
        const previous = yield* Effect.promise(() => storage.get("terminal-storage-boundary"))
        const decision = storageBoundaryDecision(previous, yield* box.running, binding)
        if (decision === "migration-required") {
          logStructured("warn", "sh_box.storage_boundary_refused", { outcome: "legacy_session_requires_migration" })
          return false
        }
        if (decision === "initialize") {
          freshBoundary = previous === undefined || previous === null
          yield* Effect.promise(() => storage.put("terminal-storage-boundary", boundary))
        }
        storageReady = true
        return true
      }).pipe(Effect.catchCause(() => Effect.succeed(false)))


      const startup = yield* Semaphore.make(1)
      const serialStartup = Semaphore.withPermits(startup, 1)
      const unavailable = (code: string, message: string, status = 503) => new HubTransportError({ code, message, status })
      const prepareContainer = () => serialStartup(Effect.gen(function* () {
        const stopped = yield* state.storage.get<boolean>("terminal-stopped")
        if (stopped) return yield* Effect.fail(unavailable("sandbox_stopped", "Sandbox is stopped. Open another sandbox to continue.", 409))
        const binding = storageIdentity.binding
        if (!binding || !(yield* prepareStorageBoundary())) return yield* Effect.fail(unavailable(
          "legacy_storage_session_requires_migration", "Legacy storage session needs migration before execution.", 409,
        ))
        const woken = yield* wakeHostedRuntime({
          journal: stopJournal,
          sandboxId,
          running: box.running,
          wake: (existingOnly) =>
            SandboxHost.wake(
              {
                running: existingOnly ? Effect.succeed(true) : box.running,
                start: (options) => box.start(options),
                setInactivityTimeout: (duration) =>
                  box.setInactivityTimeout(duration),
                interceptOutboundHttp: (host, fetcher) =>
                  box.interceptOutboundHttp(host, fetcher),
                interceptAllOutboundHttp: (fetcher) =>
                  box.interceptAllOutboundHttp(fetcher),
                interceptOutboundHttps: (host, fetcher) =>
                  box.interceptOutboundHttps(host, fetcher),
              },
              {
                instance: paidBox(sandboxId) ? CLOUD_FORK_INSTANCE : "basic",
                ...(paidBox(sandboxId) ? { inactivityTimeoutMs: 61 * 60_000 } : {}),
                intercepts: [
                  { host: HUB_INTERCEPT_ADDR, fetcher: ownFor(binding) },
                ],
              },
            ),
        }).pipe(
          Effect.mapError((error) =>
            error instanceof HubTransportError
              ? error
              : unavailable(
                  "container_unavailable",
                  "Container unavailable. Reconnect to try again.",
                ),
          ),
        )
        if (woken === "started") {
          sfsBooted = false
          if (freshBoundary && lifecycleGet("pristine") === null) lifecyclePut("pristine","true")
        }
        const session = yield* ContainerSession.make(box, {
          id: state.id.toString(), workdir: "/workspace", user: "1000:1000",
          env: {
            HOME: "/home/smithers", TERM: "xterm-256color", SMITHERS_SANDBOX_ID: sandboxId,
            SMITHERS_ACTOR: "sandbox", SFS_HUB_URL: `http://${HUB_INTERCEPT_ADDR}`,
            ...cacheEnv(), SFS_HUB_TOKEN: "", SFS_CTL_URL: "http://127.0.0.1:7781",
          },
        })
        const runCheck = (command: string, env?: Record<string, string>) => Effect.scoped(Effect.gen(function* () {
          const process = yield* session.spawn(command, env === undefined ? {} : { env })
          const [, , code] = yield* Effect.all([
            Stream.runDrain(process.stdout), Stream.runDrain(process.stderr), process.exitCode,
          ], { concurrency: "unbounded" })
          return code
        })).pipe(Effect.catchCause(() => Effect.succeed(1)))
        if (!sfsBooted) {
          const repo = binding.repoIds.length > 0
          const boot = yield* runCheck("/usr/local/bin/sfs-boot", { SFS_REQUIRE_MOUNT: repo ? "1" : "0" })
          sfsBooted = boot === 0
          if (!sfsBooted && (repo || paidBox(sandboxId))) {
            const stage = boot === 70 ? "readiness_timeout" : boot === 71 || boot === 73 ? "kernel_mount"
              : boot === 72 ? "source_hydration" : "daemon_startup"
            logStructured("error", "sh_box.runtime_check_failed", { stage, outcome: "failed", exitCode: boot })
            return yield* Effect.fail(unavailable("repository_filesystem_unavailable", "Repository filesystem could not start. Reconnect after storage recovers."))
          }
        }
        if (binding.repoIds.length !== 0) {
          // A boot acknowledgment or an ordinary directory is not a mounted repository.
          // Check again for every attach, including a retained native shell.
          const mounted = yield* runCheck(`awk '$5 == "/s" { mounted=1 } END { exit !mounted }' /proc/self/mountinfo || exit 41; test -d "$SFS_REPO_DIR" && test -x "$SFS_REPO_DIR" || exit 42`, { SFS_REPO_DIR: "/s/" + binding.repoIds[0] })
          if (mounted !== 0) {
            sfsBooted = false
            logStructured("error", "sh_box.runtime_check_failed", { stage: "repository_mount", outcome: "failed", exitCode: mounted })
            return yield* Effect.fail(mounted === 42
              ? unavailable("repository_source_unavailable", "Repository directory is unavailable. Reconnect after source storage recovers.")
              : unavailable("repository_mount_unavailable", "Repository filesystem is not mounted. Reconnect after storage recovers."))
          }
        }
        return session
      })).pipe(Effect.tapError(error => Effect.sync(() => {
        logStructured("error", "sh_box.runtime_unavailable", { outcome: "failed", code: ["sandbox_stopped", "legacy_storage_session_requires_migration", "container_unavailable", "repository_filesystem_unavailable", "repository_source_unavailable", "repository_mount_unavailable"].includes(error.code ?? "") ? error.code : "runtime_unavailable" })
      })))

      const runInContainer = (command: string): Effect.Effect<SandboxExecResponse, HubTransportError, RuntimeContext> => Effect.gen(function* () {
        const started = Date.now()
        const session = yield* prepareContainer()
        return yield* Effect.scoped(Effect.gen(function* () {
          const process = yield* serialStartup(Effect.gen(function* () {
            if (yield* state.storage.get<boolean>("terminal-stopped")) return yield* Effect.fail(unavailable("sandbox_stopped", "Sandbox is stopped. Open another sandbox to continue.", 409))
            return yield* session.spawn(command, {})
          }))
          const [stdout, stderr, exitCode] = yield* Effect.all([
            collectBoundedText(process.stdout), collectBoundedText(process.stderr), process.exitCode,
          ], { concurrency: "unbounded" })
          return { exitCode, output: redactCredentials(stdout + stderr), durationMs: Date.now() - started }
        })).pipe(Effect.catchCause(cause => {
          const failure = Cause.findErrorOption(cause)
          return Option.isSome(failure) && failure.value instanceof HubTransportError
            ? Effect.fail(failure.value)
            : Effect.succeed({ exitCode: 1, output: "Execution failed.\n", durationMs: Date.now() - started })
        }))
      })

      const prepareInteractive = (): Effect.Effect<void, HubTransportError, RuntimeContext> => Effect.gen(function* () {
        yield* prepareContainer()
        yield* serialStartup(Effect.gen(function* () {
        if (yield* state.storage.get<boolean>("terminal-stopped")) return yield* Effect.fail(unavailable("sandbox_stopped", "Sandbox is stopped. Open another sandbox to continue.", 409))
        const binding = storageIdentity.binding!
        yield* ContainerTerminal.ensureSession(box, {
          backend: "zmux", name: terminalName, user: "1000:1000", shell: "/usr/local/bin/smithers-terminal-shell",
          cwd: binding.repoIds.length === 0 ? "/workspace" : "/s/" + binding.repoIds[0],
          env: { ...cacheEnv(), HOME: "/home/smithers", TERM: "xterm-256color" },
        }).pipe(Effect.mapError(() => unavailable("terminal_unavailable", "Terminal could not start. Reconnect to try again.")))
        }))
      }).pipe(Effect.timeout("60 seconds"),Effect.mapError(error=>error instanceof HubTransportError?error:unavailable("terminal_bootstrap_timeout","Terminal startup timed out. Reconnect to try again.")))
      const runtimeFailure = (error: HubTransportError) => HttpServerResponse.raw(Response.json({
        error: error.code ?? "terminal_unavailable", message: error.message,
      }, { status: error.status ?? 503, headers: { "cache-control": "no-store" } }))

      // Old hibernatable sockets cannot own a live scoped process. Reauthorize
      // them through the ordinary socket path, preserving the daemon's PTY.
      for (const socket of yield* state.getWebSockets()) {
        yield* socket.close(1012, "Reconnect to the terminal")
      }

      return {
        fetch: Effect.gen(function* () {
          const httpReq = yield* HttpServerRequest.HttpServerRequest
          const request = httpReq.source as Request
          const url = new URL(request.url)
          const requestId = requestIdOf(request)

          return yield* Effect.gen(function* () {
            if (url.pathname === "/internal/prepare" && request.method === "POST") {
              const body = yield* Effect.promise(() => request.json() as Promise<{ sandbox: Sandbox; execution: SandboxExecutionDescriptor }>)
              if (!paidBox(body.sandbox.id) || !ensureInit(body.sandbox, body.execution, "")) {
                return HttpServerResponse.raw(new Response(null, { status: 403 }))
              }
              const ready = yield* Effect.result(prepareInteractive())
              return ready._tag === "Success" ? HttpServerResponse.raw(new Response(null, { status: 204 })) : runtimeFailure(ready.failure)
            }
            if (url.pathname === "/internal/stop" && request.method === "POST") {
              const body = yield* Effect.promise(() => request.json() as Promise<{ sandboxId: string; operationId: string }>)
              if (typeof body.sandboxId !== "string" || typeof body.operationId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(body.operationId)) return HttpServerResponse.raw(Response.json({ error: "invalid_stop_request" }, { status: 400 }))
              yield* state.storage.put("terminal-stopped", true)
              const receipt = yield* serialStartup(runCloudflareStop(state.id.toString(), (state.raw as unknown as { storage: ObjectDatabase.Storage }).storage, stopJournal, body.sandboxId, body.operationId, stopHostedRuntime({
                sandboxId: body.sandboxId, operationId: body.operationId, container: box,
                journal: stopJournal,
                quiesce: terminal.stop(),
                certifyLiveStart: settleHostedLiveStart(stopJournal, body.sandboxId),
                certifyAbsentStart: Effect.gen(function* () {
                  const boundary = yield* state.storage.get("terminal-storage-boundary")
                  yield* requireSettledHostedAbsence(
                    stopJournal,
                    body.sandboxId,
                    (boundary !== undefined && boundary !== null) ||
                      lifecycleGet("pristine") !== null || activityMarked,
                  )
                }),
                missingCheckpoint: Effect.gen(function* () {
                  const boundary = yield* state.storage.get("terminal-storage-boundary")
                  return (boundary !== undefined && boundary !== null) || lifecycleGet("pristine") !== null || activityMarked || lifecycleGet("runtime-start-intent") !== null
                }),
                checkpoint: running => Effect.gen(function* () {
                  const pristine = lifecycleGet("pristine")
                  const boundary = yield* state.storage.get("terminal-storage-boundary")
                  const bound = typeof boundary === "string" ? yield* Effect.try({ try: () => JSON.parse(boundary) as { repoIds?: unknown }, catch: () => unavailable("stop_bound_parse", "Storage checkpoint is unavailable. This attempt did not signal Stop; Retry Stop.") }) : undefined
                  let storageGeneration: number | undefined
                  if (bound && Array.isArray(bound.repoIds) && bound.repoIds.length !== 0) {
                    const binding = executionDescriptor(bound)
                    const checkpointFailure = (stage = "native_transport") => unavailable("stop_" + stage, "Repository checkpoint is not confirmed. Stop was not signaled; Retry Stop.")
                    if (!running || !binding || binding.sandboxId !== body.sandboxId) return yield* Effect.fail(checkpointFailure("bound_identity"))
                    // The native flush returns only after the Hub CAS and scoped WAL
                    // persistence. Verify the resulting generation independently;
                    // the following rootfs snapshot also retains local WAL/spill.
                    const session = yield* ContainerSession.make(box, { id: state.id.toString(), workdir: "/workspace", user: "1000:1000", env: {} })
                    const native = yield* Effect.scoped(Effect.gen(function* () {
                      const process = yield* session.spawn(`curl -fsS --max-time ${stopBudget.nativeMetadataSeconds} http://127.0.0.1:7781/ctl/stats || exit 71; printf "\\n" && curl -fsS --max-time ${stopBudget.nativeFlushSeconds} -X POST http://127.0.0.1:7781/ctl/flush || exit 72; printf "\\n" && curl -fsS --max-time ${stopBudget.nativeMetadataSeconds} "http://127.0.0.1:7781/ctl/status/$SFS_STOP_REPO" || exit 73`, { env: { SFS_STOP_REPO: binding.repoIds[0]! } })
                      const [stdout, , code] = yield* Effect.all([collectBoundedText(process.stdout), Stream.runDrain(process.stderr), process.exitCode], { concurrency: "unbounded" })
                      if (code !== 0) return yield* Effect.fail(checkpointFailure(code === 71 ? "native_stats" : code === 72 ? "native_flush" : code === 73 ? "native_mount" : "native_exec"))
                      return yield* Effect.try({ try: () => stdout.trim().split("\n").map(line => JSON.parse(line)), catch: () => checkpointFailure("native_parse") })
                    })).pipe(Effect.timeout(stopBudget.nativeMs), Effect.mapError(error => error instanceof HubTransportError ? error : checkpointFailure("native_transport")))
                    const response = yield* ownFor(binding).fetch(HttpServerRequest.fromWeb(new Request("http://hub/v1/sandboxes/" + encodeURIComponent(binding.sandboxId)))).pipe(Effect.mapError(() => checkpointFailure("hub_get")))
                    const web = HttpServerResponse.toWeb(response)
                    if (!web.ok) return yield* Effect.fail(checkpointFailure("hub_status"))
                    const remote = yield* Effect.tryPromise({ try: () => web.json() as Promise<{ sandboxId: string; generation: number; mounts: Array<{ repoId: string; baseCommitId: string }> }>, catch: () => checkpointFailure("hub_parse") })
                    storageGeneration = verifiedSfsGeneration(native, remote, binding.sandboxId, binding.repoIds[0]!)
                    if (storageGeneration === undefined) return yield* Effect.fail(checkpointFailure("hub_match"))
                  }
                  if (running) {
                    const image = yield* box.inspect().pipe(Effect.mapError(() => unavailable("stop_image_identity", "Running image identity is unavailable. This attempt did not signal Stop; Retry Stop.")))
                    if (!image || typeof image.image !== "string" || image.image.length === 0) return yield* Effect.fail(unavailable("stop_image_identity", "Running image identity is unavailable. This attempt did not signal Stop; Retry Stop."))
                    const snapshot = yield* box.snapshotContainer({ name: "stop-" + crypto.randomUUID() }).pipe(Effect.timeout(stopBudget.snapshotMs), Effect.mapError(() => unavailable("stop_snapshot", "Workspace snapshot is not confirmed. This attempt did not signal Stop; Retry Stop.")))
                    if (typeof snapshot.id !== "string" || snapshot.id.length === 0 || snapshot.id.length > 512 || !Number.isSafeInteger(snapshot.size) || snapshot.size < 0) return yield* Effect.fail(unavailable("stop_snapshot", "Workspace snapshot is not confirmed. This attempt did not signal Stop; Retry Stop."))
                    return { kind: "snapshot" as const, id: snapshot.id, image: image.image, size: snapshot.size, ...(storageGeneration === undefined ? {} : { storageGeneration }) }
                  }
                  // The storage boundary is durably written before every possible wake.
                  // Its absence plus no activity is evidence of never-started state;
                  // a disappeared previously started guest is never called pristine.
                  if ((boundary !== undefined && boundary !== null) || pristine !== null || activityMarked || lifecycleGet("runtime-start-intent") !== null) return yield* Effect.fail(unavailable("stop_checkpoint_missing", "Compute is unavailable and its draft checkpoint is not confirmed. Recovery is required."))
                  return { kind: "pristine" as const, id: "pristine:" + body.operationId }
                }),
              }))).pipe(Effect.result)
              return receipt._tag === "Success" ? HttpServerResponse.raw(Response.json(receipt.success)) : runtimeFailure(receipt.failure)
            }
            if (url.pathname === "/internal/ws") {
              const sbHeader = request.headers.get("x-smithers-sandbox")
              const userHeader = request.headers.get("x-smithers-user")
              const executionHeader = request.headers.get("x-smithers-execution")
              if (!sbHeader || !userHeader || !executionHeader) {
                return HttpServerResponse.raw(
                  new Response(JSON.stringify({ error: "bad_request", message: "Missing sandbox headers" }), {
                    status: 400,
                    headers: { "content-type": "application/json", "x-smithers-request-id": requestId },
                  }),
                )
              }
              const sandbox = JSON.parse(sbHeader) as Sandbox
              const running = yield* requireRunningSandbox(sandbox).pipe(Effect.result)
              if (running._tag === "Failure") return runtimeFailure(running.failure)
              const user = JSON.parse(userHeader) as User
              const label = sandbox.repo
                ? `${sandbox.repo.org}/${sandbox.repo.repo}:${sandbox.branch}`
                : sandbox.id
              const execution: unknown = JSON.parse(executionHeader)
              if (!ensureInit(sandbox, execution, label)) return HttpServerResponse.raw(
                Response.json({ error: "sandbox_execution_identity_mismatch" }, { status: 403 }),
              )
              if (!(yield* prepareStorageBoundary())) return HttpServerResponse.raw(
                Response.json({ error: "legacy_storage_session_requires_migration", message: "Legacy storage session needs migration before execution." }, { status: 409 }),
              )

              const ready = yield* prepareInteractive().pipe(Effect.result)
              if (ready._tag === "Failure") return runtimeFailure(ready.failure)
              const Pair = (globalThis as unknown as { WebSocketPair: new () => { 0: Cloudflare.RawWebSocket; 1: Cloudflare.RawWebSocket } }).WebSocketPair
              const pair = new Pair()
              pair[1].accept()
              const clientId = crypto.randomUUID()
              yield* Effect.forkIn(terminal.attach(clientId, user, sandbox, pair[1]), terminalScope)
              const response = HttpServerResponse.raw(new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit))

              logStructured("info", "sh_box.ws_attached", {
                requestId,
                outcome: "attached",
              })
              return response
            }

            if (url.pathname === "/internal/exec" && request.method === "POST") {
              const body = yield* Effect.promise(
                () =>
                  request.json() as Promise<{
                    sandboxId: string
                    sandbox: Sandbox
                    execution: SandboxExecutionDescriptor
                    command: string
                    label?: string
                  }>,
              )
              if (body.sandbox) {
                const running = yield* requireRunningSandbox(body.sandbox).pipe(Effect.result)
                if (running._tag === "Failure") return runtimeFailure(running.failure)
              }
              if (!body.sandbox || body.sandbox.id !== body.sandboxId || !ensureInit(body.sandbox, body.execution, body.label ?? body.sandboxId)) {
                return HttpServerResponse.raw(Response.json({ error: "sandbox_execution_identity_mismatch" }, { status: 403 }))
              }
              if (!(yield* prepareStorageBoundary())) return HttpServerResponse.raw(Response.json({
                error: "legacy_storage_session_requires_migration", message: "Legacy storage session needs migration before execution.",
              }, { status: 409 }))
              markActivity()
              const resp = yield* runInContainer(body.command).pipe(Effect.result)
              if (resp._tag === "Failure") return runtimeFailure(resp.failure)
              return HttpServerResponse.raw(
                new Response(JSON.stringify(resp.success), {
                  headers: {
                    "content-type": "application/json",
                    "x-smithers-request-id": requestId,
                  },
                }),
              )
            }

            if (url.pathname === "/internal/screen") {
              const sandboxHeader = request.headers.get("x-smithers-sandbox")
              const executionHeader = request.headers.get("x-smithers-execution")
              if (!sandboxHeader || !executionHeader) return HttpServerResponse.raw(Response.json({ error: "sandbox_execution_identity_missing" }, { status: 403 }))
              const sandbox = JSON.parse(sandboxHeader) as Sandbox
              const running = yield* requireRunningSandbox(sandbox).pipe(Effect.result)
              if (running._tag === "Failure") return runtimeFailure(running.failure)
              if (!ensureInit(sandbox, JSON.parse(executionHeader), "")) return HttpServerResponse.raw(Response.json({ error: "sandbox_execution_identity_mismatch" }, { status: 403 }))
              const screen = yield* runInContainer("zmux --no-spawn screen " + terminalName + " --format plain").pipe(Effect.result)
              if (screen._tag === "Failure") return runtimeFailure(screen.failure)
              if (screen.success.exitCode !== 0) return runtimeFailure(unavailable("terminal_screen_unavailable", "Terminal screen is unavailable. Open the terminal first."))
              return HttpServerResponse.raw(new Response(screen.success.output, { headers: { "x-smithers-request-id": requestId, "cache-control": "no-store" } }))
            }

            if (url.pathname === "/internal/send" && request.method === "POST") {
              const body = yield* Effect.promise(
                () => request.json() as Promise<{ sandboxId: string; data: string; user?: User }>,
              )
              const sent = body.sandboxId === sandboxId && body.user !== undefined && terminal.send(body.user.id, body.data)
              return HttpServerResponse.raw(new Response(sent ? "ok" : "Terminal driver required.", {
                status: sent ? 200 : 409, headers: { "x-smithers-request-id": requestId },
              }))
            }

            return HttpServerResponse.raw(
              new Response("Not found", {
                status: 404,
                headers: { "x-smithers-request-id": requestId },
              }),
            )
          }).pipe(
            Effect.catchCause(() =>
              Effect.succeed(
                HttpServerResponse.raw(Response.json({ error: "terminal_request_failed", message: "Terminal request failed." }, { status: 500, headers: { "x-smithers-request-id": requestId } })),
              ),
            ),
          )
        }),

      }
    })
  }),
) { }

interface ShHubObjectShape {
  readonly alarm: () => Effect.Effect<void, never, RuntimeContext>
  readonly fetch: Effect.Effect<
    HttpServerResponse.HttpServerResponse,
    never,
    HttpServerRequest.HttpServerRequest | RuntimeContext
  >
}

/**
 * Singleton SQLite + R2 Hub Durable Object:
 * - Persists `smithers.sh` sandboxes, stacked changesets, and daily user quotas in DO SQLite.
 * - Runs Layer 1 CitC Hub (`@smithers/hub`) over raw DO SQLite (`citc_kv` with atomic CAS) +
 *   Cloudflare R2 (`ShBlobs`) for immutable SHA-256 blobs, SFS1 manifests, sandbox overlays,
 *   3-way stack rebases, and Smithers `pnpm`/`bun` package stores.
 */
export class ShHubObject extends Cloudflare.DurableObject<ShHubObject, ShHubObjectShape>()(
  "ShHubObject",
) { }

export const shHubObjectLive = ShHubObject.make(
  Effect.gen(function* () {
    const state = yield* Cloudflare.DurableObjectState
    const sandboxes = yield* ShBoxObject
    const blobsBinding = yield* Cloudflare.R2.ReadWriteBucket(ShBlobs)
    const workerEnv = yield* Cloudflare.WorkerEnvironment

    return Effect.gen(function* () {
      // Alchemy's `state.storage.sql` is an Effect wrapper; `.raw` is Cloudflare's synchronous `SqlStorage`.
      const rawSql =
        (state.storage.sql as unknown as { raw?: DoSqlStorage }).raw ??
        (state as unknown as { raw?: { storage?: { sql?: DoSqlStorage } } }).raw?.storage?.sql
      if (!rawSql) {
        throw new Error("ShHubObject: Durable Object raw SQLite storage is unavailable")
      }
      const env = workerEnv as unknown as Readonly<Record<string, unknown>>
      const admission = repositoryAdmission(
        typeof env["SH_PUBLIC_APPROVED_REPOSITORIES"] === "string" ? env["SH_PUBLIC_APPROVED_REPOSITORIES"] : "",
        new Set(typeof env["SH_REPOSITORY_PROVISIONERS"] === "string" ? env["SH_REPOSITORY_PROVISIONERS"].split(",").map((s) => s.trim()).filter(Boolean) : []),
        operatorAddedRepository(rawSql),
      )
      const citcSql = makeDoSqlExecutor(rawSql)
      const r2Raw = (yield* blobsBinding.raw) as unknown as R2BucketBinding
      const citcLayer = HubLive.pipe(Layer.provideMerge(Layer.mergeAll(ObjectStoreR2(r2Raw), MetadataStoreSql(citcSql))))
      const rawStorage = (state.raw as unknown as { storage: ObjectDatabase.Storage & { transactionSync<A>(body: () => A): A } }).storage
      const store = makeDurableObjectHubStore(rawSql, (body) => rawStorage.transactionSync(body))
      const storageCallbacks = yield* changesetStorageCallbacks(admission).pipe(Effect.provide(citcLayer))
      const sourceReader = yield* PublicSource.make().pipe(Effect.provide(FetchHttpClient.layer), Effect.orDie)
      const source = yield* repositorySources(store.journal, admission, sourceReader).pipe(Effect.provide(citcLayer))
      const sources = source.connect(yield* makeCloudflareRepositorySourceOperations(
        state.id.toString(), rawStorage, store.journal, source.callbacks,
      ))
      const hub = new HubCore({
        store, admission, changesetStorage: storageCallbacks,
        authorizeRecoveryRead: (user, sandbox) => authorizeCitcSandboxRead(user.login, sandbox, admission).pipe(Effect.provide(citcLayer)),
        prepareRepository: (user, org, repo) => sources.checkOpen(org, repo).pipe(Effect.andThen(prepareCitcRepository(user.login, org, repo, admission)), Effect.provide(citcLayer)),
        prepareFork: (user, source, fork) => forkCitcSandbox(user.login, source.id, fork, admission).pipe(Effect.provide(citcLayer)),
      })
      hub.setChangesetOperations(yield* makeCloudflareChangesetOperations(
        state.id.toString(), rawStorage, store.journal,
        { ...storageCallbacks, finalize: (input, receipt) => hub.finalizeChangesetMerge(input, receipt) },
      ))

      const stopBox = (sandboxId: string, operationId: string, requestId: string) => Effect.gen(function* () {
        const response = yield* sandboxes.getByName(sandboxId).fetch(HttpServerRequest.fromWeb(
          new Request("http://sandbox/internal/stop", { method: "POST", headers: { "x-smithers-request-id": requestId,"content-type":"application/json" },body:JSON.stringify({sandboxId,operationId}) }),
        )).pipe(Effect.timeout(stopBudget.requestMs),Effect.mapError(() => new HubTransportError({ status: 503, code: "terminal_stop_failed", message: "Stop is not confirmed. Retry Stop." })))
        const web=HttpServerResponse.toWeb(response)
        if (!web.ok) {
          const payload = yield* Effect.tryPromise({ try: () => web.json() as Promise<unknown>, catch: () => undefined }).pipe(Effect.orElseSucceed(() => undefined))
          const raw = payload && typeof payload === "object" ? payload as { error?: unknown; code?: unknown } : undefined
          const candidate = typeof raw?.code === "string" ? raw.code : raw?.error
          const code = typeof candidate === "string" && /^stop_[a-z_]{1,56}$/.test(candidate) ? candidate : "terminal_stop_failed"
          return yield* Effect.fail(new HubTransportError({ status: 503, code, message: "Stop is not confirmed. Retry Stop; compute state and checkpoint recovery will be checked." }))
        }
        const receipt:unknown=yield* Effect.promise(()=>web.json())
        if(!validStopOutcome(receipt,sandboxId,operationId))return yield* Effect.fail(new HubTransportError({status:503,code:"stop_receipt_invalid",message:"Stop is not confirmed. Retry Stop."}))
        return receipt
      })
      const cache = workspaceCache(rawSql, r2Raw)
      const alarms = rawStorage as unknown as { getAlarm(): Promise<number | null>; setAlarm(time: number): Promise<void> }
      const gifts = cloudGifts(rawSql, env["CLOUD_CI_GIFT"], admission, body => rawStorage.transactionSync(body))
      const cloud = cloudSessions({
        sales: env["SH_CLOUD_SALES"],
        gifts,
        sql: rawSql, hub, auth: workerAuthConfig(env), now: Date.now,
        secret: typeof env["CLOUD_LEASE_KEY"] === "string" ? env["CLOUD_LEASE_KEY"] : "",
        schedule: async time => {
          const due = await alarms.getAlarm()
          if (!due || due <= Date.now() || due > time) await alarms.setAlarm(time)
        },
        stop: (id, operation) => stopBox(id, operation, crypto.randomUUID()),
        prepare: (sandbox, user) => Effect.gen(function* () {
          yield* ensureCitcSandbox(user.login, sandbox, admission).pipe(Effect.provide(citcLayer))
          const execution = yield* resolveSandboxExecution(sandbox, admission).pipe(Effect.provide(citcLayer))
          const res = yield* sandboxes.getByName(sandbox.id).fetch(HttpServerRequest.fromWeb(
            new Request("http://sandbox/internal/prepare", { method: "POST", body: JSON.stringify({ sandbox, execution }) }),
          ))
          if (res.status !== 204) return yield* Effect.fail(new Error("Workspace unavailable"))
        }),
      })
      const check = agentCi({
        ...(gifts ? { giftFunding: gifts.funding, onGiftCheckPassed: gifts.recordLocalAgentCheck } : {}),
        sql: rawSql, plans: env["CLOUD_CI_TEAMS"], now: Date.now, active: cloud.active,
        transaction: body => rawStorage.transactionSync(body),
        background: work => (state.raw as unknown as { waitUntil(promise: Promise<void>): void }).waitUntil(work),
      })
      let workerdSandboxPromise: Promise<SandboxRuntime.Sandbox> | undefined
      const workerdSandbox: SandboxRuntime.Sandbox = SandboxRuntime.make({
        engineId: "quickjs@0.32.0",
        capabilities: { calls: true, memoryBytes: true, steps: true, timeMs: true },
        openRealm: (options) =>
          Effect.gen(function* () {
            if (workerdSandboxPromise === undefined) {
              const pending = Effect.runPromise(
                Effect.gen(function* () {
                  return yield* SandboxRuntime.Sandbox
                }).pipe(
                  Effect.provide(QuickJSSandbox.layerWithVariant.pipe(Layer.provide(QuickJSWorkerd.variant))),
                ),
              )
              workerdSandboxPromise = pending
              void pending.catch(() => {
                workerdSandboxPromise = undefined
              })
            }
            const real = yield* Effect.tryPromise({
              try: () => workerdSandboxPromise!,
              catch: (cause) =>
                cause instanceof SandboxRuntime.SandboxError
                  ? cause
                  : new SandboxRuntime.SandboxError({
                      code: "runtime_failed",
                      message: "QuickJS WebAssembly sandbox could not be initialized",
                      cause,
                    }),
            })
            if (!real.openRealm) {
              return yield* new SandboxRuntime.SandboxError({
                code: "unavailable",
                message: "QuickJS realm is unavailable",
              })
            }
            return yield* real.openRealm(options)
          }),
      })
      return {
        alarm: cloud.sweep,
        fetch: Effect.gen(function* () {
          const httpReq = yield* HttpServerRequest.HttpServerRequest
          const request = httpReq.source as Request
          const url = new URL(request.url)
          const requestId = requestIdOf(request)
          const started = Date.now()

          return yield* Effect.gen(function* () {
            const env = workerEnv as unknown as Readonly<Record<string, unknown>>
            const auth = workerAuthConfig(env)
            if (url.pathname.startsWith("/api/billing/") || url.pathname === "/api/cloud" ||
                url.pathname === redeemGiftPath || url.pathname === giftForkPath || url.pathname === giftActivatePath) {
              return HttpServerResponse.raw(yield* cloud.route(request))
            }
            if (url.pathname === "/api/ci/run" && request.method === "GET") {
              const actor = yield* authenticateRequest(request, auth)
              const box = url.searchParams.get("sandboxId") ?? ""
              if (!actor || !paidBox(box) || cloud.active(box)?.owner.id !== actor.id) {
                return HttpServerResponse.raw(new Response(null, { status: actor ? 403 : 401, headers: { "cache-control": "no-store" } }))
              }
              return HttpServerResponse.raw(check.views.read(box, url.searchParams.get("requestId")))
            }
            const progressRun = url.pathname.match(/^\/internal\/ci-progress\/([a-f0-9]{64})$/)
            if (progressRun) {
              const box = request.headers.get("x-sh-box") ?? ""
              if (!cloud.active(box)) return HttpServerResponse.raw(new Response(null, { status: 403 }))
              return HttpServerResponse.raw(yield* Effect.promise(() => check.views.upload(box, progressRun[1]!, request)))
            }
            if (url.pathname.startsWith("/internal/cache/")) {
              const id = request.headers.get("x-sh-box") ?? ""
              const reservation = cloud.active(id)
              if (!reservation) return HttpServerResponse.raw(new Response(null, { status: 403 }))
              const target = new URL(request.url)
              target.pathname = target.pathname.slice("/internal/cache".length)
              const tenant = JSON.stringify([reservation.owner.id, reservation.source])
              const headers = new Headers(request.headers)
              headers.set("authorization", "Bearer " + reservation.lease)
              const input = new Request(target, new Request(request, { headers }))
              return HttpServerResponse.raw(yield* Effect.promise(() =>
                cache(digest(tenant), tenant, digest(reservation.lease), input)))
            }
            const requireTerminalAccess = (sandboxId: string) => Effect.gen(function* () {
              const user = yield* authenticateRequest(request, auth)
              if (!user) return yield* Effect.fail(new UnauthorizedError({ message: "Sign in to use sandboxes." }))
              if (paidBox(sandboxId) && cloud.active(sandboxId)?.owner.id !== user.id) return yield* Effect.fail(
                new HubTransportError({ status: 409, message: "Cloud session is not running." }))
              const sandbox = yield* hub.getSandboxForUser(user, sandboxId, false)
              yield* requireRunningSandbox(sandbox)
              yield* ensureCitcSandbox(user.login, sandbox, admission).pipe(Effect.provide(citcLayer))
              const execution = yield* resolveSandboxExecution(sandbox, admission).pipe(Effect.provide(citcLayer))
              yield* hub.recordComputeActivity(sandboxId)
              return { sandbox: { ...sandbox, ownerLogin: execution.actor }, execution }
            })

            if (url.pathname.startsWith("/internal/citc/blobs/") && request.method.toUpperCase() === "POST") {
              const bodyRes = yield* Effect.tryPromise({
                try: () => request.json() as Promise<Record<string, unknown>>,
                catch: () => new HubTransportError({ status: 400, message: "Invalid CitC blob metadata payload." }),
              }).pipe(Effect.result)
              if (bodyRes._tag === "Failure") {
                return HttpServerResponse.raw(Response.json({ error: bodyRes.failure.message, tag: "HubInvalidInputError" }, { status: 400 }))
              }
              const data = bodyRes.success
              const actor = typeof data["actor"] === "string" ? data["actor"] : ""
              const sandboxScope = typeof data["sandboxScope"] === "string" ? data["sandboxScope"] : undefined
              const allowedRepos = Array.isArray(data["allowedRepos"])
                ? data["allowedRepos"].filter((v): v is string => typeof v === "string")
                : undefined
              const rpcRes = yield* Effect.gen(function* () {
                const rawHub = yield* Hub
                const admitted = admittedCitcHub(rawHub, admission)
                if (url.pathname === "/internal/citc/blobs/authorize-put") {
                  if (admitted.checkBlobPutAccess) {
                    yield* admitted.checkBlobPutAccess(actor, sandboxScope)
                  }
                  return { status: 200 as const, body: { ok: true } }
                }
                if (url.pathname === "/internal/citc/blobs/authorize-read") {
                  if (!Array.isArray(data["sha256s"]) || !data["sha256s"].every((v) => typeof v === "string")) {
                    return { status: 400 as const, body: { error: "sha256s array is required", tag: "HubInvalidInputError" } }
                  }
                  const sha256s = data["sha256s"] as ReadonlyArray<string>
                  for (const h of sha256s) {
                    if (admitted.checkBlobReadAccess) {
                      yield* admitted.checkBlobReadAccess(actor, h, allowedRepos, sandboxScope)
                    }
                  }
                  return { status: 200 as const, body: { ok: true } }
                }
                if (url.pathname === "/internal/citc/blobs/commit-put") {
                  const sha256 = typeof data["sha256"] === "string" ? data["sha256"] : ""
                  const gitOid = typeof data["gitOid"] === "string" ? data["gitOid"] : ""
                  const byteLength = typeof data["byteLength"] === "number" ? data["byteLength"] : -1
                  if (admitted.recordVerifiedBlob) {
                    yield* admitted.recordVerifiedBlob(actor, {
                      sha256,
                      gitOid,
                      byteLength,
                      ...(sandboxScope !== undefined ? { sandboxScope } : {}),
                    })
                  }
                  return { status: 200 as const, body: { ok: true } }
                }
                return { status: 404 as const, body: { error: "not found" } }
              }).pipe(Effect.provide(citcLayer), Effect.result)
              if (rpcRes._tag === "Failure") {
                const err = rpcRes.failure
                const status = citcErrorToStatus(err)
                return HttpServerResponse.raw(
                  Response.json({ error: err.message, tag: err._tag }, { status, headers: { "cache-control": "no-store" } }),
                )
              }
              return HttpServerResponse.raw(
                Response.json(rpcRes.success.body, { status: rpcRes.success.status, headers: { "cache-control": "no-store" } }),
              )
            }

            // Service-only path: the public site forwards only /api/* and /auth/*.
            const executionMatch = url.pathname.match(/^\/internal\/sandbox-execution\/([^/]+)$/)
            if (executionMatch && request.method === "GET") {
              let targetId: string
              try { targetId = decodeURIComponent(executionMatch[1]!) } catch {
                return HttpServerResponse.raw(Response.json({ error: "bad_request" }, { status: 400, headers: { "cache-control": "no-store" } }))
              }
              const resolved = yield* Effect.result(requireTerminalAccess(targetId))
              return HttpServerResponse.raw(resolved._tag === "Success"
                ? Response.json(resolved.success, { headers: { "cache-control": "no-store" } })
                : Response.json({ error: "sandbox_execution_unavailable" }, {
                  status: resolved.failure._tag === "HubTransportError" ? resolved.failure.status ?? 503
                    : resolved.failure._tag === "UnauthorizedError" ? 401
                      : resolved.failure._tag === "SandboxNotFoundError" ? 404 : 403,
                  headers: { "cache-control": "no-store" },
                }))
            }

            const terminal: SandboxTerminalBridge = {
              ci: (sandboxId, attempt) => Effect.gen(function* () {
                const { sandbox, execution } = yield* requireTerminalAccess(sandboxId)
                const actor = yield* authenticateRequest(request, auth)
                if (!actor || !paidBox(sandboxId) || execution.repoIds.length !== 1) {
                  return yield* Effect.fail(new Error("CI needs a funded fork with one mounted repository."))
                }
                yield* requireDriveSandbox(actor, sandbox)
                const revision = () => Effect.gen(function* () {
                  const storage = yield* Hub
                  return (yield* storage.getSandbox(execution.actor, sandboxId, execution.repoIds)).generation
                }).pipe(Effect.provide(citcLayer), Effect.mapError(() => new Error("Workspace revision unavailable.")))
                return yield* check(sandboxId, attempt, actor.id, execution.repoIds[0]!, revision,
                  command => terminal.exec(sandboxId, command))
              }),
              stop: (id, operation) => cloud.stopAfterRequest(id, stopBox(id, operation, requestId)),
              exec: (sandboxId, command) =>
                Effect.gen(function* () {
                  const { sandbox: sb, execution } = yield* requireTerminalAccess(sandboxId)
                  const stub = sandboxes.getByName(sandboxId)
                  const httpRes = yield* stub
                    .fetch(
                      HttpServerRequest.fromWeb(
                        new Request("http://sandbox/internal/exec", {
                          method: "POST",
                          headers: {
                            "content-type": "application/json",
                            "x-smithers-request-id": requestId,
                          },
                          body: JSON.stringify({
                            sandboxId,
                            sandbox: sb,
                            execution,
                            command,
                            actor: sb.ownerLogin,
                          }),
                        }),
                      ),
                    )
                    .pipe(Effect.mapError((e) => new Error(String(e))))
                  const res = HttpServerResponse.toWeb(httpRes)
                  if (!res.ok) {
                    const body = yield* Effect.promise(() => res.json().catch(() => ({})) as Promise<{ error?: unknown }>)
                    const legacy = body.error === "legacy_storage_session_requires_migration"
                    return yield* Effect.fail(new HubTransportError({
                      status: res.status,
                      code: legacy ? "legacy_storage_session_requires_migration" : "sandbox_execution_failed",
                      message: legacy ? "Legacy storage session needs migration before execution." : "Sandbox execution failed.",
                    }))
                  }
                  return yield* Effect.tryPromise({
                    try: () => res.json() as Promise<SandboxExecResponse>,
                    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
                  })
                }),
              screen: (sandboxId) =>
                Effect.gen(function* () {
                  const { sandbox, execution } = yield* requireTerminalAccess(sandboxId)
                  const stub = sandboxes.getByName(sandboxId)
                  const httpRes = yield* stub
                    .fetch(
                      HttpServerRequest.fromWeb(
                        new Request(
                          `http://sandbox/internal/screen?id=${encodeURIComponent(sandboxId)}`,
                          { headers: { "x-smithers-request-id": requestId, "x-smithers-sandbox": JSON.stringify(sandbox), "x-smithers-execution": JSON.stringify(execution) } },
                        ),
                      ),
                    )
                    .pipe(Effect.mapError((e) => new Error(String(e))))
                  const res = HttpServerResponse.toWeb(httpRes)
                  if (!res.ok) return yield* Effect.fail(new HubTransportError({ status: res.status, code: "terminal_screen_unavailable", message: "Terminal screen is unavailable." }))
                  return yield* Effect.tryPromise({
                    try: () => res.text(),
                    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
                  })
                }),
              send: (sandboxId, data) =>
                Effect.gen(function* () {
                  yield* requireTerminalAccess(sandboxId)
                  const sender = yield* authenticateRequest(request, auth)
                  const stub = sandboxes.getByName(sandboxId)
                  const httpRes = yield* stub
                    .fetch(
                      HttpServerRequest.fromWeb(
                        new Request("http://sandbox/internal/send", {
                          method: "POST",
                          headers: {
                            "content-type": "application/json",
                            "x-smithers-request-id": requestId,
                          },
                          body: JSON.stringify({ sandboxId, data, user: sender }),
                        }),
                      ),
                    )
                    .pipe(Effect.mapError((e) => new Error(String(e))))
                  const res = HttpServerResponse.toWeb(httpRes)
                  if (!res.ok) return yield* Effect.fail(new HubTransportError({ status: res.status, code: "terminal_driver_required", message: "Claim the terminal driver before sending input." }))
                }),
            }

            const webRes = yield* handleRequest(request, {
              hub, sources,
              auth,
              terminal,
              citc: {
                handleHttp: (req, verifiedActor, options) =>
                  handleCitcHubHttp(req, {
                    sessionSecret: auth.sessionSecret,
                    admission,
                    ...(verifiedActor ? { verifiedActor } : {}),
                    ...(options?.personAction ? { personAction: true as const } : {}),
                    storageBackend: "r2+do-sqlite",
                  }).pipe(Effect.provide(citcLayer)),
                ensureSandbox: (actorLogin, sb) =>
                  ensureCitcSandbox(actorLogin, sb, admission).pipe(Effect.provide(citcLayer)),
                forkSandbox: (actorLogin, sourceSandboxId, newSb) =>
                  forkCitcSandbox(actorLogin, sourceSandboxId, newSb, admission).pipe(
                    Effect.provide(citcLayer),
                  ),
              },
              ws: {
                upgrade: (req, sandboxId, user) =>
                  Effect.gen(function* () {
                    if (paidBox(sandboxId) && cloud.active(sandboxId)?.owner.id !== user.id) return new Response(null, { status: 409 })
                    const sb = yield* hub.getSandboxForUser(user, sandboxId, false).pipe(Effect.orDie)
                    const execution = yield* resolveSandboxExecution(sb, admission).pipe(Effect.provide(citcLayer), Effect.orDie)
                    const stub = sandboxes.getByName(sandboxId)
                    const headers = new Headers(req.headers)
                    headers.set("x-smithers-sandbox", JSON.stringify({ ...sb, ownerLogin: execution.actor }))
                    headers.set("x-smithers-execution", JSON.stringify(execution))
                    headers.set("x-smithers-user", JSON.stringify(user))
                    headers.set("x-smithers-request-id", requestId)
                    const httpRes = yield* stub
                      .fetch(
                        HttpServerRequest.fromWeb(
                          new Request("http://sandbox/internal/ws", { method: "GET", headers }),
                        ),
                      )
                      .pipe(Effect.orDie)
                    return HttpServerResponse.toWeb(httpRes)
                  }),
              },
            }).pipe(Effect.provideService(SandboxRuntime.Sandbox, workerdSandbox))

            logStructured(webRes.status >= 500 ? "error" : "info", "sh_hub.request", {
              requestId,
              method: requestMethod(request.method),
              route: requestRoute(url.pathname),
              status: webRes.status,
              durationMs: Date.now() - started,
            })

            if (webRes.status === 101) {
              return HttpServerResponse.raw(webRes)
            }
            const headers = new Headers(webRes.headers)
            headers.set("x-smithers-request-id", requestId)
            return HttpServerResponse.raw(
              new Response(webRes.body, {
                status: webRes.status,
                statusText: webRes.statusText,
                headers,
              }),
            )
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.succeed(
                internalErrorResponse("sh_hub", requestId, request.method, url.pathname, cause),
              ),
            ),
            Effect.tap(res => Effect.sync(() => logRequestOutcome("sh_hub", request, responseStatus(res), started, false, requestId))),
          )
        }),
      }
    })
  }),
)

export const shApiProps = {
  main: "worker/ShApi.ts",
  build: shWorkerBuild,
  compatibility: { date: "2026-10-01", flags: ["nodejs_compat", "enable_request_signal"] },
  workersDev: { enabled: false, previewsEnabled: false },
  observability: {
    enabled: true,
    logs: { enabled: true, invocationLogs: true, persist: true },
    traces: { enabled: true, persist: true },
  },
}

export default class ShApi extends Cloudflare.Worker<ShApi>()(
  "ShApi",
  shApiProps,
  Effect.gen(function* () {
    const self = yield* Cloudflare.Worker
    const development = yield* Effect.serviceOption(DevelopmentLogin)
    yield* Output.named(Output.literal(Option.isSome(development) && development.value.enabled ? "true" : "false"), "AUTH_DEV_MODE")
    const hosting = yield* Effect.serviceOption(PublicRepositoryHosting)
    yield* Output.named(Output.literal(Option.isSome(hosting) ? hosting.value.slugs : ""), "SH_PUBLIC_APPROVED_REPOSITORIES")
    yield* Output.named(Output.literal(Option.isSome(hosting) ? hosting.value.provisioners : ""), "SH_REPOSITORY_PROVISIONERS")
    const sales = yield* Effect.serviceOption(CloudSales)
    yield* Output.named(Output.literal(Option.isSome(sales) ? sales.value.policy : "waitlist"), "SH_CLOUD_SALES")
    yield* Config.option(Config.Redacted("CLOUD_LEASE_KEY")).pipe(Effect.orDie)
    yield* Config.option(Config.Redacted("CLOUD_CI_GIFT")).pipe(Effect.orDie)
    yield* Config.option(Config.Redacted("CLOUD_CI_TEAMS")).pipe(Effect.orDie)
    const secret = yield* Effect.serviceOption(SessionSecret)
    if (Option.isSome(secret)) {
      yield* Output.named(secret.value.value, "SESSION_SECRET")
    }
    const chatApi = yield* Effect.serviceOption(ChatApiService)
    if (Option.isSome(chatApi)) {
      yield* self.bind`CHAT_API`({
        bindings: [{ type: "service", name: "CHAT_API", service: chatApi.value.service }],
      })
    }

    const hubNamespace = yield* ShHubObject
    const sandboxNamespace = yield* ShBoxObject
    const workerEnv = yield* Cloudflare.WorkerEnvironment

    const hubBlobRpc = (rpcPath: string, payload: unknown, requestId: string): Effect.Effect<Response> =>
      hubNamespace
        .getByName("hub")
        .fetch(
          HttpServerRequest.fromWeb(
            new Request(`https://hub/internal/citc/blobs/${rpcPath}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-smithers-request-id": requestId,
              },
              body: JSON.stringify(payload),
            }),
          ),
        )
        .pipe(Effect.map(HttpServerResponse.toWeb), Effect.orDie)

    const attachRequestId = (res: Response, requestId: string): HttpServerResponse.HttpServerResponse => {
      const headers = new Headers(res.headers)
      headers.set("x-smithers-request-id", requestId)
      return HttpServerResponse.raw(
        new Response(res.body, {
          status: res.status,
          statusText: res.statusText,
          headers,
        }),
      )
    }

    const handleEdgeBlobRequest = (
      blobRequest: Request,
      parsed: Exclude<ParsedBlobRoute, { readonly invalid: true }>,
      r2: StreamingR2BucketBinding,
      env: Readonly<Record<string, unknown>>,
      requestId: string,
      fromSandbox: boolean,
      edgeLimiter: EdgeRateLimiter,
      edgeRateAlreadyChecked: boolean,
    ): Effect.Effect<HttpServerResponse.HttpServerResponse> =>
      Effect.gen(function* () {
        const method = blobRequest.method.toUpperCase()
        const auth = workerAuthConfig(env)

        // Check max Content-Length early before touching auth or DO
        if (parsed.kind === "blob" && method === "PUT") {
          const isAuto = parsed.sha256 === "auto"
          const maxBytes = isAuto ? DEFAULT_MAX_BLOB_BYTES : DEFAULT_MAX_STREAM_BLOB_BYTES
          const clHeader = blobRequest.headers.get("content-length")
          if (clHeader !== null) {
            const declared = Number.parseInt(clHeader, 10)
            if (Number.isFinite(declared) && declared > maxBytes) {
              return attachRequestId(
                Response.json({ error: `PAYLOAD_TOO_LARGE:${declared}:${maxBytes}`, tag: "HubStorageError" }, { status: 413 }),
                requestId,
              )
            }
          }
        }

        // Resolve principal identically to Router.ts + citc/Http.ts
        const hasHubBearer = blobRequest.headers.get("authorization")?.startsWith("Bearer sh1.") === true
        const shUser = fromSandbox || hasHubBearer ? null : yield* authenticateRequest(blobRequest, auth)
        const verifiedActor = shUser ? normalizeCitcActor(shUser.login) : undefined
        const authRes = yield* Effect.result(
          authenticateHubRequest(
            blobRequest,
            {
              authSecret: deriveCitcHubSecret(auth.sessionSecret),
              ...(verifiedActor !== undefined ? { verifiedActor } : {}),
            },
            Date.now(),
          ),
        )
        if (authRes._tag === "Failure") {
          return attachRequestId(
            Response.json(
              { error: authRes.failure.message, tag: authRes.failure._tag },
              { status: citcErrorToStatus(authRes.failure), headers: { "cache-control": "no-store" } },
            ),
            requestId,
          )
        }
        const principal: AuthenticatedPrincipal = authRes.success

        // If external call had no IP / local JWT, enforce actor-keyed blob rate limit once
        if (!fromSandbox && !edgeRateAlreadyChecked) {
          const rateKey = clientRateIdentity(blobRequest, shUser?.id ?? `citc:${principal.actor}`)
          if (rateKey !== undefined) {
            const verdict = yield* Effect.promise(() => edgeLimiter.check("blob_io", rateKey))
            if (!verdict.allowed) {
              return attachRequestId(rateLimitedResponse(verdict.retryAfterSeconds), requestId)
            }
          }
        }

        if (parsed.kind === "blob" && method === "PUT") {
          const targetSha = parsed.sha256 === "auto" ? undefined : parsed.sha256.toLowerCase()
          if (targetSha !== undefined && !SHA256_HEX_RE.test(targetSha)) {
            return attachRequestId(
              Response.json(
                { error: `Invalid sha256: expected 64 hex chars, got ${parsed.sha256}`, tag: "HubInvalidInputError" },
                { status: 400 },
              ),
              requestId,
            )
          }

          const clHeader = blobRequest.headers.get("content-length")
          let declaredLen: number | undefined
          if (clHeader !== null) {
            const trimmedCl = clHeader.trim()
            if (!/^\d+$/.test(trimmedCl)) {
              return attachRequestId(
                Response.json({ error: "Invalid content-length header", tag: "HubInvalidInputError" }, { status: 400 }),
                requestId,
              )
            }
            declaredLen = Number(trimmedCl)
            if (!Number.isSafeInteger(declaredLen) || declaredLen < 0) {
              return attachRequestId(
                Response.json({ error: "Invalid content-length header", tag: "HubInvalidInputError" }, { status: 400 }),
                requestId,
              )
            }
          }

          const authPut = yield* hubBlobRpc(
            "authorize-put",
            {
              actor: principal.actor,
              ...(principal.sandbox !== undefined ? { sandboxScope: principal.sandbox } : {}),
            },
            requestId,
          )
          if (!authPut.ok) {
            yield* Effect.promise(() => blobRequest.body?.cancel?.().catch(() => {}) ?? Promise.resolve())
            return attachRequestId(authPut, requestId)
          }

          let storedSha: string
          let gitOid: string
          let byteLength: number

          if (targetSha !== undefined && declaredLen === 0) {
            const checkRes = yield* Effect.promise(() => readBoundedBodyInWorker(blobRequest, 0))
            if (!checkRes.ok) return attachRequestId(checkRes.response, requestId)
            const shaHex = createHash("sha256").digest("hex")
            if (shaHex !== targetSha) {
              return attachRequestId(
                Response.json(
                  { error: `sha256 mismatch on put: expected ${targetSha}, got ${shaHex}`, tag: "HubCorruptionError" },
                  { status: 500 },
                ),
                requestId,
              )
            }
            gitOid = createHash("sha1").update(edgeEncoder.encode("blob 0\0")).digest("hex")
            storedSha = targetSha
            byteLength = 0
            yield* Effect.tryPromise({
              try: () => r2.put(`blobs/${storedSha}`, new Uint8Array(0), { sha256: storedSha }),
              catch: (cause) => cause,
            }).pipe(Effect.catch(() => Effect.void))
          } else if (
            targetSha !== undefined &&
            declaredLen !== undefined &&
            declaredLen > 0 &&
            blobRequest.body !== null &&
            typeof FixedLengthStream === "function"
          ) {
            const streamOutcome = yield* Effect.promise(async (): Promise<
              | { readonly ok: true; readonly storedSha: string; readonly gitOid: string; readonly byteLength: number }
              | { readonly ok: false; readonly response: Response }
            > => {
              const fixed = new FixedLengthStream(declaredLen)
              const writer = fixed.writable.getWriter()
              const sha256Hash = createHash("sha256")
              const gitHash = createHash("sha1")
              gitHash.update(edgeEncoder.encode(`blob ${declaredLen}\0`))

              let putError: unknown
              const putPromise = r2
                .put(
                  `blobs/${targetSha}`,
                  fixed.readable as unknown as ReadableStream<Uint8Array>,
                  { sha256: targetSha },
                )
                .catch((err) => {
                  putError = err
                  return null
                })

              const reader = blobRequest.body!.getReader()
              let received = 0
              let hashVerified = false
              let mismatchMsg: string | undefined
              let lengthMismatchMsg: string | undefined
              let readFailure: unknown

              try {
                for (;;) {
                  const { done, value } = await reader.read()
                  if (done) break
                  if (!value || value.byteLength === 0) continue
                  received += value.byteLength
                  if (received > declaredLen) {
                    lengthMismatchMsg = `Content-Length mismatch: received > ${declaredLen} bytes`
                    await reader.cancel().catch(() => {})
                    await writer.abort(new Error(lengthMismatchMsg)).catch(() => {})
                    break
                  }
                  sha256Hash.update(value)
                  gitHash.update(value)
                  if (received === declaredLen && !hashVerified) {
                    hashVerified = true
                    const actualSha = sha256Hash.digest("hex")
                    if (actualSha !== targetSha) {
                      mismatchMsg = `sha256 mismatch on put: expected ${targetSha}, got ${actualSha}`
                      await writer.abort(new Error(mismatchMsg)).catch(() => {})
                      await reader.cancel().catch(() => {})
                      break
                    }
                  }
                  await writer.write(value)
                }
              } catch (err) {
                readFailure = err
                await writer.abort(err).catch(() => {})
              } finally {
                reader.releaseLock()
              }

              if (mismatchMsg) {
                await putPromise
                return { ok: false, response: Response.json({ error: mismatchMsg, tag: "HubCorruptionError" }, { status: 500 }) }
              }
              if (lengthMismatchMsg) {
                await putPromise
                return { ok: false, response: Response.json({ error: lengthMismatchMsg, tag: "HubInvalidInputError" }, { status: 400 }) }
              }
              if (readFailure !== undefined) {
                await putPromise
                return { ok: false, response: Response.json({ error: String(readFailure), tag: "HubStorageError" }, { status: 400 }) }
              }
              if (received !== declaredLen) {
                const shortMsg = `Content-Length mismatch: expected ${declaredLen} bytes, received ${received}`
                await writer.abort(new Error(shortMsg)).catch(() => {})
                await putPromise
                return { ok: false, response: Response.json({ error: shortMsg, tag: "HubInvalidInputError" }, { status: 400 }) }
              }

              try {
                await writer.close()
              } catch (err) {
                await putPromise
                return { ok: false, response: Response.json({ error: String(err), tag: "HubStorageError" }, { status: 400 }) }
              }
              await putPromise
              if (putError !== undefined) {
                return { ok: false, response: Response.json({ error: String(putError), tag: "HubStorageError" }, { status: 400 }) }
              }
              return {
                ok: true,
                storedSha: targetSha,
                gitOid: gitHash.digest("hex"),
                byteLength: declaredLen,
              }
            })
            if (!streamOutcome.ok) return attachRequestId(streamOutcome.response, requestId)
            storedSha = streamOutcome.storedSha
            gitOid = streamOutcome.gitOid
            byteLength = streamOutcome.byteLength
          } else {
            // Bounded stateless Worker fallback (`sha256 === "auto"` or missing Content-Length): still avoids Hub DO
            const bodyRead = yield* Effect.promise(() => readBoundedBodyInWorker(blobRequest, DEFAULT_MAX_BLOB_BYTES))
            if (!bodyRead.ok) return attachRequestId(bodyRead.response, requestId)
            const bytes = bodyRead.bytes
            const actualSha = createHash("sha256").update(bytes).digest("hex")
            if (targetSha !== undefined && targetSha !== actualSha) {
              return attachRequestId(
                Response.json(
                  { error: `sha256 mismatch on put: expected ${targetSha}, got ${actualSha}`, tag: "HubCorruptionError" },
                  { status: 500 },
                ),
                requestId,
              )
            }
            const hGit = createHash("sha1")
            hGit.update(edgeEncoder.encode(`blob ${bytes.byteLength}\0`))
            hGit.update(bytes)
            storedSha = actualSha
            gitOid = hGit.digest("hex")
            byteLength = bytes.byteLength
            const r2PutRes = yield* Effect.tryPromise({
              try: () => r2.put(`blobs/${storedSha}`, bytes, { sha256: storedSha }),
              catch: (cause) => Response.json({ error: String(cause), tag: "HubStorageError" }, { status: 400 }),
            }).pipe(Effect.result)
            if (r2PutRes._tag === "Failure") {
              return attachRequestId(r2PutRes.failure, requestId)
            }
          }

          const commitRes = yield* hubBlobRpc(
            "commit-put",
            {
              actor: principal.actor,
              ...(principal.sandbox !== undefined ? { sandboxScope: principal.sandbox } : {}),
              sha256: storedSha,
              gitOid,
              byteLength,
            },
            requestId,
          )
          if (!commitRes.ok) return attachRequestId(commitRes, requestId)
          return attachRequestId(
            Response.json(
              { sha256: storedSha, size: byteLength },
              { status: 201, headers: { "cache-control": "private, no-store" } },
            ),
            requestId,
          )
        }

        if (parsed.kind === "blob" && method === "GET") {
          const cleanSha = parsed.sha256.toLowerCase()
          if (!SHA256_HEX_RE.test(cleanSha)) {
            return attachRequestId(
              Response.json(
                { error: `Invalid sha256: expected 64 hex chars, got ${parsed.sha256}`, tag: "HubInvalidInputError" },
                { status: 400 },
              ),
              requestId,
            )
          }
          const authRead = yield* hubBlobRpc(
            "authorize-read",
            {
              actor: principal.actor,
              ...(principal.sandbox !== undefined ? { sandboxScope: principal.sandbox } : {}),
              ...(principal.allowedRepos !== undefined ? { allowedRepos: principal.allowedRepos } : {}),
              sha256s: [cleanSha],
            },
            requestId,
          )
          if (!authRead.ok) return attachRequestId(authRead, requestId)

          const getOutcome = yield* Effect.promise(async (): Promise<Response> => {
            const obj = await r2.get(`blobs/${cleanSha}`)
            if (obj === null) {
              return Response.json(
                { error: `blob ${cleanSha} not found in R2`, tag: "HubNotFoundError" },
                { status: 404 },
              )
            }
            if (typeof obj.size === "number" && obj.size > DEFAULT_MAX_STREAM_BLOB_BYTES) {
              await obj.body?.cancel?.().catch(() => {})
              return Response.json(
                { error: `PAYLOAD_TOO_LARGE:${obj.size}:${DEFAULT_MAX_STREAM_BLOB_BYTES}`, tag: "HubStorageError" },
                { status: 413 },
              )
            }
            if (obj.checksums?.sha256) {
              const storedHex = hexOfBytes(new Uint8Array(obj.checksums.sha256))
              if (storedHex !== cleanSha) {
                await obj.body?.cancel?.().catch(() => {})
                return Response.json(
                  { error: `blob ${cleanSha} integrity check failed: expected ${cleanSha}, got ${storedHex}`, tag: "HubCorruptionError" },
                  { status: 500 },
                )
              }
            }
            if (obj.body) {
              const verifierHash = createHash("sha256")
              const verifier = new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, controller) {
                  verifierHash.update(chunk)
                  controller.enqueue(chunk)
                },
                flush(controller) {
                  const actual = verifierHash.digest("hex")
                  if (actual !== cleanSha) {
                    controller.error(new Error(`blob ${cleanSha} integrity check failed: got ${actual}`))
                  }
                },
              })
              return new Response(obj.body.pipeThrough(verifier), {
                status: 200,
                headers: {
                  "content-type": "application/octet-stream",
                  "cache-control": "private, no-store",
                  ...(typeof obj.size === "number" ? { "content-length": String(obj.size) } : {}),
                },
              })
            }
            const bytes = new Uint8Array(await obj.arrayBuffer())
            if (bytes.byteLength > DEFAULT_MAX_STREAM_BLOB_BYTES) {
              return Response.json(
                { error: `PAYLOAD_TOO_LARGE:${bytes.byteLength}:${DEFAULT_MAX_STREAM_BLOB_BYTES}`, tag: "HubStorageError" },
                { status: 413 },
              )
            }
            const actual = createHash("sha256").update(bytes).digest("hex")
            if (actual !== cleanSha) {
              return Response.json(
                { error: `blob ${cleanSha} integrity check failed: got ${actual}`, tag: "HubCorruptionError" },
                { status: 500 },
              )
            }
            return new Response(bytes, {
              status: 200,
              headers: {
                "content-type": "application/octet-stream",
                "cache-control": "private, no-store",
                "content-length": String(bytes.byteLength),
              },
            })
          })
          return attachRequestId(getOutcome, requestId)
        }

        if (parsed.kind === "batch" && method === "POST") {
          const jsonRead = yield* Effect.promise(() => readBoundedBodyInWorker(blobRequest, MAX_BATCH_JSON_BYTES))
          if (!jsonRead.ok) return attachRequestId(jsonRead.response, requestId)
          let parsedBody: unknown
          try {
            parsedBody = JSON.parse(new TextDecoder().decode(jsonRead.bytes))
          } catch (cause) {
            return attachRequestId(
              Response.json({ error: String(cause), tag: "HubStorageError" }, { status: 400 }),
              requestId,
            )
          }
          const rawList =
            typeof parsedBody === "object" && parsedBody !== null
              ? (parsedBody as { readonly sha256s?: unknown }).sha256s
              : undefined
          if (!Array.isArray(rawList)) {
            return attachRequestId(
              Response.json({ error: "sha256s must be an array", tag: "HubInvalidInputError" }, { status: 400 }),
              requestId,
            )
          }
          if (rawList.length > MAX_BATCH_BLOBS) {
            return attachRequestId(
              Response.json(
                { error: `batch size ${rawList.length} exceeds max ${MAX_BATCH_BLOBS}`, tag: "HubInvalidInputError" },
                { status: 400 },
              ),
              requestId,
            )
          }
          const normalized: Array<string> = []
          for (const entry of rawList) {
            if (typeof entry !== "string" || !SHA256_HEX_RE.test(entry.toLowerCase())) {
              return attachRequestId(
                Response.json(
                  { error: `Invalid sha256 in batch: ${String(entry)}`, tag: "HubInvalidInputError" },
                  { status: 400 },
                ),
                requestId,
              )
            }
            normalized.push(entry.toLowerCase())
          }

          const uniqueShas = [...new Set(normalized)]
          const authRead = yield* hubBlobRpc(
            "authorize-read",
            {
              actor: principal.actor,
              ...(principal.sandbox !== undefined ? { sandboxScope: principal.sandbox } : {}),
              ...(principal.allowedRepos !== undefined ? { allowedRepos: principal.allowedRepos } : {}),
              sha256s: uniqueShas,
            },
            requestId,
          )
          if (!authRead.ok) return attachRequestId(authRead, requestId)

          // Inspect sizes and checksums via R2 head BEFORE emitting HTTP 200 stream
          const metaBySha = new Map<string, { readonly size: number }>()
          const headRes = yield* Effect.promise(async (): Promise<Response | undefined> => {
            for (let i = 0; i < uniqueShas.length; i += 16) {
              const slice = uniqueShas.slice(i, i + 16)
              const heads = await Promise.all(slice.map((h) => r2.head(`blobs/${h}`)))
              for (let j = 0; j < slice.length; j++) {
                const h = slice[j]!
                const head = heads[j] as { readonly size?: number; readonly checksums?: { readonly sha256?: ArrayBuffer } } | null
                if (head === null) {
                  return Response.json({ error: `blob ${h} not found in R2`, tag: "HubNotFoundError" }, { status: 404 })
                }
                if (head.checksums?.sha256) {
                  const storedHex = hexOfBytes(new Uint8Array(head.checksums.sha256))
                  if (storedHex !== h) {
                    return Response.json(
                      { error: `blob ${h} integrity check failed: expected ${h}, got ${storedHex}`, tag: "HubCorruptionError" },
                      { status: 500 },
                    )
                  }
                }
                if (typeof head.size === "number") {
                  metaBySha.set(h, { size: head.size })
                }
              }
            }
            let totalBytes = 0
            for (const h of normalized) {
              const meta = metaBySha.get(h)
              if (!meta) return undefined
              totalBytes += meta.size
              if (totalBytes > MAX_STREAM_BATCH_BYTES) {
                return Response.json(
                  { error: `batch aggregate payload exceeds ${MAX_STREAM_BATCH_BYTES} bytes`, tag: "HubInvalidInputError" },
                  { status: 400 },
                )
              }
            }
            return undefined
          })
          if (headRes) return attachRequestId(headRes, requestId)

          // Fallback to DO if any R2 head omitted size (e.g., synthetic mock bucket)
          if (metaBySha.size !== uniqueShas.length) {
            return yield* hubNamespace.getByName("hub").fetch(HttpServerRequest.fromWeb(blobRequest)).pipe(Effect.orDie)
          }

          // Stream "BCH1" framing incrementally one object at a time with full backpressure
          let idx = 0
          let cancelled = false
          let current:
            | {
                readonly shaHex: string
                readonly expectedLen: number
                readonly hash: ReturnType<typeof createHash>
                byteCount: number
                readonly reader: ReadableStreamDefaultReader<Uint8Array>
              }
            | undefined

          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const hdr = new Uint8Array(8)
              hdr[0] = 0x42
              hdr[1] = 0x43
              hdr[2] = 0x48
              hdr[3] = 0x31
              new DataView(hdr.buffer).setUint32(4, normalized.length, true)
              controller.enqueue(hdr)
              if (normalized.length === 0) controller.close()
            },
            async pull(controller) {
              while (!cancelled) {
                if (!current) {
                  if (idx >= normalized.length) {
                    controller.close()
                    return
                  }
                  const shaHex = normalized[idx]!
                  const expectedLen = metaBySha.get(shaHex)!.size
                  const obj: R2ObjectHandle | null = await r2.get(`blobs/${shaHex}`)
                  if (cancelled) {
                    await obj?.body?.cancel?.().catch(() => {})
                    return
                  }
                  if (obj === null) {
                    controller.error(new Error(`blob ${shaHex} missing during batch stream`))
                    return
                  }
                  if (obj.checksums?.sha256) {
                    const storedHex = hexOfBytes(new Uint8Array(obj.checksums.sha256))
                    if (storedHex !== shaHex) {
                      await obj.body?.cancel?.().catch(() => {})
                      controller.error(new Error(`blob ${shaHex} integrity mismatch`))
                      return
                    }
                  }
                  const itemHeader = new Uint8Array(68)
                  itemHeader.set(edgeEncoder.encode(shaHex), 0)
                  new DataView(itemHeader.buffer).setUint32(64, expectedLen, true)
                  controller.enqueue(itemHeader)

                  if (!obj.body) {
                    const bytes = new Uint8Array(await obj.arrayBuffer())
                    if (cancelled) return
                    const actual = createHash("sha256").update(bytes).digest("hex")
                    if (bytes.byteLength !== expectedLen || actual !== shaHex) {
                      controller.error(new Error(`blob ${shaHex} corrupt during batch read`))
                      return
                    }
                    if (bytes.byteLength > 0) controller.enqueue(bytes)
                    idx += 1
                    if (idx >= normalized.length) controller.close()
                    return
                  }

                  current = {
                    shaHex,
                    expectedLen,
                    hash: createHash("sha256"),
                    byteCount: 0,
                    reader: obj.body.getReader(),
                  }
                }

                const { done, value } = await current.reader.read()
                if (cancelled) return
                if (!done) {
                  if (value && value.byteLength > 0) {
                    current.byteCount += value.byteLength
                    if (current.byteCount > current.expectedLen) {
                      await current.reader.cancel().catch(() => {})
                      controller.error(new Error(`blob ${current.shaHex} length overflow`))
                      return
                    }
                    current.hash.update(value)
                    controller.enqueue(value)
                    return
                  }
                  continue
                }

                current.reader.releaseLock()
                const actual = current.hash.digest("hex")
                if (current.byteCount !== current.expectedLen || actual !== current.shaHex) {
                  controller.error(new Error(`blob ${current.shaHex} corrupt during batch stream`))
                  return
                }
                current = undefined
                idx += 1
                if (idx >= normalized.length) {
                  controller.close()
                  return
                }
              }
            },
            async cancel() {
              cancelled = true
              if (current) {
                await current.reader.cancel().catch(() => {})
                current = undefined
              }
            },
          })

          return attachRequestId(
            new Response(body, {
              status: 200,
              headers: {
                "content-type": "application/octet-stream",
                "cache-control": "private, no-store",
              },
            }),
            requestId,
          )
        }

        // Unrecognized method on blob route: let DO Hub return canonical 404
        return yield* hubNamespace.getByName("hub").fetch(HttpServerRequest.fromWeb(blobRequest)).pipe(Effect.orDie)
      })

    return {
      fetch: Effect.gen(function* () {
        const httpReq = yield* HttpServerRequest.HttpServerRequest
        const request = httpReq.source as Request
        const url = new URL(request.url)
        const requestId = requestIdOf(request)
        const started = Date.now()
        const env = workerEnv as unknown as Readonly<Record<string, unknown>>

        return yield* Effect.gen(function* () {
          // Intercepted outbound HTTP from a Cloudflare Container (`http://169.254.1.1:80/v1/...`):
          // route directly to ShHubObject's Layer 1 CitC Hub (verified via `Authorization: Bearer sh1.`).
          const execCtx = yield* Cloudflare.WorkerExecutionContext
          const props = (execCtx.raw as { readonly props?: Record<string, unknown> }).props
          const fromSandbox = typeof props?.[BOX_PROP] === "string"
          if (isWaitlistJoin(request)) {
            return HttpServerResponse.raw(yield* forwardWaitlistJoin(
              request,
              isAuthFetcher(env["CHAT_API"]) ? env["CHAT_API"] : undefined,
              fromSandbox ? "sandbox" : "site",
            ))
          }

          const rawBucket = env["ShBlobs"]
          const r2Bucket = isStreamingR2BucketBinding(rawBucket) ? rawBucket : undefined
          const blobRoute = parseHubBlobRoute(url.pathname)
          const edgeLimiter = edgeRateLimiterFor(env)

          if (fromSandbox) {
            const binding = executionFromProps(props ?? {})
            if (binding && paidBox(binding.sandboxId) && (url.pathname.startsWith("/cache/") || /^\/ci-progress\/[a-f0-9]{64}$/.test(url.pathname))) {
              const target = new URL("https://hub/internal" + url.pathname + url.search)
              const headers = new Headers({ "x-sh-box": binding.sandboxId })
              for (const name of ["content-type", "content-length", "content-range", "x-progress-offset"]) {
                const value = request.headers.get(name)
                if (value !== null) headers.set(name, value)
              }
              const input = new Request(target, new Request(request, { headers }))
              return yield* hubNamespace.getByName("hub").fetch(HttpServerRequest.fromWeb(input))
            }
            const delegated = binding ? delegateStorageRequest(request, binding, workerAuthConfig(env).sessionSecret) : undefined
            if (!delegated) return HttpServerResponse.raw(Response.json({ error: "sandbox_scope_required" }, { status: 403 }))
            if (blobRoute && "invalid" in blobRoute) {
              return attachRequestId(Response.json({ error: "invalid URL encoding" }, { status: 400 }), requestId)
            }
            if (blobRoute && r2Bucket && !("invalid" in blobRoute)) {
              return yield* handleEdgeBlobRequest(delegated, blobRoute, r2Bucket, env, requestId, true, edgeLimiter, true)
            }
            return yield* hubNamespace.getByName("hub").fetch(HttpServerRequest.fromWeb(delegated))
          }

          if (url.pathname.startsWith("/internal/")) return HttpServerResponse.raw(new Response(null, { status: 404 }))

          // Stateless /api/health at the Worker edge without waking the singleton Hub DO
          if (url.pathname === "/api/health" && request.method.toUpperCase() === "GET") {
            return attachRequestId(
              Response.json(
                { ok: true, service: "smithers-sh" },
                { headers: { "cache-control": "no-store" } },
              ),
              requestId,
            )
          }

          const rateRoute = classifyRouterRateRoute(request.method, url.pathname)
          let edgeRateChecked = false
          if (rateRoute !== undefined) {
            const quickUserId = yield* localRateUserId(request, env)
            const rateKey = clientRateIdentity(request, quickUserId)
            if (rateKey !== undefined) {
              edgeRateChecked = true
              const verdict = yield* Effect.promise(() => edgeLimiter.check(rateRoute, rateKey))
              if (!verdict.allowed) {
                return attachRequestId(rateLimitedResponse(verdict.retryAfterSeconds), requestId)
              }
            }
          }

          // Proxy /api/auth/* directly to CHAT_API without a Durable Object hop so all Set-Cookie headers stay intact.
          if (url.pathname.startsWith("/api/auth/") && isAuthFetcher(env["CHAT_API"])) {
            const authRes = yield* Effect.promise(() =>
              (env["CHAT_API"] as AuthUpstreamFetcher).fetch(request),
            )
            logStructured(authRes.status >= 500 ? "error" : "info", "sh_api.auth_proxy", {
              requestId,
              method: requestMethod(request.method),
              route: requestRoute(url.pathname),
              status: authRes.status,
            })
            return HttpServerResponse.raw(authRes)
          }

          if (blobRoute && "invalid" in blobRoute) {
            return attachRequestId(Response.json({ error: "invalid URL encoding" }, { status: 400 }), requestId)
          }
          if (blobRoute && r2Bucket && !("invalid" in blobRoute)) {
            return yield* handleEdgeBlobRequest(
              request,
              blobRoute,
              r2Bucket,
              env,
              requestId,
              false,
              edgeLimiter,
              edgeRateChecked,
            )
          }

          // Forward WebSocket upgrades directly to ShBoxObject without converting a 101 response through toWeb().
          const wsMatch = url.pathname.match(/^\/api\/sandboxes\/([^/]+)\/ws$/)
          if (wsMatch && request.method.toUpperCase() === "GET") {
            if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
              return HttpServerResponse.raw(
                new Response(
                  JSON.stringify({
                    error: "upgrade_required",
                    message: "WebSocket Upgrade header is required.",
                  }),
                  {
                    status: 426,
                    headers: {
                      "content-type": "application/json",
                      "x-smithers-request-id": requestId,
                    },
                  },
                ),
              )
            }
            let sandboxId: string
            try { sandboxId = decodeURIComponent(wsMatch[1]!) } catch {
              return HttpServerResponse.raw(Response.json({ error: "bad_request", message: "Invalid sandbox identifier encoding." }, { status: 400, headers: { "x-smithers-request-id": requestId } }))
            }
            const auth = workerAuthConfig(env)
            const user = yield* authenticateRequest(request, auth)
            if (!user) {
              return HttpServerResponse.raw(
                new Response(
                  JSON.stringify({
                    error: "UnauthorizedError",
                    message: "Sign in with GitHub to use sandboxes.",
                  }),
                  {
                    status: 401,
                    headers: {
                      "content-type": "application/json",
                      "x-smithers-request-id": requestId,
                    },
                  },
                ),
              )
            }
            if (!edgeRateChecked) {
              const verdict = yield* Effect.promise(() => edgeLimiter.check("sandbox_write", `u:${user.id}`))
              if (!verdict.allowed) {
                return attachRequestId(rateLimitedResponse(verdict.retryAfterSeconds), requestId)
              }
            }
            const lookupHeaders = new Headers({ "x-smithers-request-id": requestId })
            const cookie = request.headers.get("cookie")
            const authz = request.headers.get("authorization")
            if (cookie) lookupHeaders.set("cookie", cookie)
            if (authz) lookupHeaders.set("authorization", authz)
            const lookupReq = HttpServerRequest.fromWeb(
              new Request(
                `${url.origin}/internal/sandbox-execution/${encodeURIComponent(sandboxId)}${url.search}`,
                { method: "GET", headers: lookupHeaders },
              ),
            )
            const lookupRes = yield* hubNamespace.getByName("hub").fetch(lookupReq)
            if (lookupRes.status < 200 || lookupRes.status >= 300) return lookupRes
            const lookupWeb = HttpServerResponse.toWeb(lookupRes)
            const { sandbox, execution } = yield* Effect.promise(
              () => lookupWeb.json() as Promise<{ readonly sandbox: Sandbox; readonly execution: SandboxExecutionDescriptor }>,
            )
            const wsHeaders = new Headers(request.headers)
            wsHeaders.set("x-smithers-sandbox", JSON.stringify(sandbox))
            wsHeaders.set("x-smithers-execution", JSON.stringify(execution))
            wsHeaders.set("x-smithers-user", JSON.stringify(user))
            wsHeaders.set("x-smithers-request-id", requestId)
            const forwarded = HttpServerRequest.fromWeb(
              new Request("http://sandbox/internal/ws", { method: "GET", headers: wsHeaders }),
            )
            return yield* sandboxNamespace.getByName(sandboxId).fetch(forwarded)
          }

          return yield* hubNamespace.getByName("hub").fetch(httpReq)
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(
              internalErrorResponse("sh_api", requestId, request.method, url.pathname, cause),
            ),
          ),
          Effect.tap(res => Effect.sync(() => logRequestOutcome("sh_api", request, responseStatus(res), started, false, requestId))),
        )
      }),
    }
  }).pipe(
    Effect.provide(shHubObjectLive),
    Effect.provide(Cloudflare.R2.ReadWriteBucketBinding),
  ),
) { }
