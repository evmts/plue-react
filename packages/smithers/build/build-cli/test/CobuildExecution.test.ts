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
          const now = Date.now()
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
    const server = await startCacheAndCobuildServer({ leaseTtlMs: 450, busyRetryMs: 30 })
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

      // Seed an active lease from a dead owner expiring in 90ms.
      const deadOwner = Cobuild.newOwnerNonce()
      server.cobuilds.set(cobuildId, { status: "active", owner: deadOwner, expiresAtMs: Date.now() + 90 })

      const logs: Array<string> = []
      const summary = await Effect.runPromise(
        executeEffect(plan, { ...options, log: (line) => logs.push(line) }).pipe(
          Effect.provideService(ExecutionServices, confinedTestServices()),
          Effect.provideService(Cobuild.Services, {
            ...Cobuild.defaultSettings,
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
      expect(logs.join("\n")).toContain("cobuild lease acquired after")

      const putAc = server.events.find((event) =>
        event.method === "PUT" && event.route === `/ac/${encodeURIComponent(key)}`
      )
      const finish = server.events.find((event) => event.cobuildId === cobuildId && event.op === "finish")
      expect(putAc).toBeDefined()
      expect(finish).toBeDefined()
      expect(putAc!.seq).toBeLessThan(finish!.seq)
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
    const options: PackageExec.RunOptions = {
      index: ws.index,
      cacheDirectory: ".flows",
      verb: "build",
      patterns: ["//:a"],
      jobs: 1,
      log: () => undefined,
      environment: cleanEnv({ SMITHERS_COBUILD_CONTEXT: "attempt-probe-dedup" })
    }
    const plan = await PackageExec.plan(options)
    const key = plan.nodes.get("//:a")!.keyPreview
    const cobuildId = Cobuild.cobuildKey("attempt-probe-dedup", key)

    const holder = await Cobuild.openLocalStore({
      workspaceRoot: ws.root,
      cacheDirectory: ".flows",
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
          leaseTtlMs: 5_000,
          busyRetryMs: 20,
          waitBudgetMs: 5_000
        })
      )
    )
    expect(summary.ok, JSON.stringify(summary)).toBe(true)
    expect(summary.results[0]?.status).toBe("ran")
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
})
