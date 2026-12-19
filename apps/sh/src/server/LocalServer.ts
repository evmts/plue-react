#!/usr/bin/env node
/**
 * Local / bare-metal server for smithers.sh (`pnpm dev:server`).
 * Runs the EXACT same `handleRequest`, `HubCore`, `SandboxSessionCoordinator`, and `CodeModeMcp`
 * as the Cloudflare Worker, backed by real local shell processes (or `zmux`) and real WebSockets.
 */
import { ProcessReaper, ScopedProcess } from "@smthrs/platform-node"
import { createHash, randomUUID } from "node:crypto"
import { lstat, mkdir, open, readFile, readdir, readlink, rename, unlink } from "node:fs/promises"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { extname, join, resolve, sep } from "node:path"
import { Effect, Exit, Layer, ManagedRuntime, Queue, Result, Scope, Stream } from "effect"
import { WebSocketServer } from "ws"
import { HubTransportError } from "../protocol/Errors.ts"
import type { SandboxStopReceipt } from "../../worker/SandboxStop.ts"
import type { SandboxExecResponse, TerminalClientMessage, User } from "../protocol/Schemas.ts"
import { TerminalInput } from "../protocol/TerminalInput.ts"
import { type AuthConfig, authenticateRequest } from "../../worker/Auth.ts"
import { repositoryAdmission } from "../../worker/RepositoryAdmission.ts"
import {
  authorizeCitcSandboxRead,
  ensureCitcSandbox,
  forkCitcSandbox,
  handleCitcHubHttp,
  prepareCitcRepository,
  changesetStorageCallbacks,
} from "../../worker/CitcBridge.ts"
import {
  HubLive,
  MetadataStoreSql,
  ObjectStoreR2,
  makeDoSqlExecutor,
} from "../../worker/citc/index.ts"
import type { SandboxTerminalBridge } from "../../worker/CodeModeMcp.ts"
import { makeDurableObjectHubStore, operatorAddedRepository } from "../../worker/HubObject.ts"
import { openLocalStorage } from "./LocalStorage.ts"
import { FetchHttpClient } from "effect/http"
import { repositorySources } from "../../worker/RepositorySource.ts"
import * as PublicSource from "../../worker/PublicSource.ts"
import { makeNodeRepositorySourceOperations } from "./NodeRepositorySourceFlowHost.vibe"
import { makeNodeChangesetOperations } from "./NodeChangesetFlowHost.vibe"
import { HubCore } from "../../worker/HubCore.ts"
import { handleRequest } from "../../worker/Router.ts"
import { requireRunningSandbox } from "../../worker/Policy.ts"
import { redactCredentials, TerminalRedactor } from "../../worker/Redaction.ts"
import { SandboxSessionCoordinator } from "../../worker/SandboxObject.ts"
import { handleSiteRequest, type SiteFetcher } from "../../worker/index.ts"

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
}

const makeDiskAssetsFetcher = (distDir: string): SiteFetcher => {
  const root = resolve(distDir)
  return {
    fetch: async (request: Request) => {
      const url = new URL(request.url)
      let decoded: string
      try {
        decoded = decodeURIComponent(url.pathname)
      } catch {
        return new Response("Bad request", { status: 400 })
      }
      // Match Cloudflare Assets’ extensionless HTML route in the local server.
      const page = /^\/(pricing|open-source|agents)\/?$/.exec(decoded)
      const rel = page ? page[1] + ".html" : decoded.replace(/^\/+/, "") || "index.html"
      const target = resolve(root, rel)
      if ((target !== root && !target.startsWith(root + sep)) || !existsSync(target) || statSync(target).isDirectory()) {
        return new Response("Not found", { status: 404 })
      }
      const bytes = readFileSync(target)
      const ct = MIME_BY_EXT[extname(target).toLowerCase()] ?? "application/octet-stream"
      return new Response(bytes, { status: 200, headers: { "content-type": ct } })
    },
  }
}

interface LocalPtySession {
  readonly coordinator: SandboxSessionCoordinator
  readonly process: ScopedProcess.Handle
  readonly input: Queue.Queue<Uint8Array>
  readonly cwd: string
  scrollback: string
  cols: number
  rows: number
}

export interface LocalServerOptions {
  readonly port?: number
  readonly host?: string
  readonly dataDir?: string
  readonly sourceReader?: PublicSource.PublicSource
  readonly staticDir?: string
  readonly auth?: Partial<AuthConfig>
  readonly publicApprovedRepositories?: string
  readonly repositoryProvisioners?: string
}

export const startLocalServer = async (options: LocalServerOptions = {}) => {
  const port = options.port ?? Number(process.env.PORT ?? 8787)
  // The port sandboxes are told to reach: the requested one until listen reports the bound one.
  let boundPort = port
  const host = options.host ?? process.env.HOST ?? "127.0.0.1"
  const ownDataDir = options.dataDir === undefined
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), "smithers-sh-sandboxes-"))
  const staticDir = options.staticDir ?? process.env.SMITHERS_SH_DIST
  mkdirSync(dataDir, { recursive: true })

  const localStorage = openLocalStorage(join(dataDir, "application.sqlite"))
  const admission = repositoryAdmission(
    options.publicApprovedRepositories ?? process.env.SH_PUBLIC_APPROVED_REPOSITORIES ?? "",
    new Set((options.repositoryProvisioners ?? process.env.SH_REPOSITORY_PROVISIONERS ?? "").split(",").map((s) => s.trim()).filter(Boolean)),
    operatorAddedRepository(localStorage.sql),
  )
  const store = makeDurableObjectHubStore(localStorage.sql, localStorage.transactionSync)
  const citcRuntime = ManagedRuntime.make(
    HubLive.pipe(Layer.provide(Layer.mergeAll(ObjectStoreR2(localStorage.objects), MetadataStoreSql(makeDoSqlExecutor(localStorage.sql))))),
  )
  const runCitc = <A, E>(effect: Effect.Effect<A, E, import("../../worker/citc/index.ts").Hub>): Effect.Effect<A, E> =>
    Effect.promise(() => citcRuntime.runPromise(Effect.result(effect))).pipe(
      Effect.flatMap((result) => Result.isFailure(result) ? Effect.fail(result.failure) : Effect.succeed(result.success)),
    )
  const storageCallbacks = await citcRuntime.runPromise(changesetStorageCallbacks(admission))
  const sourceReader = options.sourceReader ?? await Effect.runPromise(PublicSource.make().pipe(Effect.provide(FetchHttpClient.layer)))
  const source = await citcRuntime.runPromise(repositorySources(store.journal, admission, sourceReader))
  const sources = source.connect(await Effect.runPromise(makeNodeRepositorySourceOperations(
    `local-${dataDir}`, join(dataDir, "repository-source-flows.sqlite"), store.journal, source.callbacks,
  )))
  const hub = new HubCore({
    store, admission, changesetStorage: storageCallbacks,
    authorizeRecoveryRead: (user, sandbox) => runCitc(authorizeCitcSandboxRead(user.login, sandbox, admission)),
    prepareRepository: (user, org, repo) => sources.checkOpen(org, repo).pipe(Effect.andThen(runCitc(prepareCitcRepository(user.login, org, repo, admission)))),
    prepareFork: (user, source, fork) => runCitc(forkCitcSandbox(user.login, source.id, fork, admission)),
  })
  hub.setChangesetOperations(await Effect.runPromise(makeNodeChangesetOperations(
    `local-${dataDir}`, join(dataDir, "changeset-flows.sqlite"), store.journal,
    { ...storageCallbacks, finalize: (input, receipt) => hub.finalizeChangesetMerge(input, receipt) },
  )))
  const ghClientId = options.auth?.githubClientId ?? process.env.GITHUB_CLIENT_ID
  const ghClientSecret = options.auth?.githubClientSecret ?? process.env.GITHUB_CLIENT_SECRET
  const auth: AuthConfig = {
    ...(options.auth?.chatApi ? { chatApi: options.auth.chatApi } : {}),
    sessionSecret: options.auth?.sessionSecret ?? process.env.SESSION_SECRET ?? "local-dev-smithers-sh-secret",
    ...(ghClientId ? { githubClientId: ghClientId } : {}),
    ...(ghClientSecret ? { githubClientSecret: ghClientSecret } : {}),
    maintainerLogins:
      options.auth?.maintainerLogins ??
      new Set(
        (process.env.MAINTAINER_LOGINS ?? "will,williamcory,evmts,fucory")
          .split(",")
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      ),
    allowDevLogin: options.auth?.allowDevLogin ?? (process.env.AUTH_DEV_MODE === "true" && !ghClientId && !options.auth?.chatApi),
  }

  // Catalog: ScopedProcess contains each local process tree and observes bounded
  // cleanup. Filesystem operations stay in this local composition root.
  interface OwnedProcess { readonly id: string; readonly scope: Scope.Closeable; handle?: ScopedProcess.Handle }
  interface ProcessIdentity { readonly ownerPid: number; readonly ownerStartedAtMs: number | null; readonly bootedAtMs: number; readonly pgid?: number; readonly groupStartedAtMs?: number | null }
  localStorage.sql.exec("CREATE TABLE IF NOT EXISTS local_process_owners (id TEXT PRIMARY KEY, sandbox_id TEXT NOT NULL, identity_json TEXT NOT NULL)")
  const processSystem = ProcessReaper.systemFor(process.platform)
  const ownerStart = processSystem.startedAtMs(process.pid)
  const ownerIdentity: ProcessIdentity = { ownerPid: process.pid, ownerStartedAtMs: ownerStart._tag === "started" ? ownerStart.startedAtMs : null, bootedAtMs: processSystem.bootedAtMs() }
  const oldCompute = () => new HubTransportError({ status: 503, code: "local_compute_unaccounted", message: "Prior local compute has not been confirmed stopped. Retry Stop after its process cleanup completes." })
  const reconcilePrevious = (sandboxId: string) => {
    const records = localStorage.sql.exec("SELECT id, identity_json FROM local_process_owners WHERE sandbox_id=?", sandboxId).toArray()
    for (const row of records) {
      const identity = JSON.parse(String(row.identity_json)) as ProcessIdentity
      // Observations never authorize signals. A reused/live/unknown process group
      // is left alone; only a dead owner and a vacant recorded group retire it.
      const liveness = Number.isSafeInteger(identity.ownerPid) && identity.ownerPid > 1 ? processSystem.isAlive(identity.ownerPid) : "unknown"
      const start = liveness === "alive" ? processSystem.startedAtMs(identity.ownerPid) : undefined
      const rebooted = Number.isFinite(identity.bootedAtMs) && Math.abs(processSystem.bootedAtMs() - identity.bootedAtMs) > ProcessReaper.identityToleranceMs
      const ownerGone = rebooted || liveness === "dead" || (start?._tag === "started" && identity.ownerStartedAtMs !== null && Math.abs(start.startedAtMs - identity.ownerStartedAtMs) > ProcessReaper.identityToleranceMs)
      if (!ownerGone) throw oldCompute()
      if (!Number.isSafeInteger(identity.pgid) || identity.pgid! <= 1) throw new HubTransportError({ status: 503, code: "local_compute_identity_missing", message: "Prior local process identity is incomplete. Stop is not confirmed." })
      const snapshot = ProcessReaper.groupVacant(identity.pgid!) ? undefined : ProcessReaper.groupSnapshotFor(process.platform)(identity.pgid!)
      if (!ProcessReaper.groupVacant(identity.pgid!) && (!snapshot || snapshot.members.some((member) => !member.zombie))) throw oldCompute()
      localStorage.sql.exec("DELETE FROM local_process_owners WHERE id=? AND identity_json=?", row.id, row.identity_json)
    }
  }
  const sessions = new Map<string, Promise<LocalPtySession>>()
  const processes = new Map<string, Set<OwnedProcess>>()
  const stopping = new Set<string>()
  const stopRequests = new Map<string, Promise<SandboxStopReceipt>>()
  const stopStages = new Map<string, string>()
  const workspaceOf = (id: string) => join(dataDir, id.replace(/[^a-zA-Z0-9._-]/g, "_"))
  const unavailable = () => new HubTransportError({ status: 503, code: "stop_not_confirmed", message: "Compute stop or local workspace durability is not confirmed. Retry Stop." })
  const spawnOwned = async (sandboxId: string, options: ScopedProcess.Options): Promise<OwnedProcess & { handle: ScopedProcess.Handle }> => {
    const scope = await Effect.runPromise(Scope.make())
    const owned: OwnedProcess = { id: randomUUID(), scope }
    if (stopping.has(sandboxId)) { await Effect.runPromise(Scope.close(scope, Exit.succeed(undefined))); throw unavailable() }
    const tracked = processes.get(sandboxId) ?? new Set<OwnedProcess>()
    processes.set(sandboxId, tracked)
    tracked.add(owned)
    try {
      // Reserve before launch. A crash before the group identity is recorded is
      // deliberately unaccounted on restart, never mistaken for no compute.
      localStorage.sql.exec("INSERT INTO local_process_owners (id,sandbox_id,identity_json) VALUES (?,?,?)", owned.id, sandboxId, JSON.stringify(ownerIdentity))
      owned.handle = await Effect.runPromise(ScopedProcess.spawn(options).pipe(Scope.provide(scope)))
      const pgid = Number(owned.handle.pid), groupStart = processSystem.startedAtMs(pgid)
      localStorage.sql.exec("UPDATE local_process_owners SET identity_json=? WHERE id=?", JSON.stringify({ ...ownerIdentity, pgid, groupStartedAtMs: groupStart._tag === "started" ? groupStart.startedAtMs : null }), owned.id)
      return owned as OwnedProcess & { handle: ScopedProcess.Handle }
    } catch (error) {
      await Effect.runPromise(Scope.close(scope, Exit.succeed(undefined)))
      localStorage.sql.exec("DELETE FROM local_process_owners WHERE id=?", owned.id)
      tracked.delete(owned)
      throw error
    }
  }
  const release = async (sandboxId: string, owned: OwnedProcess) => {
    await Effect.runPromise(Scope.close(owned.scope, Exit.succeed(undefined)))
    localStorage.sql.exec("DELETE FROM local_process_owners WHERE id=?", owned.id)
    processes.get(sandboxId)?.delete(owned)
  }
  const getOrCreateSession = (sandboxId: string): Promise<LocalPtySession> => {
    const existing = sessions.get(sandboxId)
    if (existing) return existing
    const pending = (async () => {
      reconcilePrevious(sandboxId)
      const cwd = workspaceOf(sandboxId)
      mkdirSync(cwd, { recursive: true })
      const owned = await spawnOwned(sandboxId, { command: "/bin/sh", cwd, stdin: "pipe", env: { ...process.env, TERM: "xterm-256color", SMITHERS_SANDBOX_ID: sandboxId, SMITHERS_HUB_URL: `http://${host}:${boundPort}` } })
      const input = await Effect.runPromise(Queue.bounded<Uint8Array>(256))
      const state: LocalPtySession = { coordinator: null as unknown as SandboxSessionCoordinator, process: owned.handle, input, cwd, scrollback: `\x1b[1;32msmithers.sh\x1b[0m local sandbox \x1b[36m${sandboxId}\x1b[0m (${cwd})\r\n`, cols: 120, rows: 36 }
      // Keep the three producers independent across interleaved reads and
      // viewer reconnects. Replay contains only already filtered output.
      const outputStream = () => {
        const redactor = new TerminalRedactor()
        return (chunk: string) => {
          const text = redactor.write(chunk)
          if (!text) return
          state.scrollback = (state.scrollback + text).slice(-65536)
          coordinator.broadcastOutput(text)
        }
      }
      const lineInput = new TerminalInput({ prompt: "", output: outputStream() })
      const write = (data: string) => {
        if (stopping.has(sandboxId)) return
        for (const command of lineInput.write(data)) {
          Queue.offerUnsafe(input, new TextEncoder().encode(`${command}\n`))
        }
      }
      const coordinator = new SandboxSessionCoordinator({
        write,
        resize: (cols, rows) => { state.cols = cols; state.rows = rows },
        replay: () => ({ data: state.scrollback, cols: state.cols, rows: state.rows }),
      }, (lease) => { void Effect.runPromise(hub.updateLease(sandboxId, () => lease).pipe(Effect.ignore)) })
      Object.assign(state, { coordinator })
      const consume = (output: Stream.Stream<Uint8Array, unknown>) => {
        const decoder = new TextDecoder()
        const emitOutput = outputStream()
        return Stream.runForEach(output, (chunk) => Effect.sync(() => {
          emitOutput(decoder.decode(chunk, { stream: true }))
        })).pipe(Effect.ignore)
      }
      await Effect.runPromise(Effect.all([
        Stream.run(Stream.fromQueue(input), owned.handle.stdin).pipe(Effect.ignore, Effect.forkScoped),
        consume(owned.handle.stdout).pipe(Effect.forkScoped),
        consume(owned.handle.stderr).pipe(Effect.forkScoped),
      ]).pipe(Scope.provide(owned.scope)))
      return state
    })().catch((error) => { sessions.delete(sandboxId); throw error })
    sessions.set(sandboxId, pending)
    return pending
  }

  /** Flush the retained local directory and an immutable, content-addressed
   * manifest after every owned process has stopped. Receipts contain no paths
   * or draft bytes; this is local persistence, not an off-machine backup. */
  const checkpointLocal = async (sandboxId: string, operationId: string) => {
    const cwd = workspaceOf(sandboxId)
    await mkdir(cwd, { recursive: true })
    const entries: Array<{ path: string; kind: string; mode: number; size: number; sha256?: string }> = []
    const flushDirectory = async (directory: string) => { const file = await open(directory, "r"); try { await file.sync() } finally { await file.close() } }
    const visit = async (directory: string, prefix: string): Promise<void> => {
      for (const name of (await readdir(directory)).sort()) {
        const path = join(directory, name), relative = prefix + name, info = await lstat(path)
        if (info.isDirectory()) {
          entries.push({ path: relative, kind: "dir", mode: info.mode, size: 0 })
          await visit(path, relative + "/")
        } else if (info.isFile()) {
          const file = await open(path, "r")
          try {
            const hash = createHash("sha256")
            for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
            await file.sync()
            entries.push({ path: relative, kind: "file", mode: info.mode, size: info.size, sha256: hash.digest("hex") })
          } finally { await file.close() }
        } else if (info.isSymbolicLink()) {
          const target = await readlink(path)
          entries.push({ path: relative, kind: "symlink", mode: info.mode, size: Buffer.byteLength(target), sha256: createHash("sha256").update(target).digest("hex") })
        } else if (info.isFIFO() || info.isSocket() || info.isCharacterDevice() || info.isBlockDevice()) {
          entries.push({ path: relative, kind: info.isFIFO() ? "fifo" : info.isSocket() ? "socket" : info.isCharacterDevice() ? "character-device" : "block-device", mode: info.mode, size: 0 })
        } else throw unavailable()
      }
      await flushDirectory(directory)
    }
    await visit(cwd, "")
    const manifest = JSON.stringify({ version: 1, sandboxId, operationId, entries })
    const digest = createHash("sha256").update(manifest).digest("hex")
    const directory = join(dataDir, ".stop-checkpoints")
    await mkdir(directory, { recursive: true })
    const target = join(directory, operationId + ".json")
    if (existsSync(target)) {
      if (await readFile(target, "utf8") !== manifest) throw unavailable()
    } else {
      const temporary = target + "." + randomUUID() + ".tmp"
      try {
        const file = await open(temporary, "wx", 0o600)
        try { await file.writeFile(manifest); await file.sync() } finally { await file.close() }
        await rename(temporary, target)
      } finally { await unlink(temporary).catch(() => {}) }
    }
    await flushDirectory(directory)
    await flushDirectory(dataDir)
    return "local:" + digest
  }
  const stopLocal = async (sandboxId: string, operationId: string): Promise<SandboxStopReceipt> => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(operationId)) throw unavailable()
    const key = sandboxId + ":" + operationId
    stopStages.set(key, "quiesce")
    stopping.add(sandboxId)
    const session = await sessions.get(sandboxId)
    session?.coordinator.stop("Sandbox stopping")
    // Scope cleanup uses the SDK's supervisor: TERM, bounded KILL, then observed
    // process-tree vacancy, including children from concurrent exec requests.
    stopStages.set(key, "compute-stop")
    for (const owned of [...(processes.get(sandboxId) ?? [])]) await release(sandboxId, owned)
    if (processes.get(sandboxId)?.size) throw unavailable()
    stopStages.set(key, "previous-processes")
    reconcilePrevious(sandboxId)
    stopStages.set(key, "workspace-flush")
    const checkpointId = await checkpointLocal(sandboxId, operationId)
    stopStages.set(key, "receipt")
    return { sandboxId, operationId, checkpointKind: "local", checkpointId, computeStopped: true }
  }
  const terminal: SandboxTerminalBridge = {
    stop: (sandboxId, operationId) => Effect.tryPromise({
      try: () => {
        const key = sandboxId + ":" + operationId
        let request = stopRequests.get(key)
        if (!request) { request = stopLocal(sandboxId, operationId).catch((error) => { stopRequests.delete(key); throw error }); stopRequests.set(key, request) }
        return request
      }, catch: (error) => error instanceof HubTransportError ? error : unavailable(),
    }).pipe(
      Effect.tapError(() => Effect.logWarning("sh.local.stop.failed").pipe(Effect.annotateLogs({ sandboxId, operationId, stage: stopStages.get(sandboxId + ":" + operationId) ?? "unknown" }))),
      Effect.withSpan("sh.local.stop"),
    ),
    exec: (sandboxId, command, timeoutMs = 15_000) => Effect.tryPromise({
      try: async () => {
        const started = Date.now(), session = await getOrCreateSession(sandboxId)
        const owned = await spawnOwned(sandboxId, { command: "/bin/sh", args: ["-c", command], cwd: session.cwd, env: { ...process.env, SMITHERS_SANDBOX_ID: sandboxId, SMITHERS_HUB_URL: `http://${host}:${boundPort}` } })
        try {
          const chunks: Uint8Array[] = []
          const collect = (stream: typeof owned.handle.stdout) => Stream.runForEach(stream, (bytes) => Effect.sync(() => { chunks.push(bytes) }))
          const [, , status] = await Effect.runPromise(Effect.all([
            collect(owned.handle.stdout), collect(owned.handle.stderr), ScopedProcess.status(owned.handle),
          ], { concurrency: "unbounded" }).pipe(Effect.timeout(timeoutMs)))
          const output = redactCredentials(Buffer.concat(chunks.map((bytes) => Buffer.from(bytes))).toString("utf8"))
          return { exitCode: status.code ?? 1, output, durationMs: Date.now() - started }
        } finally { await release(sandboxId, owned) }
      }, catch: (error) => error instanceof Error ? error : new Error("Local command failed"),
    }),
    screen: (sandboxId) => Effect.tryPromise({ try: async () => (await getOrCreateSession(sandboxId)).scrollback, catch: () => new Error("Local terminal unavailable") }),
    send: (sandboxId, data) => Effect.tryPromise({ try: async () => {
      const session = await getOrCreateSession(sandboxId)
      if (!stopping.has(sandboxId)) Queue.offerUnsafe(session.input, new TextEncoder().encode(data.replace(/\r/g, "\n")))
    }, catch: () => new Error("Local terminal unavailable") }),
  }

  const wss = new WebSocketServer({ noServer: true })

  const server = http.createServer(async (req, res) => {
    const url = `http://${req.headers.host ?? `${host}:${port}`}${req.url ?? "/"}`
    const chunks: Array<Buffer> = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined

    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v)
      else if (Array.isArray(v)) headers.set(k, v.join(", "))
    }

    const webReq = new Request(url, {
      method: req.method ?? "GET",
      headers,
      ...(body && req.method !== "GET" && req.method !== "HEAD" ? { body } : {}),
    })

    const apiFetcher: SiteFetcher = {
      fetch: (r) =>
        Effect.runPromise(
          handleRequest(r, {
            hub, sources,
            auth,
            terminal,
            citc: {
              handleHttp: (req, verifiedActor, options) =>
                Effect.promise(() =>
                  citcRuntime.runPromise(
                    handleCitcHubHttp(req, {
                      sessionSecret: auth.sessionSecret,
                      admission,
                      ...(verifiedActor ? { verifiedActor } : {}),
                      ...(options?.personAction ? { personAction: true as const } : {}),
                      storageBackend: "sqlite",
                    }),
                  ),
                ),
              ensureSandbox: (actorLogin, sb) =>
                runCitc(ensureCitcSandbox(actorLogin, sb, admission)),
              forkSandbox: (actorLogin, sourceSandboxId, newSb) =>
                runCitc(forkCitcSandbox(actorLogin, sourceSandboxId, newSb, admission)),
            },
            ws: {
              upgrade: () => Effect.succeed(new Response("Upgrade Required", { status: 426 })),
            },
          }),
        ),
    }

    const webRes = staticDir
      ? await handleSiteRequest(webReq, {
        ASSETS: makeDiskAssetsFetcher(staticDir),
        SH_API: apiFetcher,
      })
      : await apiFetcher.fetch(webReq)

    res.statusCode = webRes.status
    const setCookies = typeof webRes.headers.getSetCookie === "function" ? webRes.headers.getSetCookie() : []
    webRes.headers.forEach((value, key) => {
      if (key.toLowerCase() !== "set-cookie") res.setHeader(key, value)
    })
    if (setCookies.length > 0) res.setHeader("set-cookie", setCookies)
    const outBuf = Buffer.from(await webRes.arrayBuffer())
    res.end(outBuf)
  })

  server.on("upgrade", async (req, socket, head) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? `${host}:${port}`}`)
    const match = url.pathname.match(/^\/api\/sandboxes\/([^/]+)\/ws$/)
    if (!match) {
      socket.destroy()
      return
    }
    let sandboxId: string
    try {
      sandboxId = decodeURIComponent(match[1]!)
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n")
      socket.destroy()
      return
    }
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v)
      else if (Array.isArray(v)) headers.set(k, v.join(", "))
    }
    const user: User | null = await Effect.runPromise(
      authenticateRequest(new Request(url.toString(), { headers }), auth),
    )
    if (!user) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n")
      socket.destroy()
      return
    }
    const sb = await Effect.runPromise(
      hub.getSandboxForUser(user, sandboxId, false).pipe(Effect.catch(() => Effect.succeed(null))),
    )
    if (!sb) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n")
      socket.destroy()
      return
    }

    const running = await Effect.runPromise(Effect.result(requireRunningSandbox(sb)))
    if (Result.isFailure(running)) {
      socket.write("HTTP/1.1 409 Conflict\r\nConnection: close\r\n\r\n")
      socket.destroy()
      return
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      void (async () => {
      const clientId = crypto.randomUUID()
      const session = await getOrCreateSession(sandboxId)
      if (ws.readyState !== 1 || stopping.has(sandboxId)) { ws.close(1000, "Sandbox stopping"); return }
      session.coordinator.attach(
        clientId,
        {
          socket: ws,
          user,
          principal: { type: "human", id: user.id, label: user.login },
        },
        sb,
      )
      ws.on("message", (raw) => {
        try {
          const parsed = JSON.parse(raw.toString("utf8")) as TerminalClientMessage
          session.coordinator.handleClientMessage(clientId, parsed)
        } catch {
          // ignore malformed messages
        }
      })
      ws.on("close", () => {
        session.coordinator.detach(clientId)
      })
      })().catch(() => ws.close(1011, "Local terminal unavailable"))
    })
  })

  const close = async () => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    server.closeAllConnections()
    for (const sandboxId of new Set([...sessions.keys(), ...processes.keys()])) stopping.add(sandboxId)
    await Promise.allSettled([...sessions.values()])
    let cleanupFailed = false
    for (const [sandboxId, owned] of processes) {
      for (const process of [...owned]) { try { await release(sandboxId, process) } catch { cleanupFailed = true } }
    }
    sessions.clear()
    for (const client of wss.clients) { try { client.terminate() } catch { /* Already disconnected. */ } }
    wss.close()
    await closed
    await citcRuntime.dispose()
    localStorage.close()
    if (ownDataDir && !cleanupFailed) rmSync(dataDir, { recursive: true, force: true })
    if (cleanupFailed) throw unavailable()
  }

  return new Promise<{
    readonly server: http.Server
    readonly url: string
    readonly hub: HubCore
    readonly auth: AuthConfig
    readonly close: () => Promise<void>
  }>((resolve) => {
    server.listen(port, host, () => {
      const addr = server.address()
      const actualPort = typeof addr === "object" && addr ? addr.port : port
      boundPort = actualPort
      resolve({
        server,
        url: `http://${host}:${actualPort}`,
        hub,
        auth,
        close,
      })
    })
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const options = process.argv.includes("--temporary")
    ? {}
    : { dataDir: process.env.SMITHERS_SH_DATA_DIR ?? join(tmpdir(), "smithers-sh-local") }
  startLocalServer(options).then(({ url, close }) => {
    console.log(`smithers.sh local hub listening at ${url}`)
    const shutdown = () => { void close().then(() => process.exit(0)) }
    process.once("SIGTERM", shutdown)
    process.once("SIGINT", shutdown)
  })
}
