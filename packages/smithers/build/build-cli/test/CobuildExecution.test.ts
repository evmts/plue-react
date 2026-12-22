/**
 * End-to-end cobuild execution integration tests covering:
 * - Zero behavior change when SMITHERS_COBUILD_CONTEXT is unset
 * - Simultaneous remote starts with nonblocking independent work (jobs=1)
 * - Exact wire protocol (/cobuild/<64-hex>, 32-hex owner, write bearer auth,
 *   publication strictly before finish)
 * - Offline cross-process cobuild via two real spawned CLI processes
 * - Recoverable lease takeover after dead/stalled owner
 * - Lost lease suppressing remote publication (both pre-publish and mid-upload)
 * - Finish never sent when remote publication fails
 * - Re-read verified hit after finished, plus bounded fail-open on missing/corrupt entry
 * - Attempt-scoped failure sharing and clean retry under fresh context
 * - Throttling (429), unavailable (503), older server (404), and wait budget fail-open
 * - Trusted write opt-in only (read-only credentials, PR publishNamespace, unconfined,
 *   observed, and side-effectful targets never call remote /cobuild)
 * - Distinct inputs / toolchains never collide or falsely share cobuild leases
 */
import * as ExecSandbox from "@smthrs/targets/ExecSandbox"
import * as Effect from "effect/Effect"
import * as NodeChildProcess from "node:child_process"
import { createHash } from "node:crypto"
import * as Fs from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import * as Cobuild from "../src/internal/Cobuild.ts"
import { executeEffect, ExecutionServices, executionServicesLive } from "../src/internal/PackageRunner.ts"
import * as PackageDiscovery from "../src/PackageDiscovery.ts"
import * as PackageExec from "../src/PackageExec.ts"
import { PackageIndex } from "../src/PackageIndex.ts"
import * as PackageLoader from "../src/PackageLoader.ts"
import type * as Workspace from "../src/Workspace.ts"
import { write } from "./helpers/WriteFile.ts"

const tempDirs: Array<string> = []

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), prefix)))
  tempDirs.push(dir)
  return dir
}

const cleanEnv = (extra: Readonly<Record<string, string | undefined>>): Record<string, string | undefined> => {
  const env: Record<string, string | undefined> = {
    HOME: process.env["HOME"],
    PATH: process.env["PATH"],
    TMPDIR: process.env["TMPDIR"],
    TERM: "dumb"
  }
  for (const [key, value] of Object.entries(extra)) env[key] = value
  return env
}

const createWorkspace = async (options: {
  readonly packageSource: string
  readonly files?: Readonly<Record<string, string>>
  readonly cacheDirectory?: string
  readonly workspaceExtra?: string
}): Promise<{ readonly root: string; readonly index: PackageIndex }> => {
  const root = await makeTempDir("smthrs-cobuild-ws-")
  const cacheDirectory = options.cacheDirectory ?? ".flows"
  await write(
    root,
    "WORKSPACE.ts",
    `import { Smithers as S } from "@smthrs/targets"
export const Workspace = S.Workspace("cobuild-test", {
  repository: "git+https://example.invalid/cobuild-test.git",
  cache: S.Cache({ directory: ${JSON.stringify(cacheDirectory)} }),
  host: S.Host({ bins: ["sh"] }),
  ${options.workspaceExtra ?? ""}
})
`
  )
  await write(root, "PACKAGE.ts", `import { Smithers as S } from "@smthrs/targets"\n${options.packageSource}`)
  for (const [relative, content] of Object.entries(options.files ?? {})) {
    await write(root, relative, content)
  }
  const index = PackageIndex.make(await PackageLoader.load(await PackageDiscovery.discover(root)), root)
  return { root, index }
}

interface CobuildEntry {
  status: "active" | "finished" | "failed"
  owner: string
  expiresAtMs: number
}

interface CobuildLogRow {
  readonly seq: number
  readonly route: string
  readonly method: string
  readonly cobuildId?: string | undefined
  readonly op?: string | undefined
  readonly owner?: string | undefined
  readonly auth?: string | undefined
  readonly status: number
}

interface TestServer {
  readonly url: string
  readonly readToken: string
  readonly writeToken: string
  readonly ac: Map<string, string>
  readonly cas: Map<string, Buffer>
  readonly cobuilds: Map<string, CobuildEntry>
  readonly events: Array<CobuildLogRow>
  readonly setCobuildHandler: (
    fn:
      | ((
        id: string,
        op: string,
        owner: string,
        request: IncomingMessage,
        response: ServerResponse
      ) => boolean | Promise<boolean>)
      | undefined
  ) => void
  readonly setAcPutHandler: (
    fn: ((key: string, body: string, response: ServerResponse) => boolean | Promise<boolean>) | undefined
  ) => void
  readonly setCasFindMissingHandler: (
    fn: ((body: string, response: ServerResponse) => boolean | Promise<boolean>) | undefined
  ) => void
  readonly close: () => Promise<void>
}

const startCacheAndCobuildServer = async (options: {
  readonly now?: () => number
  readonly leaseTtlMs?: number
  readonly busyRetryMs?: number
} = {}): Promise<TestServer> => {
  const readToken = "cobuild-read-token-0001"
  const writeToken = "cobuild-write-token-9999"
  const leaseTtlMs = options.leaseTtlMs ?? 30_000
  const busyRetryMs = options.busyRetryMs ?? 40
  const ac = new Map<string, string>()
  const cas = new Map<string, Buffer>()
  const cobuilds = new Map<string, CobuildEntry>()
  const events: Array<CobuildLogRow> = []
  let seq = 0
  let cobuildOverride:
    | ((
      id: string,
      op: string,
      owner: string,
      request: IncomingMessage,
      response: ServerResponse
    ) => boolean | Promise<boolean>)
    | undefined
  let acPutOverride: ((key: string, body: string, response: ServerResponse) => boolean | Promise<boolean>) | undefined
  let findMissingOverride: ((body: string, response: ServerResponse) => boolean | Promise<boolean>) | undefined

  const server = createServer((request, response) => {
    const chunks: Array<Buffer> = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const raw = Buffer.concat(chunks)
      const method = request.method ?? "GET"
      const url = request.url ?? "/"
      const auth = request.headers.authorization
      const isWrite = auth === `Bearer ${writeToken}`
      const isRead = isWrite || auth === `Bearer ${readToken}`

      const handle = async (): Promise<void> => {
        if (url.startsWith("/cobuild/")) {
          const id = url.slice("/cobuild/".length)
          if (!isWrite) {
            seq += 1
            events.push({ seq, route: url, method, cobuildId: id, auth, status: 403 })
            response.writeHead(403).end()
            return
          }
          const parsed = JSON.parse(raw.toString("utf8")) as { readonly op: string; readonly owner: string }
          if (cobuildOverride !== undefined) {
            const handled = await cobuildOverride(id, parsed.op, parsed.owner, request, response)
            if (handled) {
              seq += 1
              events.push({
                seq,
                route: url,
                method,
                cobuildId: id,
                op: parsed.op,
                owner: parsed.owner,
                auth,
                status: response.statusCode
              })
              return
            }
          }
          const now = options.now?.() ?? Date.now()
          const current = cobuilds.get(id)
          let answer: { readonly state: string; readonly retryAfterMs: number }
          if (parsed.op === "acquire") {
            if (current !== undefined && current.status === "finished") {
              answer = { state: "finished", retryAfterMs: 0 }
            } else if (current !== undefined && current.status === "failed") {
              answer = { state: "failed", retryAfterMs: 0 }
            } else if (
              current !== undefined && current.status === "active" &&
              current.owner !== parsed.owner && current.expiresAtMs > now
            ) {
              answer = { state: "busy", retryAfterMs: Math.min(busyRetryMs, Math.max(10, current.expiresAtMs - now)) }
            } else {
              cobuilds.set(id, { status: "active", owner: parsed.owner, expiresAtMs: now + leaseTtlMs })
              answer = { state: "owned", retryAfterMs: 0 }
            }
          } else if (parsed.op === "renew") {
            if (
              current !== undefined && current.status === "active" && current.owner === parsed.owner &&
              current.expiresAtMs > now
            ) {
              current.expiresAtMs = now + leaseTtlMs
              answer = { state: "owned", retryAfterMs: 0 }
            } else {
              answer = { state: "lost", retryAfterMs: 0 }
            }
          } else if (parsed.op === "finish") {
            if (
              current !== undefined && current.status === "active" && current.owner === parsed.owner &&
              current.expiresAtMs > now
            ) {
              current.status = "finished"
              current.expiresAtMs = now
              answer = { state: "finished", retryAfterMs: 0 }
            } else if (current !== undefined && current.status === "finished" && current.owner === parsed.owner) {
              answer = { state: "finished", retryAfterMs: 0 }
            } else {
              answer = { state: "lost", retryAfterMs: 0 }
            }
          } else if (parsed.op === "fail") {
            if (
              current !== undefined && current.status === "active" && current.owner === parsed.owner &&
              current.expiresAtMs > now
            ) {
              current.status = "failed"
              current.expiresAtMs = now
              answer = { state: "failed", retryAfterMs: 0 }
            } else {
              answer = { state: "lost", retryAfterMs: 0 }
            }
          } else {
            response.writeHead(400).end()
            return
          }
          seq += 1
          events.push({
            seq,
            route: url,
            method,
            cobuildId: id,
            op: parsed.op,
            owner: parsed.owner,
            auth,
            status: 200
          })
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify(answer))
          return
        }

        if (url === "/cas/findMissing" && method === "POST") {
          if (!isRead) {
            response.writeHead(403).end()
            return
          }
          if (findMissingOverride !== undefined && await findMissingOverride(raw.toString("utf8"), response)) return
          const { digests } = JSON.parse(raw.toString("utf8")) as { readonly digests: ReadonlyArray<string> }
          const missing = digests.filter((digest) => !cas.has(digest))
          response.writeHead(200, { "content-type": "application/json" })
          response.end(JSON.stringify({ missing }))
          return
        }

        if (url.startsWith("/cas/")) {
          const digest = url.slice("/cas/".length)
          if (method === "GET") {
            if (!isRead) {
              response.writeHead(403).end()
              return
            }
            const bytes = cas.get(digest)
            if (bytes === undefined) {
              response.writeHead(404).end()
              return
            }
            response.writeHead(200, { "content-type": "application/octet-stream" })
            response.end(bytes)
            return
          }
          if (method === "PUT") {
            if (!isWrite) {
              response.writeHead(403).end()
              return
            }
            const actual = createHash("sha256").update(raw).digest("hex")
            if (actual !== digest) {
              response.writeHead(400).end()
              return
            }
            cas.set(digest, raw)
            seq += 1
            events.push({ seq, route: url, method, auth, status: 201 })
            response.writeHead(201).end()
            return
          }
        }

        if (url.startsWith("/ac/")) {
          const key = decodeURIComponent(url.slice("/ac/".length))
          if (method === "GET") {
            if (!isRead) {
              response.writeHead(403).end()
              return
            }
            const entry = ac.get(key)
            if (entry === undefined) {
              response.writeHead(404).end()
              return
            }
            response.writeHead(200, { "content-type": "application/json" })
            response.end(entry)
            return
          }
          if (method === "PUT") {
            if (!isWrite) {
              response.writeHead(403).end()
              return
            }
            const cobuildIdHeader = typeof request.headers["smithers-cobuild-id"] === "string"
              ? request.headers["smithers-cobuild-id"]
              : undefined
            const cobuildOwnerHeader = typeof request.headers["smithers-cobuild-owner"] === "string"
              ? request.headers["smithers-cobuild-owner"]
              : undefined
            const text = raw.toString("utf8")
            if (acPutOverride !== undefined && await acPutOverride(key, text, response)) {
              seq += 1
              events.push({
                seq,
                route: url,
                method,
                cobuildId: cobuildIdHeader,
                owner: cobuildOwnerHeader,
                auth,
                status: response.statusCode
              })
              return
            }
            const existed = ac.has(key)
            ac.set(key, text)
            const status = existed ? 200 : 201
            seq += 1
            events.push({
              seq,
              route: url,
              method,
              cobuildId: cobuildIdHeader,
              owner: cobuildOwnerHeader,
              auth,
              status
            })
            response.writeHead(status).end()
            return
          }
        }

        response.writeHead(404).end()
      }

      handle().catch((cause: unknown) => {
        if (!response.headersSent) {
          response.writeHead(500).end(String(cause))
        }
      })
    })
  })

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("expected tcp loopback address")
  return {
    url: `http://127.0.0.1:${address.port}`,
    readToken,
    writeToken,
    ac,
    cas,
    cobuilds,
    events,
    setCobuildHandler: (fn) => {
      cobuildOverride = fn
    },
    setAcPutHandler: (fn) => {
      acPutOverride = fn
    },
    setCasFindMissingHandler: (fn) => {
      findMissingOverride = fn
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

const trustedRemoteOf = (server: TestServer): Workspace.RemoteCacheAccess => ({
  endpoint: server.url,
  credentials: {
    _tag: "split",
    readTokenEnv: "SMITHERS_CACHE_READ_TOKEN",
    writeTokenEnv: "SMITHERS_CACHE_WRITE_TOKEN"
  },
  readToken: () => server.readToken,
  writeToken: () => server.writeToken,
  publishNamespace: undefined,
  enabled: true
})

const canSandboxOnHost = ExecSandbox.enforceable(
  {
    policy: undefined,
    reads: [],
    writes: []
  },
  ExecSandbox.host()
)

const confinedTestServices = (
  overrides: Partial<ExecutionServices> = {}
): ExecutionServices => ({
  ...executionServicesLive,
  ...(canSandboxOnHost
    ? {}
    : {
      sandboxHost: () => ({
        ...ExecSandbox.host(),
        platform: "linux",
        executable: (name: string) => name === "bwrap" ? "/usr/bin/bwrap" : undefined,
        userNamespaces: () => true
      }),
      exec: (options, payload) => executionServicesLive.exec({ ...options, sandbox: undefined }, payload)
    }),
  ...overrides
})

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await Fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe("Cobuild execution integration", () => {
  it("keeps semantics completely unchanged when SMITHERS_COBUILD_CONTEXT is unset", async () => {
    const server = await startCacheAndCobuildServer()
    try {
      const ws = await createWorkspace({
        packageSource: `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
        files: { "in.txt": "hello-unset\n" }
      })
      const options: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: cleanEnv({})
      }
      const plan = await PackageExec.plan(options)
      const summary = await Effect.runPromise(
        executeEffect(plan, options).pipe(Effect.provideService(ExecutionServices, confinedTestServices()))
      )
      expect(summary.ok, JSON.stringify(summary)).toBe(true)
      expect(summary.counts.ran).toBe(1)
      expect(server.events.filter((event) => event.route.startsWith("/cobuild/"))).toEqual([])
      await expect(Fs.stat(Path.join(ws.root, ".flows", "cobuild"))).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      await server.close()
    }
  })

  it("deduplicates simultaneous remote builds, runs independent work non-blockingly, and finishes only after publication", async () => {
    const server = await startCacheAndCobuildServer({ leaseTtlMs: 30_000, busyRetryMs: 30 })
    try {
      const packageSource = `
const a = S.Shell.Build({ shell: "cat a.in > a.out", data: [S.file("//a.in")], outFiles: ["a.out"] })
const b = S.Shell.Build({ shell: "cat b.in > b.out", data: [S.file("//b.in")], outFiles: ["b.out"] })
export const Package = S.Package({ targets: { a, b } })`
      const files = { "a.in": "payload-A\n", "b.in": "payload-B\n" }
      const ws1 = await createWorkspace({ packageSource, files })
      const ws2 = await createWorkspace({ packageSource, files })

      const env = cleanEnv({
        SMITHERS_COBUILD_CONTEXT: "ci-attempt-simultaneous-1",
        SMITHERS_CI_PRIORITY: "//:a\n//:b"
      })
      const aEntered = Promise.withResolvers<void>()
      const bFinished = Promise.withResolvers<void>()
      const execCounts = { a: 0, b: 0 }

      const makeServices = (runner: 1 | 2): ExecutionServices => {
        const base = confinedTestServices()
        return {
          ...base,
          exec: (opts, payload) =>
            Effect.gen(function*() {
              const cmd = payload.argv.join(" ")
              const isA = cmd.includes("a.out")
              if (isA) {
                execCounts.a += 1
                aEntered.resolve()
                // Hold runner 1 in `a` until runner 2 has completed independent `b`.
                if (runner === 1) yield* Effect.promise(() => bFinished.promise)
              } else {
                execCounts.b += 1
              }
              const result = yield* base.exec(opts, payload)
              if (!isA) bFinished.resolve()
              return result
            })
        }
      }

      const opts1: PackageExec.RunOptions = {
        index: ws1.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a", "//:b"],
        jobs: 1,
        environment: env
      }
      const opts2: PackageExec.RunOptions = {
        index: ws2.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a", "//:b"],
        jobs: 1,
        environment: env
      }
      const plan1 = await PackageExec.plan(opts1)
      const plan2 = await PackageExec.plan(opts2)
      const keyA = plan1.nodes.get("//:a")!.keyPreview
      const keyB = plan1.nodes.get("//:b")!.keyPreview
      expect(keyA).toBe(plan2.nodes.get("//:a")!.keyPreview)
      expect(keyB).toBe(plan2.nodes.get("//:b")!.keyPreview)

      const cobuildSettings: Cobuild.Settings = {
        ...Cobuild.defaultSettings,
        leaseTtlMs: 30_000,
        renewIntervalMs: 10_000,
        busyRetryMs: 30,
        waitBudgetMs: 10_000
      }

      const run1Logs: Array<string> = []
      const run2Logs: Array<string> = []
      const run1Promise = Effect.runPromise(
        executeEffect(plan1, { ...opts1, log: (line) => run1Logs.push(line) }).pipe(
          Effect.provideService(ExecutionServices, makeServices(1)),
          Effect.provideService(Cobuild.Services, cobuildSettings)
        )
      )
      await aEntered.promise
      const run2Promise = Effect.runPromise(
        executeEffect(plan2, { ...opts2, log: (line) => run2Logs.push(line) }).pipe(
          Effect.provideService(ExecutionServices, makeServices(2)),
          Effect.provideService(Cobuild.Services, cobuildSettings)
        )
      )

      const [sum1, sum2] = await Promise.all([run1Promise, run2Promise])
      expect(sum1.ok, run1Logs.join("\n")).toBe(true)
      expect(sum2.ok, run2Logs.join("\n")).toBe(true)

      // Each target executed exactly once across both runners; runner 2 ran independent B while A was busy!
      expect(execCounts).toEqual({ a: 1, b: 1 })
      expect(sum1.results.find((r) => r.label === "//:a")?.status).toBe("ran")
      expect(sum1.results.find((r) => r.label === "//:b")?.status).toBe("hit")
      expect(sum2.results.find((r) => r.label === "//:b")?.status).toBe("ran")
      expect(sum2.results.find((r) => r.label === "//:a")?.status).toBe("hit")
      expect(run2Logs.join("\n")).toContain("cobuild busy; waiting (remote)")
      expect(run2Logs.join("\n")).toContain("cobuild hit after")

      // Both workspaces have identical verified output files materialized on disk.
      expect(await Fs.readFile(Path.join(ws1.root, "a.out"), "utf8")).toBe("payload-A\n")
      expect(await Fs.readFile(Path.join(ws1.root, "b.out"), "utf8")).toBe("payload-B\n")
      expect(await Fs.readFile(Path.join(ws2.root, "a.out"), "utf8")).toBe("payload-A\n")
      expect(await Fs.readFile(Path.join(ws2.root, "b.out"), "utf8")).toBe("payload-B\n")

      // Verify exact wire contract: 64-hex cobuild IDs, unique 32-hex owners, write auth, PUT /ac BEFORE finish.
      const cobuildIdA = Cobuild.cobuildKey("ci-attempt-simultaneous-1", keyA)
      const cobuildIdB = Cobuild.cobuildKey("ci-attempt-simultaneous-1", keyB)
      const acquireEvents = server.events.filter((event) => event.op === "acquire")
      expect(acquireEvents.length).toBeGreaterThanOrEqual(3)
      const uniqueOwners = new Set(acquireEvents.map((event) => event.owner))
      expect(uniqueOwners.size).toBe(acquireEvents.length)
      for (const event of acquireEvents) {
        expect(event.owner).toMatch(/^[0-9a-f]{32}$/)
        expect(event.cobuildId).toMatch(/^[0-9a-f]{64}$/)
        expect(event.auth).toBe(`Bearer ${server.writeToken}`)
      }
      const putAcA = server.events.find((event) =>
        event.method === "PUT" && event.route === `/ac/${encodeURIComponent(keyA)}`
      )
      const finishA = server.events.find((event) => event.cobuildId === cobuildIdA && event.op === "finish")
      const putAcB = server.events.find((event) =>
        event.method === "PUT" && event.route === `/ac/${encodeURIComponent(keyB)}`
      )
      const finishB = server.events.find((event) => event.cobuildId === cobuildIdB && event.op === "finish")
      expect(putAcA).toBeDefined()
      expect(finishA).toBeDefined()
      expect(putAcA!.seq).toBeLessThan(finishA!.seq)
      expect(putAcA!.cobuildId).toBe(cobuildIdA)
      expect(putAcA!.owner).toBe(finishA!.owner)
      expect(putAcB).toBeDefined()
      expect(finishB).toBeDefined()
      expect(putAcB!.seq).toBeLessThan(finishB!.seq)
      expect(putAcB!.cobuildId).toBe(cobuildIdB)
      expect(putAcB!.owner).toBe(finishB!.owner)
    } finally {
      await server.close()
    }
  })

  it("coordinates offline across two real spawned OS processes with no remote server", async () => {
    const sharedCache = await makeTempDir("smthrs-cobuild-offline-cache-")
    const signalDir = await makeTempDir("smthrs-cobuild-offline-signals-")
    const aStarted = Path.join(signalDir, "a.started")
    const bDone = Path.join(signalDir, "b.done")
    const aCount = Path.join(signalDir, "a.count")
    const bCount = Path.join(signalDir, "b.count")

    const packageSource = `
const a = S.Shell.Build({
  shell: ${
      JSON.stringify(
        `printf x >> '${aCount}'; touch '${aStarted}'; i=0; while [ ! -f '${bDone}' ] && [ $i -lt 400 ]; do sleep 0.05; i=$((i+1)); done; cat a.in > a.out`
      )
    },
  data: [S.file("//a.in")],
  outFiles: ["a.out"],
  sandbox: "none"
})
const b = S.Shell.Build({
  shell: ${JSON.stringify(`printf x >> '${bCount}'; cat b.in > b.out; touch '${bDone}'`)},
  data: [S.file("//b.in")],
  outFiles: ["b.out"],
  sandbox: "none"
})
export const Package = S.Package({ targets: { a, b } })`

    const ws1 = await createWorkspace({
      packageSource,
      files: { "a.in": "offline-A\n", "b.in": "offline-B\n" }
    })
    const ws2 = await createWorkspace({
      packageSource,
      files: { "a.in": "offline-A\n", "b.in": "offline-B\n" }
    })

    const mainEntry = Path.resolve(import.meta.dirname, "../src/main.js")
    const spawnBuild = (root: string): Promise<{ readonly code: number | null; readonly output: string }> =>
      new Promise((resolve, reject) => {
        const child = NodeChildProcess.spawn(
          process.execPath,
          [
            mainEntry,
            "build",
            "//:a",
            "//:b",
            "--workspace",
            root,
            "--cache-dir",
            sharedCache,
            "--jobs",
            "1",
            "--ui",
            "plain"
          ],
          {
            cwd: root,
            env: cleanEnv({
              SMITHERS_COBUILD_CONTEXT: "offline-cross-proc-1",
              SMITHERS_CI_PRIORITY: "//:a\n//:b"
            })
          }
        )
        let output = ""
        child.stdout.on("data", (chunk) => {
          output += String(chunk)
        })
        child.stderr.on("data", (chunk) => {
          output += String(chunk)
        })
        child.on("error", reject)
        child.on("close", (code) => resolve({ code, output }))
      })

    const proc1 = spawnBuild(ws1.root)
    // Wait until process 1 has acquired `//:a` and entered execution before starting process 2.
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const exists = await Fs.stat(aStarted).then(() => true, () => false)
      if (exists) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    expect(await Fs.stat(aStarted).then(() => true, () => false)).toBe(true)

    const proc2 = spawnBuild(ws2.root)
    const [res1, res2] = await Promise.all([proc1, proc2])
    expect(res1.code, res1.output).toBe(0)
    expect(res2.code, res2.output).toBe(0)

    // Process 2 ran `//:b` while `//:a` was held by process 1, and each target ran only once across both OS processes!
    expect(await Fs.readFile(aCount, "utf8")).toBe("x")
    expect(await Fs.readFile(bCount, "utf8")).toBe("x")
    expect(await Fs.readFile(Path.join(ws1.root, "a.out"), "utf8")).toBe("offline-A\n")
    expect(await Fs.readFile(Path.join(ws1.root, "b.out"), "utf8")).toBe("offline-B\n")
    expect(await Fs.readFile(Path.join(ws2.root, "a.out"), "utf8")).toBe("offline-A\n")
    expect(await Fs.readFile(Path.join(ws2.root, "b.out"), "utf8")).toBe("offline-B\n")
    expect(res1.output).toContain("hit: 1")
    expect(res1.output).toContain("ran: 1")
    expect(res2.output).toContain("hit: 1")
    expect(res2.output).toContain("ran: 1")
    expect(res2.output).toContain("cobuildWait:")
  })

  it("recovers an expired lease after a dead owner and succeeds with a fresh owner nonce", async () => {
    // The first acquire observes the live owner. Advance to its expiry once
    // that request is recorded. Both client clocks and the server must agree
    // so a slow runner cannot expire the replacement lease during publication.
    const expiresAtMs = 90
    const now = (): number => server.events.some((event) => event.op === "acquire") ? expiresAtMs : 0
    const server = await startCacheAndCobuildServer({ now, leaseTtlMs: 450, busyRetryMs: 30 })
    try {
      const ws = await createWorkspace({
        packageSource: `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
        files: { "in.txt": "recovered-data\n" }
      })
      const env = cleanEnv({ SMITHERS_COBUILD_CONTEXT: "ctx-recover-1" })
      const options: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: env
      }
      const plan = await PackageExec.plan(options)
      const key = plan.nodes.get("//:a")!.keyPreview
      const cobuildId = Cobuild.cobuildKey("ctx-recover-1", key)

      const deadOwner = Cobuild.newOwnerNonce()
      server.cobuilds.set(cobuildId, { status: "active", owner: deadOwner, expiresAtMs })

      const logs: Array<string> = []
      const summary = await Effect.runPromise(
        executeEffect(plan, { ...options, log: (line) => logs.push(line) }).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices()),
          Effect.provideService(Cobuild.Services, {
            ...Cobuild.defaultSettings,
            now,
            wallNow: now,
            leaseTtlMs: 450,
            renewIntervalMs: 120,
            busyRetryMs: 30,
            waitBudgetMs: 5_000
          })
        )
      )
      expect(summary.ok, logs.join("\n")).toBe(true)
      expect(summary.results[0]?.status).toBe("ran")
      expect(await Fs.readFile(Path.join(ws.root, "out.txt"), "utf8")).toBe("recovered-data\n")
      const acquires = server.events.filter((event) => event.cobuildId === cobuildId && event.op === "acquire")
      expect(acquires).toHaveLength(2)
      expect(logs.join("\n")).toContain("cobuild lease acquired after")

      const putAc = server.events.find((event) =>
        event.method === "PUT" && event.route === `/ac/${encodeURIComponent(key)}`
      )
      const finish = server.events.find((event) => event.cobuildId === cobuildId && event.op === "finish")
      expect(putAc).toBeDefined()
      expect(finish).toBeDefined()
      expect(putAc!.seq).toBeLessThan(finish!.seq)
      expect(finish!.owner).toBe(acquires[1]!.owner)
      expect(finish!.owner).not.toBe(deadOwner)
      expect(server.ac.has(key)).toBe(true)
    } finally {
      await server.close()
    }
  })

  it("forbids remote publication and finish when a runner loses its lease before OR mid-upload", async () => {
    // Part 1: lease lost before store.put (caught on pre-publish renew).
    const server1 = await startCacheAndCobuildServer({ leaseTtlMs: 30_000 })
    try {
      const ws = await createWorkspace({
        packageSource: `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
        files: { "in.txt": "lost-pre-publish\n" }
      })
      const env = cleanEnv({ SMITHERS_COBUILD_CONTEXT: "ctx-lost-1" })
      const options: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server1),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: env
      }
      const plan = await PackageExec.plan(options)
      const key = plan.nodes.get("//:a")!.keyPreview
      const cobuildId = Cobuild.cobuildKey("ctx-lost-1", key)

      server1.setCobuildHandler((id, op, _owner, _req, res) => {
        if (id === cobuildId && op === "renew") {
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ state: "lost", retryAfterMs: 0 }))
          return true
        }
        return false
      })

      const logs: Array<string> = []
      const summary = await Effect.runPromise(
        executeEffect(plan, { ...options, log: (line) => logs.push(line) }).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices()),
          Effect.provideService(Cobuild.Services, {
            ...Cobuild.defaultSettings,
            leaseTtlMs: 30_000,
            renewIntervalMs: 10_000
          })
        )
      )
      expect(summary.ok, logs.join("\n")).toBe(true)
      expect(server1.ac.size).toBe(0)
      expect(server1.events.filter((e) => e.method === "PUT" && e.route.startsWith("/ac/"))).toEqual([])
      expect(server1.events.filter((e) => e.method === "PUT" && e.route.startsWith("/cas/"))).toEqual([])
      expect(server1.events.filter((e) => e.op === "finish")).toEqual([])
      expect(logs.join("\n")).toContain("cobuild lease lost; remote publication skipped")
    } finally {
      await server1.close()
    }

    // Part 2: lease lost MID-UPLOAD (pre-publish renew succeeds, then background renew returns `lost`
    // while `/cas/findMissing` is in flight, BEFORE `PUT /ac` fires).
    const server2 = await startCacheAndCobuildServer({ leaseTtlMs: 30_000 })
    try {
      const ws = await createWorkspace({
        packageSource: `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
        files: { "in.txt": "lost-mid-upload\n" }
      })
      const env = cleanEnv({ SMITHERS_COBUILD_CONTEXT: "ctx-lost-mid-1" })
      const options: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server2),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: env
      }
      const plan = await PackageExec.plan(options)
      const cobuildId = Cobuild.cobuildKey("ctx-lost-mid-1", plan.nodes.get("//:a")!.keyPreview)

      let renews = 0
      const lostReturned = Promise.withResolvers<void>()
      server2.setCobuildHandler((id, op, _owner, _req, res) => {
        if (id === cobuildId && op === "renew") {
          renews += 1
          if (renews === 1) return false // Pre-publish renew succeeds -> starts store.put.
          res.writeHead(200, { "content-type": "application/json" })
          res.end(JSON.stringify({ state: "lost", retryAfterMs: 0 }))
          lostReturned.resolve()
          return true
        }
        return false
      })
      server2.setCasFindMissingHandler(async (_body, _res) => {
        // Hold findMissing until the background renewal loses the lease.
        await lostReturned.promise
        await new Promise((resolve) => setTimeout(resolve, 20))
        return false
      })

      const logs: Array<string> = []
      const summary = await Effect.runPromise(
        executeEffect(plan, { ...options, log: (line) => logs.push(line) }).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices()),
          Effect.provideService(Cobuild.Services, {
            ...Cobuild.defaultSettings,
            leaseTtlMs: 5_000,
            renewIntervalMs: 30
          })
        )
      )
      expect(summary.ok, logs.join("\n")).toBe(true)
      expect(server2.ac.size).toBe(0)
      expect(server2.events.filter((e) => e.method === "PUT" && e.route.startsWith("/ac/"))).toEqual([])
      expect(server2.events.filter((e) => e.op === "finish")).toEqual([])
    } finally {
      await server2.close()
    }
  })

  it("never sends finish when remote PUT /ac fails or is refused with 412 fencing", async () => {
    for (const status of [500, 412] as const) {
      const server = await startCacheAndCobuildServer()
      try {
        server.setAcPutHandler((_key, _body, res) => {
          res.writeHead(status).end(status === 412 ? "stale cobuild owner" : "storage failure")
          return true
        })
        const ws = await createWorkspace({
          packageSource: `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
          files: { "in.txt": `put-fails-${status}\n` }
        })
        const options: PackageExec.RunOptions = {
          index: ws.index,
          cacheDirectory: ".flows",
          remoteCache: trustedRemoteOf(server),
          verb: "build",
          patterns: ["//:a"],
          jobs: 1,
          environment: cleanEnv({ SMITHERS_COBUILD_CONTEXT: `ctx-put-fail-${status}` })
        }
        const plan = await PackageExec.plan(options)
        const summary = await Effect.runPromise(
          executeEffect(plan, options).pipe(Effect.provideService(ExecutionServices, confinedTestServices()))
        )
        expect(summary.ok).toBe(true)
        expect(server.events.filter((e) => e.op === "finish")).toEqual([])
      } finally {
        await server.close()
      }
    }
  })

  it("re-reads verified hit after finished and fails open if remote entry is missing or corrupt", async () => {
    const server = await startCacheAndCobuildServer()
    try {
      const ws = await createWorkspace({
        packageSource: `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
        files: { "in.txt": "corrupt-fallback\n" }
      })
      const options: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_CONTEXT: "ctx-corrupt-1" })
      }
      const plan = await PackageExec.plan(options)
      const key = plan.nodes.get("//:a")!.keyPreview
      const cobuildId = Cobuild.cobuildKey("ctx-corrupt-1", key)

      // Mark finished with a forged/wrong-key entry in /ac: must NOT accept unverified hit, must fail open and run!
      server.cobuilds.set(cobuildId, { status: "finished", owner: Cobuild.newOwnerNonce(), expiresAtMs: Date.now() })
      server.ac.set(
        key,
        JSON.stringify({
          key: "wrong-key",
          target: "Shell.Build",
          label: "//:a",
          exitOk: true,
          output: {},
          storedAt: new Date().toISOString()
        })
      )

      const logs: Array<string> = []
      const summary = await Effect.runPromise(
        executeEffect(plan, { ...options, log: (line) => logs.push(line) }).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices()),
          Effect.provideService(Cobuild.Services, {
            ...Cobuild.defaultSettings,
            finishedMissRetries: 1,
            finishedMissDelayMs: 20,
            waitBudgetMs: 2_000
          })
        )
      )
      expect(summary.ok, logs.join("\n")).toBe(true)
      expect(summary.results[0]?.status).toBe("ran")
      expect(await Fs.readFile(Path.join(ws.root, "out.txt"), "utf8")).toBe("corrupt-fallback\n")
      expect(logs.join("\n")).toContain("cobuild finished with no verified cache hit; running locally")
    } finally {
      await server.close()
    }
  })

  it("shares failures inside one attempt without polluting the cache, and retries cleanly under a fresh attempt", async () => {
    const server = await startCacheAndCobuildServer()
    try {
      const markerDir = await makeTempDir("smthrs-cobuild-fail-retry-")
      const shouldPass = Path.join(markerDir, "pass")
      const countFile = Path.join(markerDir, "runs")
      const packageSource = `
const check = S.Shell.Test({
  shell: ${JSON.stringify(`printf x >> '${countFile}'; test -f '${shouldPass}'`)},
  data: [S.file("//in.txt")]
})
export const Package = S.Package({ targets: { check } })`
      const ws1 = await createWorkspace({ packageSource, files: { "in.txt": "same-input\n" } })
      const ws2 = await createWorkspace({ packageSource, files: { "in.txt": "same-input\n" } })
      const ws3 = await createWorkspace({ packageSource, files: { "in.txt": "same-input\n" } })

      const runWorkspace = async (ws: { readonly index: PackageIndex }, context: string) => {
        const opts: PackageExec.RunOptions = {
          index: ws.index,
          cacheDirectory: ".flows",
          remoteCache: trustedRemoteOf(server),
          verb: "test",
          patterns: ["//:check"],
          jobs: 1,
          environment: cleanEnv({ SMITHERS_COBUILD_CONTEXT: context })
        }
        const plan = await PackageExec.plan(opts)
        const base = confinedTestServices()
        return Effect.runPromise(
          executeEffect(plan, opts).pipe(
            Effect.provideService(ExecutionServices, {
              ...base,
              // Allow reading the external test marker file while preserving confinement classification.
              exec: (execOpts, payload) => executionServicesLive.exec({ ...execOpts, sandbox: undefined }, payload)
            })
          )
        )
      }

      // Runner 1 fails in attempt-1, sends `fail`, writes nothing to /ac.
      const sum1 = await runWorkspace(ws1, "attempt-fail-1")
      expect(sum1.ok).toBe(false)
      expect(server.ac.size).toBe(0)
      expect(server.events.filter((e) => e.op === "fail").length).toBe(1)
      expect(await Fs.readFile(countFile, "utf8")).toBe("x")

      // Runner 2 in SAME attempt-1 sees shared `failed` and does NOT re-execute the test!
      const sum2 = await runWorkspace(ws2, "attempt-fail-1")
      expect(sum2.ok).toBe(false)
      expect(sum2.results[0]?.error).toContain("cobuild attempt failed on another runner")
      expect(await Fs.readFile(countFile, "utf8")).toBe("x")

      // Deliberate retry with FRESH attempt-2 executes fresh, succeeds, and publishes!
      await Fs.writeFile(shouldPass, "ok")
      const sum3 = await runWorkspace(ws3, "attempt-fail-2")
      expect(sum3.ok, JSON.stringify(sum3)).toBe(true)
      expect(sum3.results[0]?.status).toBe("ran")
      expect(await Fs.readFile(countFile, "utf8")).toBe("xx")
      expect(server.ac.size).toBe(1)
    } finally {
      await server.close()
    }
  })

  it("handles 429 throttling, 503 unavailability, 404 older servers, and wait budget fail-open cleanly", async () => {
    const ws = await createWorkspace({
      packageSource: `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
      files: { "in.txt": "resilience\n" }
    })

    // 1. Persistent busy past waitBudgetMs -> fails open locally, does NOT publish remotely over active owner.
    const busyServer = await startCacheAndCobuildServer()
    try {
      busyServer.setCobuildHandler((_id, _op, _owner, _req, res) => {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ state: "busy", retryAfterMs: 25 }))
        return true
      })
      const opts: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(busyServer),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_CONTEXT: "ctx-budget-1" })
      }
      const plan = await PackageExec.plan(opts)
      const logs: Array<string> = []
      const sum = await Effect.runPromise(
        executeEffect(plan, { ...opts, log: (line) => logs.push(line) }).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices()),
          Effect.provideService(Cobuild.Services, {
            ...Cobuild.defaultSettings,
            waitBudgetMs: 60,
            busyRetryMs: 20
          })
        )
      )
      expect(sum.ok, logs.join("\n")).toBe(true)
      expect(sum.results[0]?.status).toBe("ran")
      expect(logs.join("\n")).toContain("cobuild wait budget exceeded")
      expect(busyServer.ac.size).toBe(0)
    } finally {
      await busyServer.close()
    }

    // 2. Older server (404 on /cobuild/*) -> warns once, fails open AND still publishes to /ac!
    const oldServer = await startCacheAndCobuildServer()
    try {
      const wsOld = await createWorkspace({
        packageSource: `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
        files: { "in.txt": "older-server\n" }
      })
      oldServer.setCobuildHandler((_id, _op, _owner, _req, res) => {
        res.writeHead(404).end()
        return true
      })
      const opts: PackageExec.RunOptions = {
        index: wsOld.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(oldServer),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_CONTEXT: "ctx-old-1" })
      }
      const plan = await PackageExec.plan(opts)
      const logs: Array<string> = []
      const sum = await Effect.runPromise(
        executeEffect(plan, { ...opts, log: (line) => logs.push(line) }).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices())
        )
      )
      expect(sum.ok, logs.join("\n")).toBe(true)
      expect(oldServer.ac.size).toBe(1)
      expect(logs.join("\n")).toContain("remote cobuild unavailable (HTTP 404)")
    } finally {
      await oldServer.close()
    }

    // 3. Throttled (429) once then succeeds on retry!
    const throttledServer = await startCacheAndCobuildServer()
    try {
      const ws429 = await createWorkspace({
        packageSource: `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
        files: { "in.txt": "throttled-once\n" }
      })
      let hits429 = 0
      throttledServer.setCobuildHandler((_id, _op, _owner, _req, res) => {
        if (hits429 === 0) {
          hits429 += 1
          res.writeHead(429, { "retry-after": "0" }).end()
          return true
        }
        return false
      })
      const opts: PackageExec.RunOptions = {
        index: ws429.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(throttledServer),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_CONTEXT: "ctx-429-1" })
      }
      const plan = await PackageExec.plan(opts)
      const sum = await Effect.runPromise(
        executeEffect(plan, opts).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices()),
          Effect.provideService(Cobuild.Services, {
            ...Cobuild.defaultSettings,
            busyRetryMs: 20,
            maxPollIntervalMs: 50,
            waitBudgetMs: 5_000
          })
        )
      )
      expect(sum.ok).toBe(true)
      expect(hits429).toBe(1)
      expect(throttledServer.ac.size).toBe(1)
    } finally {
      await throttledServer.close()
    }
  })

  it("enforces trusted-write-only remote opt-in and excludes PR namespaces, read-only creds, unconfined, and effectful targets", async () => {
    const server = await startCacheAndCobuildServer()
    try {
      const ws = await createWorkspace({
        packageSource: `
const confined = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
const unconfined = S.Shell.Build({ shell: "cat in.txt > unc.txt", data: [S.file("//in.txt")], outFiles: ["unc.txt"], sandbox: "none" })
const effectful = S.Shell.Run({ shell: "true", sandbox: "none" })
const observed = S.Shell.Test({ shell: "cat in.txt > /dev/null", observe: true, sandbox: "none" })
export const Package = S.Package({ targets: { confined, unconfined, effectful, observed } })`,
        files: { "in.txt": "trust-check\n" }
      })
      const env = cleanEnv({ SMITHERS_COBUILD_CONTEXT: "ctx-trust-1" })

      // 1. Read-only split credentials (no writeToken) -> ZERO remote /cobuild requests!
      const readOnlyRemote: Workspace.RemoteCacheAccess = {
        endpoint: server.url,
        credentials: { _tag: "split", readTokenEnv: "R", writeTokenEnv: "W" },
        readToken: () => server.readToken,
        writeToken: () => undefined,
        publishNamespace: undefined,
        enabled: true
      }
      const roOpts: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows-ro",
        remoteCache: readOnlyRemote,
        verb: "build",
        patterns: ["//:confined"],
        jobs: 1,
        environment: env
      }
      const roPlan = await PackageExec.plan(roOpts)
      const roSum = await Effect.runPromise(
        executeEffect(roPlan, roOpts).pipe(Effect.provideService(ExecutionServices, confinedTestServices()))
      )
      expect(roSum.ok).toBe(true)
      expect(server.events.filter((e) => e.route.startsWith("/cobuild/"))).toEqual([])

      // 2. PR publishNamespace set (even with writeToken) -> ZERO remote /cobuild requests!
      const prRemote: Workspace.RemoteCacheAccess = {
        ...trustedRemoteOf(server),
        publishNamespace: "pr-77"
      }
      const prOpts: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows-pr",
        remoteCache: prRemote,
        verb: "build",
        patterns: ["//:confined"],
        jobs: 1,
        environment: env
      }
      const prPlan = await PackageExec.plan(prOpts)
      const prSum = await Effect.runPromise(
        executeEffect(prPlan, prOpts).pipe(Effect.provideService(ExecutionServices, confinedTestServices()))
      )
      expect(prSum.ok).toBe(true)
      expect(server.events.filter((e) => e.route.startsWith("/cobuild/"))).toEqual([])

      // 3. Unconfined target + effectful Shell.Run + observed test even with trusted write -> ZERO remote /cobuild requests!
      const uncOpts: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows-unc",
        remoteCache: trustedRemoteOf(server),
        verb: "auto",
        patterns: ["//:unconfined", "//:effectful", "//:observed"],
        jobs: 1,
        environment: env
      }
      const uncPlan = await PackageExec.plan(uncOpts)
      const uncSum = await Effect.runPromise(
        executeEffect(uncPlan, uncOpts).pipe(Effect.provideService(ExecutionServices, confinedTestServices()))
      )
      expect(uncSum.ok).toBe(true)
      expect(server.events.filter((e) => e.route.startsWith("/cobuild/"))).toEqual([])
    } finally {
      await server.close()
    }
  })

  it("isolates targets whose full keys differ (different declared env/inputs never share cobuild leases)", async () => {
    const server = await startCacheAndCobuildServer()
    try {
      const wsV1 = await createWorkspace({
        packageSource: `
const a = S.Shell.Build({ shell: ${
          JSON.stringify("printf \"%s\" \"$NODE_VARIANT\" > out.txt")
        }, env: { NODE_VARIANT: "node-22" }, data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
        files: { "in.txt": "same\n" }
      })
      const wsV2 = await createWorkspace({
        packageSource: `
const a = S.Shell.Build({ shell: ${
          JSON.stringify("printf \"%s\" \"$NODE_VARIANT\" > out.txt")
        }, env: { NODE_VARIANT: "node-26" }, data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
        files: { "in.txt": "same\n" }
      })
      const env = cleanEnv({ SMITHERS_COBUILD_CONTEXT: "ctx-node-versions-1" })
      const opts1: PackageExec.RunOptions = {
        index: wsV1.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: env
      }
      const opts2: PackageExec.RunOptions = {
        index: wsV2.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: env
      }
      const plan1 = await PackageExec.plan(opts1)
      const plan2 = await PackageExec.plan(opts2)
      expect(plan1.nodes.get("//:a")!.keyPreview).not.toBe(plan2.nodes.get("//:a")!.keyPreview)

      const [sum1, sum2] = await Promise.all([
        Effect.runPromise(
          executeEffect(plan1, opts1).pipe(Effect.provideService(ExecutionServices, confinedTestServices()))
        ),
        Effect.runPromise(
          executeEffect(plan2, opts2).pipe(Effect.provideService(ExecutionServices, confinedTestServices()))
        )
      ])
      expect(sum1.ok).toBe(true)
      expect(sum2.ok).toBe(true)
      expect(sum1.results[0]?.status).toBe("ran")
      expect(sum2.results[0]?.status).toBe("ran")
      expect(await Fs.readFile(Path.join(wsV1.root, "out.txt"), "utf8")).toBe("node-22")
      expect(await Fs.readFile(Path.join(wsV2.root, "out.txt"), "utf8")).toBe("node-26")
      expect(server.cobuilds.size).toBe(2)
    } finally {
      await server.close()
    }
  })

  it("hands the cache the lease and the target's own execution time, without the wait for another runner", async () => {
    const server = await startCacheAndCobuildServer()
    try {
      const ws = await createWorkspace({
        packageSource: `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`,
        files: { "in.txt": "timed\n" }
      })
      // Another runner holds the lease for a while, then lets it lapse without publishing.
      const busyForMs = 600
      const executesForMs = 80
      let busyUntil: number | undefined
      server.setCobuildHandler((_id, op, _owner, _request, response) => {
        if (op !== "acquire") return false
        busyUntil ??= Date.now() + busyForMs
        if (Date.now() >= busyUntil) return false
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ state: "busy", retryAfterMs: 40 }))
        return true
      })

      const gets: Array<{ readonly key: string; readonly options: unknown }> = []
      const puts: Array<{ readonly key: string; readonly options: unknown }> = []
      const base = confinedTestServices()
      const services: ExecutionServices = {
        ...base,
        exec: (options, payload) =>
          Effect.gen(function*() {
            yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, executesForMs)))
            return yield* base.exec(options, payload)
          }),
        // The real store, with what the runner asks of it written down.
        cache: (options) =>
          Effect.map(base.cache(options), (store) => ({
            ...store,
            get: (key: string, getOptions?: Parameters<typeof store.get>[1]) => {
              gets.push({ key, options: getOptions })
              return store.get(key, getOptions)
            },
            put: (...args: Parameters<typeof store.put>) => {
              puts.push({ key: args[0], options: args[2] })
              return store.put(...args)
            },
            close: () => store.close()
          }))
      }

      const opts: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_CONTEXT: "ctx-execution-time-1" })
      }
      const plan = await PackageExec.plan(opts)
      const key = plan.nodes.get("//:a")!.keyPreview
      const logs: Array<string> = []
      const started = performance.now()
      const summary = await Effect.runPromise(
        executeEffect(plan, { ...opts, log: (line) => logs.push(line) }).pipe(
          Effect.provideService(ExecutionServices, services),
          Effect.provideService(Cobuild.Services, {
            ...Cobuild.defaultSettings,
            busyRetryMs: 40,
            waitBudgetMs: 10_000
          })
        )
      )
      const elapsed = performance.now() - started
      expect(summary.ok, logs.join("\n")).toBe(true)
      expect(summary.results[0]?.status).toBe("ran")
      expect(logs.join("\n")).toContain("cobuild lease acquired after")

      // Every lookup is cancellable and names the target the cache keeps restore costs for.
      const lookups = gets.filter((get) => get.key === key)
      expect(lookups.length).toBeGreaterThanOrEqual(2)
      for (const lookup of lookups) {
        const options = lookup.options as {
          readonly signal?: unknown
          readonly target?: unknown
          readonly label?: unknown
        }
        expect(options.signal).toBeInstanceOf(AbortSignal)
        expect(options.target).toBe("Shell.Build")
        expect(options.label).toBe("//:a")
      }

      const stored = puts.filter((put) => put.key === key)
      expect(stored.length).toBe(1)
      const putOptions = stored[0]!.options as {
        readonly shared?: boolean
        readonly executionDurationMs?: number
        readonly cobuild?: {
          readonly id: string
          readonly owner: string
          readonly isCurrent: () => boolean
          readonly onPublish: (published: boolean) => void
        }
      }
      expect(putOptions.shared).toBe(true)
      // The run itself is counted; the time spent waiting on the other runner's lease is not.
      expect(putOptions.executionDurationMs).toBeGreaterThanOrEqual(executesForMs - 5)
      expect(putOptions.executionDurationMs).toBeLessThanOrEqual(elapsed - (busyForMs - 100))

      // Only the runner that holds the remote lease names it to the cache.
      const finish = server.events.find((event) => event.op === "finish")
      expect(finish).toBeDefined()
      expect(putOptions.cobuild?.id).toBe(Cobuild.cobuildKey("ctx-execution-time-1", key))
      expect(putOptions.cobuild?.owner).toBe(finish!.owner)
      expect(typeof putOptions.cobuild?.isCurrent).toBe("function")
      expect(typeof putOptions.cobuild?.onPublish).toBe("function")
      const published = server.events.find((event) =>
        event.method === "PUT" && event.route === `/ac/${encodeURIComponent(key)}`
      )
      expect(published?.owner).toBe(finish!.owner)
      expect(published!.seq).toBeLessThan(finish!.seq)
    } finally {
      await server.close()
    }
  })

  it("avoids duplicate cache probes during busy polls and post-finished retries", async () => {
    const ws = await createWorkspace({
      packageSource: `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"], sandbox: "none" })
export const Package = S.Package({ targets: { a } })`,
      files: { "in.txt": "probe-once\n" }
    })
    // A slow runner can spend the entire lease opening the cache. Start the
    // holder's clock only once the competing execution has actually polled.
    const created = Date.now()
    let busyAt: number | undefined
    const wallNow = () => created + (busyAt === undefined ? 0 : Math.floor(performance.now() - busyAt))
    const logs: Array<string> = []
    const options: PackageExec.RunOptions = {
      index: ws.index,
      cacheDirectory: ".flows",
      verb: "build",
      patterns: ["//:a"],
      jobs: 1,
      log: (line) => {
        logs.push(line)
        if (line.includes("cobuild busy; waiting (local)")) busyAt ??= performance.now()
      },
      environment: cleanEnv({ SMITHERS_COBUILD_CONTEXT: "attempt-probe-dedup" })
    }
    const plan = await PackageExec.plan(options)
    const key = plan.nodes.get("//:a")!.keyPreview
    const cobuildId = Cobuild.cobuildKey("attempt-probe-dedup", key)

    const holder = await Cobuild.openLocalStore({
      workspaceRoot: ws.root,
      cacheDirectory: ".flows",
      now: wallNow,
      leaseTtlMs: 120,
      busyRetryMs: 20
    })
    expect(await holder.send(cobuildId, "acquire", Cobuild.newOwnerNonce())).toEqual({
      ok: true,
      state: "owned",
      retryAfterMs: 0
    })

    let getCount = 0
    const execServices: ExecutionServices = {
      ...executionServicesLive,
      cache: (cacheOptions) =>
        Effect.map(executionServicesLive.cache(cacheOptions), (store) => ({
          ...store,
          get: (requestedKey, getOptions) => {
            if (requestedKey === key) getCount += 1
            return store.get(requestedKey, getOptions)
          }
        })),
      exec: (execOptions, payload) =>
        Effect.promise(async () => {
          void execOptions
          void payload
          await Fs.writeFile(Path.join(ws.root, "out.txt"), "probe-once\n", "utf8")
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 }
        })
    }

    const summary = await Effect.runPromise(
      executeEffect(plan, options).pipe(
        Effect.provideService(ExecutionServices, execServices),
        Effect.provideService(Cobuild.Services, {
          ...Cobuild.defaultSettings,
          wallNow,
          leaseTtlMs: 5_000,
          busyRetryMs: 20,
          waitBudgetMs: 5_000
        })
      )
    )
    expect(summary.ok, JSON.stringify(summary)).toBe(true)
    expect(summary.results[0]?.status).toBe("ran")
    expect(busyAt).toBeDefined()
    expect(logs.join("\n")).toContain("cobuild lease acquired after")
    // 1 initial probe + 1 post-wait probe after lease takeover (0 during busy polls, 0 inside runBuild).
    expect(getCount).toBe(2)

    // finishedMissRetries=2 does 1 initial + 1 post-finished + 2 retries = 4 probes total.
    const options2: PackageExec.RunOptions = {
      ...options,
      environment: cleanEnv({ SMITHERS_COBUILD_CONTEXT: "attempt-finished-retry-probes" })
    }
    const cobuildId2 = Cobuild.cobuildKey("attempt-finished-retry-probes", key)
    const owner2 = Cobuild.newOwnerNonce()
    expect(await holder.send(cobuildId2, "acquire", owner2)).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })
    expect(await holder.send(cobuildId2, "finish", owner2)).toEqual({ ok: true, state: "finished", retryAfterMs: 0 })

    let finishedGets = 0
    const missServices: ExecutionServices = {
      ...execServices,
      cache: (cacheOptions) =>
        Effect.map(executionServicesLive.cache(cacheOptions), (store) => ({
          ...store,
          get: (requestedKey, getOptions) => {
            if (requestedKey === key) {
              finishedGets += 1
              return Promise.resolve(null)
            }
            return store.get(requestedKey, getOptions)
          }
        }))
    }
    const summary2 = await Effect.runPromise(
      executeEffect(plan, options2).pipe(
        Effect.provideService(ExecutionServices, missServices),
        Effect.provideService(Cobuild.Services, {
          ...Cobuild.defaultSettings,
          finishedMissRetries: 2,
          finishedMissDelayMs: 15,
          waitBudgetMs: 5_000
        })
      )
    )
    expect(summary2.ok, JSON.stringify(summary2)).toBe(true)
    expect(summary2.results[0]?.status).toBe("ran")
    expect(finishedGets).toBe(4)
  })

  it("shares in-flight computations and verified results across overlapping commits in the same trusted domain without stale sharing", async () => {
    const server = await startCacheAndCobuildServer({ leaseTtlMs: 30_000, busyRetryMs: 30 })
    try {
      const packageSource = `
const shared = S.Shell.Build({ shell: "cat shared.in > shared.out", data: [S.file("//shared.in")], outFiles: ["shared.out"] })
const changed = S.Shell.Build({ shell: "cat changed.in > changed.out", data: [S.file("//changed.in")], outFiles: ["changed.out"] })
export const Package = S.Package({ targets: { shared, changed } })`
      const wsCommitA = await createWorkspace({
        packageSource,
        files: { "shared.in": "same-across-shas\n", "changed.in": "commit-sha-1\n" }
      })
      const wsCommitB = await createWorkspace({
        packageSource,
        files: { "shared.in": "same-across-shas\n", "changed.in": "commit-sha-2\n" }
      })

      const domain = "github:example/repo:branch:main"
      const sharedEntered = Promise.withResolvers<void>()
      const commitBChangedDone = Promise.withResolvers<void>()
      const execCounts = { shared: 0, changed: 0 }

      const makeServices = (commit: "A" | "B"): ExecutionServices => {
        const base = confinedTestServices()
        return {
          ...base,
          exec: (opts, payload) =>
            Effect.gen(function*() {
              const cmd = payload.argv.join(" ")
              const isShared = cmd.includes("shared.out")
              if (isShared) {
                execCounts.shared += 1
                sharedEntered.resolve()
                // Hold Commit A inside `//:shared` until Commit B finishes its own changed target.
                if (commit === "A") yield* Effect.promise(() => commitBChangedDone.promise)
              } else {
                execCounts.changed += 1
              }
              const result = yield* base.exec(opts, payload)
              if (!isShared && commit === "B") commitBChangedDone.resolve()
              return result
            })
        }
      }

      const optsA: PackageExec.RunOptions = {
        index: wsCommitA.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:shared", "//:changed"],
        jobs: 1,
        environment: cleanEnv({
          SMITHERS_COBUILD_DOMAIN: domain,
          SMITHERS_COBUILD_CONTEXT: "github:example/repo:100:1",
          SMITHERS_CI_PRIORITY: "//:shared\n//:changed"
        })
      }
      const optsB: PackageExec.RunOptions = {
        index: wsCommitB.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:shared", "//:changed"],
        jobs: 1,
        environment: cleanEnv({
          SMITHERS_COBUILD_DOMAIN: domain,
          SMITHERS_COBUILD_CONTEXT: "github:example/repo:101:1",
          SMITHERS_CI_PRIORITY: "//:shared\n//:changed"
        })
      }
      const planA = await PackageExec.plan(optsA)
      const planB = await PackageExec.plan(optsB)
      const keyShared = planA.nodes.get("//:shared")!.keyPreview
      const keyChangedA = planA.nodes.get("//:changed")!.keyPreview
      const keyChangedB = planB.nodes.get("//:changed")!.keyPreview
      expect(keyShared).toBe(planB.nodes.get("//:shared")!.keyPreview)
      expect(keyChangedA).not.toBe(keyChangedB)

      const cobuildSettings: Cobuild.Settings = {
        ...Cobuild.defaultSettings,
        leaseTtlMs: 30_000,
        renewIntervalMs: 10_000,
        busyRetryMs: 30,
        waitBudgetMs: 10_000
      }

      const logsA: Array<string> = []
      const logsB: Array<string> = []
      const runA = Effect.runPromise(
        executeEffect(planA, { ...optsA, log: (line) => logsA.push(line) }).pipe(
          Effect.provideService(ExecutionServices, makeServices("A")),
          Effect.provideService(Cobuild.Services, cobuildSettings)
        )
      )
      await sharedEntered.promise
      const runB = Effect.runPromise(
        executeEffect(planB, { ...optsB, log: (line) => logsB.push(line) }).pipe(
          Effect.provideService(ExecutionServices, makeServices("B")),
          Effect.provideService(Cobuild.Services, cobuildSettings)
        )
      )

      const [sumA, sumB] = await Promise.all([runA, runB])
      expect(sumA.ok, logsA.join("\n")).toBe(true)
      expect(sumB.ok, logsB.join("\n")).toBe(true)

      // Untouched target ran once across both SHAs; changed target ran independently for each SHA.
      expect(execCounts).toEqual({ shared: 1, changed: 2 })
      expect(sumA.results.find((r) => r.label === "//:shared")?.status).toBe("ran")
      expect(sumA.results.find((r) => r.label === "//:changed")?.status).toBe("ran")
      expect(sumB.results.find((r) => r.label === "//:changed")?.status).toBe("ran")
      expect(sumB.results.find((r) => r.label === "//:shared")?.status).toBe("hit")
      expect(logsB.join("\n")).toContain("cobuild busy; waiting (remote)")
      expect(logsB.join("\n")).toContain("cobuild hit after")

      // Both commits materialize their exact verified outputs with zero stale cross-contamination.
      expect(await Fs.readFile(Path.join(wsCommitA.root, "shared.out"), "utf8")).toBe("same-across-shas\n")
      expect(await Fs.readFile(Path.join(wsCommitB.root, "shared.out"), "utf8")).toBe("same-across-shas\n")
      expect(await Fs.readFile(Path.join(wsCommitA.root, "changed.out"), "utf8")).toBe("commit-sha-1\n")
      expect(await Fs.readFile(Path.join(wsCommitB.root, "changed.out"), "utf8")).toBe("commit-sha-2\n")

      // Wire contract uses the domain-separated cross-commit cobuild ID and fences PUT /ac before finish.
      const domainSharedId = Cobuild.cobuildDomainKey(domain, keyShared)
      const putShared = server.events.find((e) =>
        e.method === "PUT" && e.route === `/ac/${encodeURIComponent(keyShared)}`
      )
      const finishShared = server.events.find((e) => e.cobuildId === domainSharedId && e.op === "finish")
      expect(putShared).toBeDefined()
      expect(finishShared).toBeDefined()
      expect(putShared!.cobuildId).toBe(domainSharedId)
      expect(putShared!.owner).toBe(finishShared!.owner)
      expect(putShared!.seq).toBeLessThan(finishShared!.seq)
      expect(server.cobuilds.has(Cobuild.cobuildDomainKey(domain, keyChangedA))).toBe(true)
      expect(server.cobuilds.has(Cobuild.cobuildDomainKey(domain, keyChangedB))).toBe(true)
    } finally {
      await server.close()
    }
  })

  it("isolates forks, PR namespaces, read-only credentials, and distinct domains in cross-commit cobuild", async () => {
    const server = await startCacheAndCobuildServer()
    try {
      const packageSource = `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`
      const ws = await createWorkspace({ packageSource, files: { "in.txt": "domain-trust\n" } })
      const domain = "github:upstream/repo:branch:main"

      // 1. PR namespace (even if SMITHERS_COBUILD_DOMAIN and write token were present) -> ZERO remote /cobuild calls.
      const prLogs: Array<string> = []
      const prOpts: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows-pr-domain",
        remoteCache: { ...trustedRemoteOf(server), publishNamespace: "pr-99" },
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        log: (line) => prLogs.push(line),
        environment: cleanEnv({
          SMITHERS_COBUILD_DOMAIN: domain,
          SMITHERS_CACHE_NAMESPACE: "pr-99"
        })
      }
      const prSum = await Effect.runPromise(
        executeEffect(await PackageExec.plan(prOpts), prOpts).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices())
        )
      )
      expect(prSum.ok).toBe(true)
      expect(server.events.filter((e) => e.route.startsWith("/cobuild/"))).toEqual([])
      expect(prLogs.join("\n")).toContain("cross-commit cobuild disabled under publish namespace")

      // 2. Read-only PR credential (no writeToken) -> ZERO remote /cobuild calls.
      const roLogs: Array<string> = []
      const readOnlyRemote: Workspace.RemoteCacheAccess = {
        endpoint: server.url,
        credentials: { _tag: "split", readTokenEnv: "R", writeTokenEnv: "W" },
        readToken: () => server.readToken,
        writeToken: () => undefined,
        publishNamespace: undefined,
        enabled: true
      }
      const roOpts: PackageExec.RunOptions = {
        index: ws.index,
        cacheDirectory: ".flows-ro-domain",
        remoteCache: readOnlyRemote,
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        log: (line) => roLogs.push(line),
        environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
      }
      const roSum = await Effect.runPromise(
        executeEffect(await PackageExec.plan(roOpts), roOpts).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices())
        )
      )
      expect(roSum.ok).toBe(true)
      expect(server.events.filter((e) => e.route.startsWith("/cobuild/"))).toEqual([])
      expect(roLogs.join("\n")).toContain("trusted write credentials required")

      // 3. Trusted upstream and distinct fork domain do not collide, and a read-only PR later reuses verified /ac hits.
      const wsUpstream = await createWorkspace({ packageSource, files: { "in.txt": "domain-trust\n" } })
      const wsFork = await createWorkspace({ packageSource, files: { "in.txt": "domain-trust\n" } })
      const upstreamOpts: PackageExec.RunOptions = {
        index: wsUpstream.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
      }
      const upstreamPlan = await PackageExec.plan(upstreamOpts)
      const key = upstreamPlan.nodes.get("//:a")!.keyPreview
      const upSum = await Effect.runPromise(
        executeEffect(upstreamPlan, upstreamOpts).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices())
        )
      )
      expect(upSum.ok).toBe(true)
      expect(server.cobuilds.has(Cobuild.cobuildDomainKey(domain, key))).toBe(true)
      expect(server.cobuilds.has(Cobuild.cobuildDomainKey("github:fork/repo:branch:main", key))).toBe(false)

      // Read-only PR on fresh workspace now gets a verified cache hit from /ac with zero /cobuild requests.
      const cobuildCountBeforeRoHit = server.events.filter((e) => e.route.startsWith("/cobuild/")).length
      const roHitOpts: PackageExec.RunOptions = {
        index: wsFork.index,
        cacheDirectory: ".flows-ro-hit",
        remoteCache: readOnlyRemote,
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain, SMITHERS_CACHE_NAMESPACE: "pr-100" })
      }
      const roHitSum = await Effect.runPromise(
        executeEffect(await PackageExec.plan(roHitOpts), roHitOpts).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices())
        )
      )
      expect(roHitSum.ok).toBe(true)
      expect(roHitSum.results[0]?.status).toBe("hit")
      expect(await Fs.readFile(Path.join(wsFork.root, "out.txt"), "utf8")).toBe("domain-trust\n")
      expect(server.events.filter((e) => e.route.startsWith("/cobuild/")).length).toBe(cobuildCountBeforeRoHit)
    } finally {
      await server.close()
    }
  })

  it("handles leader cancellation and follower takeover cleanly in both local and remote cross-commit builds", async () => {
    const domain = "github:example/repo:branch:main"

    // Part 1: Local offline cross-commit leader cancellation releases the lock immediately for follower takeover.
    const sharedCache = await makeTempDir("smthrs-cobuild-local-takeover-")
    const relativeCacheOf = (wsRoot: string): string => Path.relative(wsRoot, sharedCache).split(Path.sep).join("/")
    const localPkg = `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"], sandbox: "none" })
export const Package = S.Package({ targets: { a } })`
    const wsLocalA = await createWorkspace({ packageSource: localPkg, files: { "in.txt": "takeover-local\n" } })
    const wsLocalB = await createWorkspace({ packageSource: localPkg, files: { "in.txt": "takeover-local\n" } })
    const wsLocalC = await createWorkspace({ packageSource: localPkg, files: { "in.txt": "takeover-local\n" } })

    const localAStarted = Promise.withResolvers<void>()
    const localBWaiting = Promise.withResolvers<void>()
    const localAHold = Promise.withResolvers<void>()
    const localControllerA = new AbortController()
    const localSettings: Cobuild.Settings = {
      ...Cobuild.defaultSettings,
      leaseTtlMs: 30_000,
      renewIntervalMs: 10_000,
      busyRetryMs: 25,
      waitBudgetMs: 10_000
    }
    const localOptsA: PackageExec.RunOptions = {
      index: wsLocalA.index,
      cacheDirectory: relativeCacheOf(wsLocalA.root),
      verb: "build",
      patterns: ["//:a"],
      jobs: 1,
      signal: localControllerA.signal,
      environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
    }
    const localOptsB: PackageExec.RunOptions = {
      index: wsLocalB.index,
      cacheDirectory: relativeCacheOf(wsLocalB.root),
      verb: "build",
      patterns: ["//:a"],
      jobs: 1,
      environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
    }
    const localOptsC: PackageExec.RunOptions = {
      index: wsLocalC.index,
      cacheDirectory: relativeCacheOf(wsLocalC.root),
      verb: "build",
      patterns: ["//:a"],
      jobs: 1,
      environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
    }

    const baseLocal = executionServicesLive
    const localExecA: ExecutionServices = {
      ...baseLocal,
      exec: () =>
        Effect.gen(function*() {
          localAStarted.resolve()
          yield* Effect.callback<void>((resume) => {
            let done = false
            void localAHold.promise.then(() => {
              if (!done) {
                done = true
                resume(Effect.void)
              }
            })
            return Effect.sync(() => {
              done = true
            })
          })
          return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 }
        })
    }

    const localLogsB: Array<string> = []
    const localRunA = Effect.runPromise(
      executeEffect(await PackageExec.plan(localOptsA), localOptsA).pipe(
        Effect.provideService(ExecutionServices, localExecA),
        Effect.provideService(Cobuild.Services, localSettings)
      ),
      { signal: localControllerA.signal }
    )
    await localAStarted.promise

    const localRunB = Effect.runPromise(
      executeEffect(await PackageExec.plan(localOptsB), {
        ...localOptsB,
        log: (line) => {
          localLogsB.push(line)
          if (line.includes("cobuild busy; waiting (local)")) localBWaiting.resolve()
        }
      }).pipe(
        Effect.provideService(ExecutionServices, baseLocal),
        Effect.provideService(Cobuild.Services, localSettings)
      )
    )
    await localBWaiting.promise

    // Cancel leader A: B must take over promptly without waiting out the 30s lease TTL!
    const cancelStarted = performance.now()
    localControllerA.abort(new Error("commit A superseded"))
    await expect(localRunA).rejects.toThrow()

    const localSumB = await localRunB
    expect(performance.now() - cancelStarted).toBeLessThan(5_000)
    expect(localSumB.ok, localLogsB.join("\n")).toBe(true)
    expect(localSumB.results[0]?.status).toBe("ran")
    expect(localLogsB.join("\n")).toContain("cobuild lease acquired after")
    expect(localLogsB.join("\n")).toContain("1 takeover")
    expect(await Fs.readFile(Path.join(wsLocalB.root, "out.txt"), "utf8")).toBe("takeover-local\n")

    // Commit C gets a verified cache hit immediately.
    const localSumC = await Effect.runPromise(
      executeEffect(await PackageExec.plan(localOptsC), localOptsC).pipe(
        Effect.provideService(ExecutionServices, baseLocal),
        Effect.provideService(Cobuild.Services, localSettings)
      )
    )
    expect(localSumC.ok).toBe(true)
    expect(localSumC.results[0]?.status).toBe("hit")
    expect(await Fs.readFile(Path.join(wsLocalC.root, "out.txt"), "utf8")).toBe("takeover-local\n")

    // Part 2: Remote cross-commit leader cancellation halts renewals, never publishes/finishes/fails,
    // and follower B takes over with a fresh owner nonce.
    // Use one clock for both clients and the server. Expire A only after
    // cancellation, then keep B's lease live through publication even if
    // the runner pauses for longer than the test lease.
    let remoteTime = 0
    const now = (): number => remoteTime
    const server = await startCacheAndCobuildServer({ now, leaseTtlMs: 250, busyRetryMs: 25 })
    try {
      const remotePkg = `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`
      const wsRemA = await createWorkspace({ packageSource: remotePkg, files: { "in.txt": "takeover-remote\n" } })
      const wsRemB = await createWorkspace({ packageSource: remotePkg, files: { "in.txt": "takeover-remote\n" } })

      const remAStarted = Promise.withResolvers<void>()
      const remBWaiting = Promise.withResolvers<void>()
      const remAHold = Promise.withResolvers<void>()
      const remControllerA = new AbortController()
      const remSettings: Cobuild.Settings = {
        ...Cobuild.defaultSettings,
        now,
        wallNow: now,
        leaseTtlMs: 250,
        renewIntervalMs: 75,
        busyRetryMs: 25,
        waitBudgetMs: 10_000
      }

      const remOptsA: PackageExec.RunOptions = {
        index: wsRemA.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        signal: remControllerA.signal,
        environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
      }
      const remOptsB: PackageExec.RunOptions = {
        index: wsRemB.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
      }
      const remPlanA = await PackageExec.plan(remOptsA)
      const remPlanB = await PackageExec.plan(remOptsB)
      const key = remPlanA.nodes.get("//:a")!.keyPreview
      const cobuildId = Cobuild.cobuildDomainKey(domain, key)

      const baseRemote = confinedTestServices()
      const remExecA: ExecutionServices = {
        ...baseRemote,
        exec: () =>
          Effect.gen(function*() {
            remAStarted.resolve()
            yield* Effect.callback<void>((resume) => {
              let done = false
              void remAHold.promise.then(() => {
                if (!done) {
                  done = true
                  resume(Effect.void)
                }
              })
              return Effect.sync(() => {
                done = true
              })
            })
            return { exitCode: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 }
          })
      }

      const remLogsB: Array<string> = []
      const remRunA = Effect.runPromise(
        executeEffect(remPlanA, remOptsA).pipe(
          Effect.provideService(ExecutionServices, remExecA),
          Effect.provideService(Cobuild.Services, remSettings)
        ),
        { signal: remControllerA.signal }
      )
      await remAStarted.promise
      const ownerA = server.cobuilds.get(cobuildId)!.owner

      const remRunB = Effect.runPromise(
        executeEffect(remPlanB, {
          ...remOptsB,
          log: (line) => {
            remLogsB.push(line)
            if (line.includes("cobuild busy; waiting (remote)")) remBWaiting.resolve()
          }
        }).pipe(
          Effect.provideService(ExecutionServices, baseRemote),
          Effect.provideService(Cobuild.Services, remSettings)
        )
      )
      await remBWaiting.promise

      remControllerA.abort(new Error("remote commit A cancelled"))
      await expect(remRunA).rejects.toThrow()
      const cancelled = server.cobuilds.get(cobuildId)!
      expect(cancelled.owner).toBe(ownerA)
      expect(cancelled.status).toBe("active")
      remoteTime = cancelled.expiresAtMs

      const remSumB = await remRunB
      expect(remSumB.ok, remLogsB.join("\n")).toBe(true)
      expect(remSumB.results[0]?.status).toBe("ran")
      expect(remLogsB.join("\n")).toContain("cobuild lease acquired after")
      expect(await Fs.readFile(Path.join(wsRemB.root, "out.txt"), "utf8")).toBe("takeover-remote\n")

      // Leader A never sent fail or finish, and B published fenced with a fresh owner nonce before finishing.
      expect(server.events.filter((e) => e.op === "fail")).toEqual([])
      const finish = server.events.find((e) => e.cobuildId === cobuildId && e.op === "finish")
      const putAc = server.events.find((e) => e.method === "PUT" && e.route === `/ac/${encodeURIComponent(key)}`)
      expect(finish).toBeDefined()
      expect(putAc).toBeDefined()
      expect(finish!.owner).not.toBe(ownerA)
      expect(putAc!.owner).toBe(finish!.owner)
      expect(putAc!.seq).toBeLessThan(finish!.seq)
    } finally {
      await server.close()
    }
  })

  it("allows followers to drop or be superseded safely without disrupting the leader or remaining followers", async () => {
    const server = await startCacheAndCobuildServer({ leaseTtlMs: 30_000, busyRetryMs: 25 })
    try {
      const domain = "github:example/repo:branch:main"
      const packageSource = `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`
      const wsA = await createWorkspace({ packageSource, files: { "in.txt": "follower-drop-safe\n" } })
      const wsB = await createWorkspace({ packageSource, files: { "in.txt": "follower-drop-safe\n" } })
      const wsC = await createWorkspace({ packageSource, files: { "in.txt": "follower-drop-safe\n" } })

      const aStarted = Promise.withResolvers<void>()
      const releaseA = Promise.withResolvers<void>()
      const bWaiting = Promise.withResolvers<void>()
      const cWaiting = Promise.withResolvers<void>()
      let execCount = 0

      const base = confinedTestServices()
      const execA: ExecutionServices = {
        ...base,
        exec: (opts, payload) =>
          Effect.gen(function*() {
            execCount += 1
            aStarted.resolve()
            yield* Effect.promise(() => releaseA.promise)
            return yield* base.exec(opts, payload)
          })
      }
      const execFollower: ExecutionServices = {
        ...base,
        exec: (opts, payload) =>
          Effect.gen(function*() {
            execCount += 1
            return yield* base.exec(opts, payload)
          })
      }

      const cobuildSettings: Cobuild.Settings = {
        ...Cobuild.defaultSettings,
        leaseTtlMs: 30_000,
        renewIntervalMs: 10_000,
        busyRetryMs: 25,
        waitBudgetMs: 15_000
      }

      const optsA: PackageExec.RunOptions = {
        index: wsA.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
      }
      const controllerB = new AbortController()
      const optsB: PackageExec.RunOptions = {
        index: wsB.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        signal: controllerB.signal,
        environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
      }
      const optsC: PackageExec.RunOptions = {
        index: wsC.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "build",
        patterns: ["//:a"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
      }

      const runA = Effect.runPromise(
        executeEffect(await PackageExec.plan(optsA), optsA).pipe(
          Effect.provideService(ExecutionServices, execA),
          Effect.provideService(Cobuild.Services, cobuildSettings)
        )
      )
      await aStarted.promise

      const runB = Effect.runPromise(
        executeEffect(await PackageExec.plan(optsB), {
          ...optsB,
          log: (line) => {
            if (line.includes("cobuild busy; waiting (remote)")) bWaiting.resolve()
          }
        }).pipe(
          Effect.provideService(ExecutionServices, execFollower),
          Effect.provideService(Cobuild.Services, cobuildSettings)
        ),
        { signal: controllerB.signal }
      )
      const logsC: Array<string> = []
      const runC = Effect.runPromise(
        executeEffect(await PackageExec.plan(optsC), {
          ...optsC,
          log: (line) => {
            logsC.push(line)
            if (line.includes("cobuild busy; waiting (remote)")) cWaiting.resolve()
          }
        }).pipe(
          Effect.provideService(ExecutionServices, execFollower),
          Effect.provideService(Cobuild.Services, cobuildSettings)
        )
      )
      await Promise.all([bWaiting.promise, cWaiting.promise])

      // Supersede/cancel follower B while waiting: B drops immediately without affecting A or C.
      const dropStart = performance.now()
      controllerB.abort(new Error("follower B superseded"))
      await expect(runB).rejects.toThrow()
      expect(performance.now() - dropStart).toBeLessThan(2_000)

      // Leader A completes normally; remaining follower C reuses A's verified result.
      releaseA.resolve()
      const [sumA, sumC] = await Promise.all([runA, runC])
      expect(sumA.ok).toBe(true)
      expect(sumC.ok, logsC.join("\n")).toBe(true)
      expect(sumA.results[0]?.status).toBe("ran")
      expect(sumC.results[0]?.status).toBe("hit")
      expect(execCount).toBe(1)
      expect(await Fs.readFile(Path.join(wsA.root, "out.txt"), "utf8")).toBe("follower-drop-safe\n")
      expect(await Fs.readFile(Path.join(wsC.root, "out.txt"), "utf8")).toBe("follower-drop-safe\n")
    } finally {
      await server.close()
    }
  })

  it("withholds a passing result whose lease expired while it ran, and lets the next commit publish", async () => {
    // The clock jumps by one lease after the first command exits, as when a runner
    // pauses for longer than the lease before it publishes.
    const leaseTtlMs = 200
    let time = 0
    const now = (): number => time
    const server = await startCacheAndCobuildServer({ now, leaseTtlMs, busyRetryMs: 20 })
    try {
      const packageSource = `
const a = S.Shell.Build({ shell: "cat in.txt > out.txt", data: [S.file("//in.txt")], outFiles: ["out.txt"] })
export const Package = S.Package({ targets: { a } })`
      const runCommit = async (pauseMs: number) => {
        const ws = await createWorkspace({ packageSource, files: { "in.txt": "paused-runner\n" } })
        const logs: Array<string> = []
        const options: PackageExec.RunOptions = {
          index: ws.index,
          cacheDirectory: ".flows",
          remoteCache: trustedRemoteOf(server),
          verb: "build",
          patterns: ["//:a"],
          jobs: 1,
          log: (line) => logs.push(line),
          environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: "github:example/repo:branch:main" })
        }
        const base = confinedTestServices()
        const summary = await Effect.runPromise(
          executeEffect(await PackageExec.plan(options), options).pipe(
            Effect.provideService(ExecutionServices, {
              ...base,
              exec: (execOptions, payload) =>
                base.exec(execOptions, payload).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      time += pauseMs
                    })
                  )
                )
            }),
            Effect.provideService(Cobuild.Services, {
              ...Cobuild.defaultSettings,
              now,
              wallNow: now,
              leaseTtlMs,
              renewIntervalMs: 60,
              busyRetryMs: 20
            })
          )
        )
        expect(summary.ok, logs.join("\n")).toBe(true)
        expect(summary.results[0]?.status).toBe("ran")
        return logs.join("\n")
      }

      expect(await runCommit(leaseTtlMs)).toContain("cobuild lease lost; remote publication skipped")
      expect(server.ac.size).toBe(0)
      expect(server.events.filter((e) => e.method === "PUT")).toEqual([])
      expect(server.events.filter((e) => e.op === "finish")).toEqual([])

      expect(await runCommit(0)).not.toContain("cobuild lease lost")
      expect(server.ac.size).toBe(1)
      expect(server.events.filter((e) => e.op === "finish")).toHaveLength(1)
    } finally {
      await server.close()
    }
  })

  it("never poisons cross-commit domains on leader failure and rejects stale or corrupt cache entries", async () => {
    // One clock for the clients and the server. It moves only to expire commit 1's
    // abandoned lease, so a runner that pauses for longer than the lease between
    // commit 2's grant and its publication cannot expire commit 2's lease too.
    let time = 0
    const now = (): number => time
    const server = await startCacheAndCobuildServer({ now, leaseTtlMs: 200, busyRetryMs: 20 })
    try {
      const markerDir = await makeTempDir("smthrs-cobuild-domain-fail-")
      const shouldPass = Path.join(markerDir, "pass")
      const countFile = Path.join(markerDir, "runs")
      const domain = "github:example/repo:branch:main"
      const packageSource = `
const check = S.Shell.Test({
  shell: ${JSON.stringify(`printf x >> '${countFile}'; test -f '${shouldPass}'`)},
  data: [S.file("//in.txt")]
})
export const Package = S.Package({ targets: { check } })`
      const ws1 = await createWorkspace({ packageSource, files: { "in.txt": "domain-flaky\n" } })
      const ws2 = await createWorkspace({ packageSource, files: { "in.txt": "domain-flaky\n" } })
      const ws3 = await createWorkspace({ packageSource, files: { "in.txt": "domain-flaky\n" } })

      const runCheck = async (
        ws: { readonly index: PackageIndex },
        logs: Array<string> = [],
        onLine: (line: string) => void = () => undefined
      ) => {
        const opts: PackageExec.RunOptions = {
          index: ws.index,
          cacheDirectory: ".flows",
          remoteCache: trustedRemoteOf(server),
          verb: "test",
          patterns: ["//:check"],
          jobs: 1,
          log: (line) => {
            logs.push(line)
            onLine(line)
          },
          environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
        }
        const plan = await PackageExec.plan(opts)
        const base = confinedTestServices()
        return {
          plan,
          summary: await Effect.runPromise(
            executeEffect(plan, opts).pipe(
              Effect.provideService(ExecutionServices, {
                ...base,
                exec: (execOpts, payload) => executionServicesLive.exec({ ...execOpts, sandbox: undefined }, payload)
              }),
              Effect.provideService(Cobuild.Services, {
                ...Cobuild.defaultSettings,
                now,
                wallNow: now,
                leaseTtlMs: 200,
                renewIntervalMs: 60,
                busyRetryMs: 20,
                finishedMissRetries: 1,
                finishedMissDelayMs: 15,
                waitBudgetMs: 5_000
              })
            )
          )
        }
      }

      // 1. Commit 1 fails: MUST NOT send `op: "fail"` and MUST NOT write `/ac`.
      const res1 = await runCheck(ws1)
      expect(res1.summary.ok).toBe(false)
      expect(server.events.filter((e) => e.op === "fail")).toEqual([])
      expect(server.ac.size).toBe(0)
      expect(await Fs.readFile(countFile, "utf8")).toBe("x")
      const key = res1.plan.nodes.get("//:check")!.keyPreview
      const cobuildId = Cobuild.cobuildDomainKey(domain, key)
      const abandoned = { ...server.cobuilds.get(cobuildId)! }
      expect(abandoned.status).toBe("active")

      // 2. Commit 2 in the SAME domain takes over after leader 1's abandoned lease expires, runs,
      // succeeds, and publishes!
      await Fs.writeFile(shouldPass, "ok")
      const logs2: Array<string> = []
      const res2 = await runCheck(ws2, logs2, (line) => {
        if (line.includes("cobuild busy; waiting (remote)")) time = abandoned.expiresAtMs
      })
      expect(res2.summary.ok, JSON.stringify(res2.summary)).toBe(true)
      expect(res2.summary.results[0]?.status).toBe("ran")
      expect(await Fs.readFile(countFile, "utf8")).toBe("xx")
      expect(server.ac.size, logs2.join("\n")).toBe(1)
      expect(logs2.join("\n")).toContain("cobuild lease acquired after")
      const putAc = server.events.find((e) => e.method === "PUT" && e.route === `/ac/${encodeURIComponent(key)}`)
      const finish = server.events.find((e) => e.cobuildId === cobuildId && e.op === "finish")
      expect(putAc).toBeDefined()
      expect(finish).toBeDefined()
      expect(putAc!.owner).toBe(finish!.owner)
      expect(putAc!.owner).not.toBe(abandoned.owner)
      expect(putAc!.seq).toBeLessThan(finish!.seq)

      // 3. Commit 3 in the SAME domain gets a verified cache hit without re-running!
      const res3 = await runCheck(ws3)
      expect(res3.summary.ok).toBe(true)
      expect(res3.summary.results[0]?.status).toBe("hit")
      expect(await Fs.readFile(countFile, "utf8")).toBe("xx")

      // 4. Even if a foreign client seeded `status: "failed"` on a domain key, a fresh commit runs independently!
      const ws4 = await createWorkspace({ packageSource, files: { "in.txt": "foreign-failed\n" } })
      const plan4 = await PackageExec.plan({
        index: ws4.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "test",
        patterns: ["//:check"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
      })
      const key4 = plan4.nodes.get("//:check")!.keyPreview
      server.cobuilds.set(Cobuild.cobuildDomainKey(domain, key4), {
        status: "failed",
        owner: Cobuild.newOwnerNonce(),
        expiresAtMs: Date.now() + 60_000
      })
      const logs4: Array<string> = []
      const res4 = await runCheck(ws4, logs4)
      expect(res4.summary.ok, logs4.join("\n")).toBe(true)
      expect(res4.summary.results[0]?.status).toBe("ran")
      expect(logs4.join("\n")).toContain("cobuild domain reported prior failure; running independently")

      // 5. Stale/corrupt `/ac` entry under `finished` in domain mode is rejected and re-executed cleanly.
      const ws5 = await createWorkspace({ packageSource, files: { "in.txt": "corrupt-domain\n" } })
      const plan5 = await PackageExec.plan({
        index: ws5.index,
        cacheDirectory: ".flows",
        remoteCache: trustedRemoteOf(server),
        verb: "test",
        patterns: ["//:check"],
        jobs: 1,
        environment: cleanEnv({ SMITHERS_COBUILD_DOMAIN: domain })
      })
      const key5 = plan5.nodes.get("//:check")!.keyPreview
      server.cobuilds.set(Cobuild.cobuildDomainKey(domain, key5), {
        status: "finished",
        owner: Cobuild.newOwnerNonce(),
        expiresAtMs: Date.now() + 60_000
      })
      server.ac.set(
        key5,
        JSON.stringify({
          key: "stale-wrong-key",
          target: "Shell.Test",
          label: "//:check",
          exitOk: true,
          output: {},
          storedAt: new Date().toISOString()
        })
      )
      const logs5: Array<string> = []
      const res5 = await runCheck(ws5, logs5)
      expect(res5.summary.ok, logs5.join("\n")).toBe(true)
      expect(res5.summary.results[0]?.status).toBe("ran")
      expect(logs5.join("\n")).toContain("cobuild finished with no verified cache hit; running locally")
    } finally {
      await server.close()
    }
  })
})
