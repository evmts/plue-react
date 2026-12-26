/**
 * Fast remote cache transport, adaptive restore-vs-rerun economics, per-caller
 * verified workspace fast path (`outputsPresent`), coherent in-flight
 * coalescing, isolated cancellation, and opt-in operator telemetry.
 *
 * Every test runs against a real loopback HTTP server and real temporary
 * workspaces with verified CAS blobs. No external network traffic is touched.
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { once } from "node:events"
import { watch } from "node:fs"
import * as Fs from "node:fs/promises"
import * as Http from "node:http"
import * as Os from "node:os"
import * as NodePath from "node:path"
import { gzipSync } from "node:zlib"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
  type CachedResult,
  type CacheStore,
  type CacheTelemetryEvent,
  type CacheTelemetrySnapshot,
  openCache,
  remoteTransferConcurrency
} from "../src/Cache.ts"
import { scoped } from "../src/internal/PeerCache.ts"
import {
  defaultAdaptiveRestoreOptions,
  endpointIdentifier,
  openEconomicsStore
} from "../src/internal/RemoteCacheEconomics.ts"
import { createEndpointTransport, makeFastAdaptiveLimiter } from "../src/internal/RemoteCacheTransport.ts"

interface Exchange {
  readonly method: string
  readonly path: string
  readonly body: Buffer
  readonly aborted: { value: boolean }
}

interface Reply {
  readonly status: number
  readonly headers?: Record<string, string>
  readonly body?: string | Buffer
}

type Intercept = (exchange: Exchange, request: Http.IncomingMessage) => Reply | undefined | Promise<Reply | undefined>

let workspaces: Array<string>
let openStores: Array<CacheStore>
let server: Http.Server
let endpoint: string
let exchanges: Array<Exchange>
let tcpConnections: number
let intercept: Intercept
let ac: Map<string, Buffer>
let cas: Map<string, Buffer>

const digestOf = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex")

const serve = ({ body, method, path }: Exchange): Reply => {
  if (path.startsWith("/ac/")) {
    const key = decodeURIComponent(path.slice("/ac/".length))
    if (method === "PUT") {
      ac.set(key, body)
      return { status: 200 }
    }
    const entry = ac.get(key)
    return entry === undefined ? { status: 404 } : { status: 200, body: entry }
  }
  if (path === "/cas/findMissing") {
    const { digests } = JSON.parse(body.toString("utf8")) as { readonly digests: ReadonlyArray<string> }
    return { status: 200, body: JSON.stringify({ missing: digests.filter((digest) => !cas.has(digest)) }) }
  }
  const digest = path.slice("/cas/".length)
  if (method === "PUT") {
    cas.set(digest, body)
    return { status: 201 }
  }
  const blob = cas.get(digest)
  return blob === undefined ? { status: 404 } : { status: 200, body: blob }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const until = async (condition: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition")
    await sleep(5)
  }
}

const gate = (): { readonly open: () => void; readonly opened: Promise<void> } => {
  let open = (): void => undefined
  const opened = new Promise<void>((resolve) => {
    open = resolve
  })
  return { open, opened }
}

beforeEach(async () => {
  workspaces = []
  openStores = []
  exchanges = []
  tcpConnections = 0
  ac = new Map()
  cas = new Map()
  intercept = () => undefined
  server = Http.createServer(async (request, response) => {
    const aborted = { value: false }
    response.on("close", () => {
      if (!response.writableEnded) aborted.value = true
    })
    const chunks: Array<Buffer> = []
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const exchange: Exchange = {
      method: request.method ?? "",
      path: request.url ?? "",
      body: Buffer.concat(chunks),
      aborted
    }
    exchanges.push(exchange)
    const reply = (await intercept(exchange, request)) ?? serve(exchange)
    if (response.destroyed || aborted.value) return
    response.writeHead(reply.status, reply.headers).end(reply.body)
  })
  server.keepAliveTimeout = 10_000
  server.on("connection", () => {
    tcpConnections += 1
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("test server did not bind a TCP port")
  endpoint = `http://127.0.0.1:${address.port}`
})

afterEach(async () => {
  await Promise.all(openStores.map((store) => store.close().catch(() => undefined)))
  server.closeAllConnections()
  server.close()
  await once(server, "close")
  await Promise.all(workspaces.map((root) => Fs.rm(root, { recursive: true, force: true })))
})

const workspace = async (): Promise<string> => {
  const root = await Fs.mkdtemp(NodePath.join(Os.tmpdir(), "smithers-remote-fast-"))
  workspaces.push(root)
  return root
}

const casPath = (root: string, digest: string): string => NodePath.join(root, ".flows", "cas", digest)

const capture = async (root: string, bytes: Buffer): Promise<string> => {
  const digest = digestOf(bytes)
  await Fs.mkdir(NodePath.dirname(casPath(root, digest)), { recursive: true })
  await Fs.writeFile(casPath(root, digest), bytes)
  return digest
}

const buildResult = (
  key: string,
  digests: ReadonlyArray<string>,
  target = "Build",
  label = "//:build"
): CachedResult => ({
  key,
  target,
  label,
  exitOk: true,
  output: {
    kind: "build",
    manifests: [],
    files: digests.map((digest, index) => ({ path: `out/${index}.bin`, digest }))
  },
  storedAt: "2026-12-01T00:00:00.000Z"
})

const remoteEntry = (result: CachedResult, blobs: ReadonlyArray<Buffer> = []): void => {
  ac.set(result.key, Buffer.from(JSON.stringify(result)))
  for (const blob of blobs) cas.set(digestOf(blob), blob)
}

const open = async (
  root: string,
  options: Omit<Parameters<typeof openCache>[0], "workspaceRoot"> = {}
): Promise<{ readonly cache: CacheStore; readonly warnings: Array<string> }> => {
  const warnings: Array<string> = []
  const cache = await openCache({
    workspaceRoot: root,
    endpoint,
    warn: (line) => warnings.push(line),
    ...options
  })
  openStores.push(cache)
  return { cache, warnings }
}

const count = (method: string, path: string): number =>
  exchanges.filter((exchange) => exchange.method === method && exchange.path === path).length

describe("endpoint-scoped transport pooling and fast concurrency slow-start", () => {
  it("loads undici only when a direct remote pool is selected", async () => {
    // A clean process observes the actual dependency graph, including the
    // imports of Cache.ts. No request leaves this process.
    const root = await workspace()
    const child = spawnSync(process.execPath, [
      "--input-type=module",
      "-e",
      `
      import { registerHooks } from "node:module"
      let loaded = false
      registerHooks({ resolve(specifier, context, next) {
        if (specifier === "undici") loaded = true
        return next(specifier, context)
      } })
      const { openCache } = await import(${JSON.stringify(new URL("../src/Cache.ts", import.meta.url).href)})
      const local = await openCache({ workspaceRoot: process.cwd(), cacheDirectory: ".flows" })
      await local.close()
      const observed = [loaded]
      const { createEndpointTransport } = await import(${
        JSON.stringify(new URL("../src/internal/RemoteCacheTransport.ts", import.meta.url).href)
      })
      const options = { endpoint: "https://cache.example.test", connections: 2, env: {} }
      for (const override of [{ customFetch: fetch }, { env: { HTTPS_PROXY: "http://proxy.test" } }, {}]) {
        const transport = await createEndpointTransport({ ...options, ...override })
        observed.push(loaded)
        await transport.close()
      }
      console.log(JSON.stringify(observed))
      `
    ], { cwd: root, encoding: "utf8", timeout: 60_000, env: { ...process.env, NODE_OPTIONS: "", NODE_PATH: "" } })
    expect(child.status, child.stderr).toBe(0)
    expect(JSON.parse(child.stdout)).toEqual([false, false, false, true])
  })

  it("uses an endpoint-scoped undici pool that reuses keep-alive TCP connections without proxy interference", async () => {
    const blobs = Array.from({ length: 16 }, (_, index) => Buffer.from(`pooled-blob-${index}-${"x".repeat(2048)}`))
    const digests = blobs.map(digestOf)
    remoteEntry(buildResult("pooled", digests), blobs)

    const root = await workspace()
    const { cache, warnings } = await open(root, { telemetry: { enabled: true } })
    const hit = await cache.get("pooled")
    expect(hit).toMatchObject({ key: "pooled" })
    expect(warnings).toEqual([])

    const snap = cache.telemetry?.()
    expect(snap?.transport).toBe("undici-pool")
    expect(snap?.counts.remoteHits).toBe(1)
    expect(snap?.counts.blobDownloads).toBe(16)
    expect(snap?.concurrency.peak).toBe(remoteTransferConcurrency)
    // 17 HTTP requests (1 metadata + 16 blobs) should reuse at most `remoteTransferConcurrency` sockets.
    expect(tcpConnections).toBeLessThanOrEqual(remoteTransferConcurrency)
    for (const [index, digest] of digests.entries()) {
      expect(await Fs.readFile(casPath(root, digest))).toEqual(blobs[index])
    }
  })

  it("uses the decoded bytes for compressed responses with a wire Content-Length", async () => {
    const blob = Buffer.from("compressible".repeat(10_000))
    const entry = buildResult("compressed", [digestOf(blob)])
    remoteEntry(entry, [blob])
    intercept = (exchange) => {
      const reply = serve(exchange)
      if (reply.body === undefined) return reply
      const body = gzipSync(reply.body)
      return { status: 200, headers: { "content-encoding": "gzip", "content-length": String(body.length) }, body }
    }
    const root = await workspace()
    const { cache, warnings } = await open(root)
    expect(await cache.get(entry.key)).toEqual(entry)
    expect(await Fs.readFile(casPath(root, digestOf(blob)))).toEqual(blob)
    expect(warnings).toEqual([])
  })

  it("falls back to custom-fetch cleanly when proxy env governs the endpoint and respects NO_PROXY", async () => {
    const proxied = await createEndpointTransport({
      endpoint: "https://cache.example.test",
      customFetch: undefined,
      connections: 8,
      env: { HTTPS_PROXY: "http://proxy.internal:8080" }
    })
    expect(proxied.kind).toBe("custom-fetch")

    const bypassed = await createEndpointTransport({
      endpoint: "https://cache.example.test",
      customFetch: undefined,
      connections: 8,
      env: { HTTPS_PROXY: "http://proxy.internal:8080", NO_PROXY: "example.test" }
    })
    expect(bypassed.kind).toBe("undici-pool")
    await bypassed.close()
  })

  it("ramps fast during slow-start and halves into conservative AIMD on 429", () => {
    const limiter = makeFastAdaptiveLimiter(8, 2)
    expect(limiter.capacity()).toBe(2)
    // One full wave of 2 admitted -> doubles to 4
    limiter.admitted()
    limiter.admitted()
    expect(limiter.capacity()).toBe(4)
    // One full wave of 4 admitted -> doubles to 8
    for (let i = 0; i < 4; i += 1) limiter.admitted()
    expect(limiter.capacity()).toBe(8)
    expect(limiter.peak()).toBe(8)
    // 429 halves capacity and transitions to conservative AIMD
    limiter.busy()
    expect(limiter.capacity()).toBe(4)
    expect(limiter.hasSeenBusy()).toBe(true)
    // 4 admissions no longer double; requires 4 * 8 = 32 admissions for +1
    for (let i = 0; i < 31; i += 1) limiter.admitted()
    expect(limiter.capacity()).toBe(4)
    limiter.admitted()
    expect(limiter.capacity()).toBe(5)
  })

  it("keeps earlier restores out of speculative slots during growth and after a refusal", async () => {
    const limit = makeFastAdaptiveLimiter(8, 2)
    const grow = (count: number) => {
      for (let i = 0; i < count; i++) limit.admitted()
    }
    for (const wave of [2, 16]) {
      const held = gate()
      const started: Array<number> = []
      const transfer = (ticket: number) =>
        limit(async () => {
          started.push(ticket)
          await held.opened
        }, ticket)
      const first = transfer(2)
      const second = transfer(2)
      const earlier = transfer(1)
      grow(wave)
      expect(limit.capacity()).toBeGreaterThan(2)
      await Promise.resolve()
      try {
        expect(started).toEqual([2, 2])
      } finally {
        held.open()
        await Promise.all([first, second, earlier])
      }
      expect(started).toEqual([2, 2, 1])
      limit.busy()
    }
  })

  it("releases speculative capacity to later work when a waiting restore cancels", async () => {
    const limit = makeFastAdaptiveLimiter(4, 2)
    const held = gate()
    const controller = new AbortController()
    const first = limit(() => held.opened, 2)
    const second = limit(() => held.opened, 2)
    limit.admitted()
    limit.admitted()
    let started = false
    const earlier = limit(
      async () => {
        throw new Error("cancelled transfer started")
      },
      1,
      controller.signal
    )
    const later = limit(async () => {
      started = true
    }, 3)
    try {
      expect(started).toBe(false)
      controller.abort("cancelled")
      await expect(earlier).rejects.toBe("cancelled")
      expect(started).toBe(true)
    } finally {
      held.open()
      await Promise.allSettled([first, second, earlier, later])
    }
  })

  it("returns a handed-off permit exactly once even when the publisher fails", async () => {
    const limit = makeFastAdaptiveLimiter(1)
    const flush = gate()
    const second = gate()
    const started: Array<number> = []
    const publisher = limit(async (release) => {
      started.push(1)
      release()
      release()
      await flush.opened
      throw new Error("sync failed")
    })
    const next = limit(async () => {
      started.push(2)
      await second.opened
    })
    const last = limit(async () => {
      started.push(3)
    })
    try {
      expect(started).toEqual([1, 2])
      flush.open()
      await expect(publisher).rejects.toThrow("sync failed")
      expect(started).toEqual([1, 2])
    } finally {
      flush.open()
      second.open()
      await Promise.allSettled([publisher, next, last])
    }
    expect(started).toEqual([1, 2, 3])
  })

  it("overlaps bounded small-file publication with GETs but waits for durable files before a hit", async () => {
    const root = await workspace()
    const blobs = Array.from({ length: 24 }, (_, i) => Buffer.from(`pipeline-${i}`))
    remoteEntry(buildResult("pipeline", blobs.map(digestOf)), blobs)

    // Hold only this store's writes. No process-wide filesystem change or disk-speed assumption.
    const flush = gate()
    let waiting = 0, peak = 0, settled = false
    const { cache } = await open(root, {
      io: {
        beforeBlobSync: async () => {
          waiting++
          peak = Math.max(peak, waiting)
          await flush.opened
          waiting--
        }
      }
    })
    const hit = cache.get("pipeline").finally(() => {
      settled = true
    })
    try {
      await until(() => waiting > remoteTransferConcurrency)
      const independent = await workspace()
      const other = await open(independent)
      const blob = Buffer.from("independent")
      remoteEntry(buildResult("other", [digestOf(blob)]), [blob])
      await expect(other.cache.get("other")).resolves.toMatchObject({ key: "other" })
      expect(await Fs.readFile(casPath(independent, digestOf(blob)))).toEqual(blob)
      expect(settled).toBe(false)
      await expect(Fs.stat(casPath(root, digestOf(blobs[0]!)))).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      flush.open()
      await hit
    }
    expect(peak).toBeLessThanOrEqual(2 * remoteTransferConcurrency)
    expect(await hit).toMatchObject({ key: "pipeline" })
    for (const bytes of blobs) expect(await Fs.readFile(casPath(root, digestOf(bytes)))).toEqual(bytes)
  }, 15_000)

  it.each([false, true])("refills download permits as earlier small writes finish (cancel: %s)", async (cancel) => {
    const root = await workspace()
    const width = remoteTransferConcurrency
    const blobs = Array.from({ length: 3 * width }, (_, i) => Buffer.from(`refill-${i}`))
    remoteEntry(buildResult("refill", blobs.map(digestOf)), blobs)

    // Reach the steady-state transfer bound before pausing disk writes.
    const warm = Array.from({ length: 2 * width }, (_, i) => Buffer.from(`warm-refill-${i}`))
    remoteEntry(buildResult("prime", warm.map(digestOf)), warm)
    const primer = await open(root)
    await expect(primer.cache.get("prime")).resolves.toMatchObject({ key: "prime" })
    await primer.cache.close()

    // Make the first wave occupy the extra writer slots before any later
    // response can be verified. Keep the second wave on disk until the third starts.
    const firstReady = gate(), first = gate(), rest = gate()
    let requests = 0, writes = 0, pending = 0, peak = 0
    intercept = async ({ method, path }) => {
      if (method === "GET" && path.startsWith("/cas/") && ++requests > width) await firstReady.opened
      return undefined
    }
    const { cache } = await open(root, {
      io: {
        beforeBlobSync: async () => {
          const number = ++writes
          peak = Math.max(peak, ++pending)
          if (number === width) firstReady.open()
          await (number <= width ? first : rest).opened
          pending--
        }
      }
    })
    const directory = NodePath.dirname(casPath(root, digestOf(blobs[0]!)))
    const localFiles = async () =>
      (await Fs.readdir(directory)).filter((name) => !warm.some((blob) => digestOf(blob) === name))
    const controller = new AbortController()
    const hit = cache.get("refill", { signal: controller.signal })
    try {
      await until(() => writes === 2 * width)
      if (cancel) {
        controller.abort()
        expect(await hit).toBeNull()
        first.open()
        // The first wave must clean up without promoting cancelled writes.
        await expect.poll(localFiles).toHaveLength(width)
      } else {
        first.open()
        await until(() => writes === 3 * width)
      }
    } finally {
      firstReady.open()
      first.open()
      rest.open()
      await hit
    }
    if (cancel) await expect.poll(localFiles).toHaveLength(0)
    else expect(await hit).toMatchObject({ key: "refill" })
    expect(peak).toBe(2 * width)
    expect(requests).toBe(cancel ? 2 * width : blobs.length)
  }, 15_000)

  it("ramps up during a cold transfer and restores full concurrency for the first warm batch", async () => {
    const blobsA = Array.from({ length: 16 }, (_, i) => Buffer.from(`cold-batch-${i}-${"a".repeat(1024)}`))
    const blobsB = Array.from({ length: 16 }, (_, i) => Buffer.from(`warm-batch-${i}-${"b".repeat(1024)}`))
    remoteEntry(buildResult("cold-key", blobsA.map(digestOf)), blobsA)
    remoteEntry(buildResult("warm-key", blobsB.map(digestOf)), blobsB)

    // Count simultaneous requests before releasing any response in the
    // measured batch. Elapsed milliseconds depend on runner load and fsync.
    const root = await workspace()
    for (const phase of ["cold", "warm"] as const) {
      const { cache } = await open(root, { telemetry: { enabled: true } })
      if (phase === "warm") expect(cache.telemetry?.().concurrency.current).toBe(remoteTransferConcurrency)
      const batch = gate()
      let seen = 0
      let waiting = 0
      const skip = phase === "cold" ? blobsA.length - remoteTransferConcurrency : 0
      intercept = async ({ method, path }) => {
        if (method === "GET" && path.startsWith("/cas/") && ++seen > skip) {
          waiting += 1
          await batch.opened
        }
        return undefined
      }
      const transfer = cache.get(phase + "-key")
      try {
        await until(() => waiting === remoteTransferConcurrency)
      } finally {
        batch.open()
      }
      expect(await transfer).toMatchObject({ key: phase + "-key" })
      expect(cache.telemetry?.().concurrency.peak).toBe(remoteTransferConcurrency)
      await cache.close()
    }
  })
})

describe("per-caller outputsPresent verified workspace fast path", () => {
  it("keeps peer keys on the wire and returns the same result the caller verified", async () => {
    const key = "peer-result"
    const blob = Buffer.from("artifact")
    const entry = buildResult(`peer/${key}`, [digestOf(blob)])
    remoteEntry(entry, [blob])
    const events: Array<CacheTelemetryEvent> = []
    const { cache, warnings } = await open(await workspace(), {
      telemetry: { enabled: true, onEvent: (event) => events.push(event) }
    })
    expect(scoped(cache, undefined)).toBe(cache)
    const peer = scoped(cache, "peer")
    const seen: Array<CachedResult> = []
    const hit = await peer.get(key, {
      outputsPresent: async (candidate) => {
        seen.push(candidate)
        return candidate.key === key
      }
    })
    expect(hit).toEqual({ ...entry, key })
    expect(seen).toHaveLength(1)
    expect(hit).toBe(seen[0])
    expect(exchanges.map((request) => request.path)).toEqual([`/ac/${encodeURIComponent(entry.key)}`])
    expect(await cache.get(key)).toBeNull()

    const cost = { key, durationMs: 42, label: entry.label }
    peer.recordExecutionCost?.(cost)
    const silent = scoped({ ...cache, recordExecutionCost: undefined }, "peer")
    silent.recordExecutionCost?.(cost)
    expect(events.filter((event) => event.kind === "execution_recorded")).toMatchObject([
      { ...cost, key: entry.key }
    ])
    expect(cost.key).toBe(key)
    expect(warnings).toEqual([])
  })

  it("skips remote CAS hydration when outputsPresent resolves true on a remote metadata hit", async () => {
    const blobs = [Buffer.from("artifact-1"), Buffer.from("artifact-2")]
    const digests = blobs.map(digestOf)
    const entry = buildResult("present-remote", digests)
    remoteEntry(entry, blobs)

    const root = await workspace()
    const events: Array<CacheTelemetryEvent> = []
    const { cache, warnings } = await open(root, {
      telemetry: { enabled: true, onEvent: (event) => events.push(event) }
    })

    const seenEntries: Array<CachedResult> = []
    const got = await cache.get("present-remote", {
      outputsPresent: async (candidate) => {
        seenEntries.push(candidate)
        return true
      }
    })
    expect(got).toEqual(entry)
    expect(seenEntries).toEqual([entry])
    expect(count("GET", "/ac/present-remote")).toBe(1)
    expect(exchanges.filter((exchange) => exchange.path.startsWith("/cas/"))).toEqual([])
    expect(warnings).toEqual([])
    expect(events.some((event) => event.kind === "remote_hit" && event.detail === "outputs_present")).toBe(true)

    // Subsequent lookup hits local metadata and skips both /ac/ and /cas/ when outputsPresent is true.
    exchanges = []
    expect(await cache.get("present-remote", { outputsPresent: async () => true })).toEqual(entry)
    expect(exchanges).toEqual([])

    // When outputs are no longer present in the workspace, remote CAS hydration runs normally.
    exchanges = []
    expect(await cache.get("present-remote", { outputsPresent: async () => false })).toEqual(entry)
    expect(exchanges.filter((exchange) => exchange.path.startsWith("/cas/"))).toHaveLength(2)
    for (const [index, digest] of digests.entries()) {
      expect(await Fs.readFile(casPath(root, digest))).toEqual(blobs[index])
    }
  })

  it("evaluates outputsPresent individually per concurrent caller while coalescing metadata", async () => {
    const blob = Buffer.from("heavy-output")
    const digest = digestOf(blob)
    const entry = buildResult("shared-meta", [digest])
    remoteEntry(entry, [blob])

    const casGate = gate()
    const metaGate = gate()
    intercept = async ({ method, path }) => {
      if (method === "GET" && path === "/ac/shared-meta") {
        await metaGate.opened
        return undefined
      }
      if (method === "GET" && path === `/cas/${digest}`) {
        await casGate.opened
        return undefined
      }
      return undefined
    }

    const root = await workspace()
    const { cache } = await open(root, { telemetry: { enabled: true } })
    let callerACalls = 0
    let callerBCalls = 0

    const lookupA = cache.get("shared-meta", {
      outputsPresent: async (candidate) => {
        callerACalls += 1
        expect(candidate.key).toBe("shared-meta")
        return true
      }
    })
    const lookupB = cache.get("shared-meta", {
      outputsPresent: async (candidate) => {
        callerBCalls += 1
        expect(candidate.key).toBe("shared-meta")
        return false
      }
    })

    await until(() => count("GET", "/ac/shared-meta") === 1)
    metaGate.open()

    // Caller A returns immediately while Caller B is still blocked on the gated /cas/ download.
    const resultA = await lookupA
    expect(resultA).toEqual(entry)
    expect(callerACalls).toBe(1)

    await until(() => count("GET", `/cas/${digest}`) === 1)
    expect(callerBCalls).toBe(1)

    casGate.open()
    const resultB = await lookupB
    expect(resultB).toEqual(entry)
    expect(count("GET", "/ac/shared-meta")).toBe(1)
    expect(count("GET", `/cas/${digest}`)).toBe(1)
    expect(await Fs.readFile(casPath(root, digest))).toEqual(blob)
    expect(cache.telemetry?.().counts.coalescedGets).toBe(1)
  })

  it("falls back to verified remote hydration when outputsPresent throws", async () => {
    const blob = Buffer.from("safe-fallback")
    const digest = digestOf(blob)
    const entry = buildResult("throw-present", [digest])
    remoteEntry(entry, [blob])

    const root = await workspace()
    const { cache, warnings } = await open(root)
    const got = await cache.get("throw-present", {
      outputsPresent: async () => {
        throw new Error("stat failed")
      }
    })
    expect(got).toEqual(entry)
    expect(count("GET", `/cas/${digest}`)).toBe(1)
    expect(await Fs.readFile(casPath(root, digest))).toEqual(blob)
    expect(warnings).toEqual([])
  })
})

describe("adaptive restore-vs-rerun cost, bounded waits, and persisted economics", () => {
  it("retries a recovered endpoint across new keys before any local execution sample", async () => {
    const root = await workspace()
    const boundary = await Fs.realpath(root)
    const cacheBase = NodePath.join(boundary, ".flows")
    await Fs.mkdir(cacheBase)
    const costs = await openEconomicsStore({
      boundary,
      cacheBase,
      endpointKey: endpointIdentifier(endpoint),
      policy: defaultAdaptiveRestoreOptions
    })
    costs.recordMetadataLatency(8_000)
    costs.recordMetadataLatency(8_000)
    await costs.flush()

    const { cache } = await open(root, { adaptiveRestore: { probeEverySkips: 2 }, telemetry: true })
    const hints = { target: "Build", label: "//pkg:compile", expectedExecutionMs: 4_000 }
    const recovered = buildResult("third", [], hints.target, hints.label)
    remoteEntry(recovered)
    expect(await cache.get("first", hints)).toBeNull()
    expect(await cache.get("second", hints)).toBeNull()
    expect(await cache.get("other", { ...hints, label: "//pkg:lint" })).toBeNull()
    expect(exchanges).toEqual([])
    expect(await cache.get("third", hints)).toEqual(recovered)
    expect(exchanges.map((request) => request.path)).toEqual(["/ac/third"])
    expect(cache.telemetry?.().counts).toMatchObject({ adaptiveSkips: 3, remoteHits: 1 })
  })

  it("keeps a local-only lookup off the wire even when the same key exists remotely", async () => {
    const entry = buildResult("on-server", [])
    remoteEntry(entry)
    const { cache } = await open(await workspace(), { telemetry: { enabled: true } })
    expect(await cache.get(entry.key, { localOnly: true })).toBeNull()
    expect(exchanges).toEqual([])
    expect(await cache.get(entry.key)).toEqual(entry)
    expect(await cache.get(entry.key, { localOnly: true })).toEqual(entry)
    expect(count("GET", "/ac/on-server")).toBe(1)
    expect(cache.telemetry?.().counts).toMatchObject({ misses: 1, remoteHits: 1, localHits: 1 })
  })

  it("estimates only missing files when most of a manifest is already verified locally", async () => {
    const root = await workspace()
    const files = await Promise.all(Array.from({ length: 31 }, (_, i) => capture(root, Buffer.from(String(i)))))
    const last = Buffer.from("only-missing-file")
    const entry = buildResult("almost-local", [...files, digestOf(last)])
    remoteEntry(entry, [last])
    const boundary = await Fs.realpath(root)
    const costs = await openEconomicsStore({
      cacheBase: NodePath.join(boundary, ".flows"),
      boundary,
      endpointKey: endpointIdentifier(endpoint),
      policy: defaultAdaptiveRestoreOptions
    })
    costs.recordBlobDownload(80, 1, 16)
    await costs.flush()
    const { cache } = await open(root)
    // At 80 ms per wave a full 32-file download would exceed 600 ms, but
    // the single missing file fits comfortably.
    expect(await cache.get(entry.key, { expectedExecutionMs: 600 })).toEqual(entry)
    expect(exchanges.map((request) => request.path)).toEqual(["/ac/almost-local", `/cas/${digestOf(last)}`])
  })

  it("keeps the original waiting budget when a missing local blob needs remote metadata", async () => {
    const blob = Buffer.from("missing-local-file")
    const digest = digestOf(blob)
    const entry = buildResult("legacy-fallback", [digest])
    const root = await workspace()
    const { cache, warnings } = await open(root, { telemetry: true, adaptiveRestore: { mode: "off" } })
    await cache.put(entry.key, entry, { shared: false })
    const blocked = gate()
    intercept = async ({ path }) => {
      if (path === "/ac/legacy-fallback") await blocked.opened
      return undefined
    }
    const timeout = setTimeout(blocked.open, 1_000)
    try {
      expect(await cache.get(entry.key, { maxRestoreWaitMs: 150 })).toBeNull()
      expect(cache.telemetry?.().counts.budgetExceeded).toBe(1)
      expect(count("GET", "/ac/legacy-fallback")).toBe(1)
      expect(warnings).toEqual([expect.stringContaining("cancelled remote restore after budget")])
      // A complete local entry still wins, even with a minimal remote budget.
      await capture(root, blob)
      exchanges = []
      expect(await cache.get(entry.key, { maxRestoreWaitMs: 1 })).toEqual(entry)
      expect(exchanges).toEqual([])
    } finally {
      clearTimeout(timeout)
      blocked.open()
    }
  })

  it("cuts off a slow remote blob restore at its adaptive budget, aborts the request, and skips future slow downloads", async () => {
    const blob = Buffer.from("slow-blob-" + "z".repeat(4096))
    const digest = digestOf(blob)
    const entry = buildResult("fast-local-target", [digest], "Test", "//pkg:unit")
    remoteEntry(entry, [blob])
    remoteEntry({ ...buildResult("still-healthy", [], "Test", "//pkg:healthy"), output: { ok: true } })

    const blobGate = gate()
    let sawAborted = false
    intercept = async (exchange) => {
      if (exchange.method === "GET" && exchange.path === `/cas/${digest}`) {
        await Promise.race([blobGate.opened, sleep(2_000)])
        if (exchange.aborted.value) sawAborted = true
        return undefined
      }
      return undefined
    }

    const root = await workspace()
    const events: Array<CacheTelemetryEvent> = []
    const logs: Array<string> = []
    const { cache, warnings } = await open(root, {
      adaptiveRestore: { mode: "enforce", minWaitMs: 40, waitBudgetRatio: 0.8, probeEverySkips: 4 },
      telemetry: { enabled: true, onEvent: (event) => events.push(event), log: (line) => logs.push(line) }
    })

    // Record that this target executes locally in 80ms -> adaptive budget = 64ms.
    cache.recordExecutionCost?.({ key: "fast-local-target", target: "Test", label: "//pkg:unit", durationMs: 80 })

    const t0 = performance.now()
    const first = await cache.get("fast-local-target", { target: "Test", label: "//pkg:unit" })
    const elapsed = performance.now() - t0
    expect(first).toBeNull()
    expect(elapsed).toBeLessThan(350)
    // Remote must NOT be degraded by a caller waiting budget cutoff.
    expect(warnings).toEqual([])
    expect(await cache.get("still-healthy")).toMatchObject({ key: "still-healthy", output: { ok: true } })
    expect(events.some((event) => event.kind === "budget_exceeded")).toBe(true)

    // Release gate so server observes the aborted request.
    blobGate.open()
    await until(() => sawAborted, 1_500).catch(() => undefined)

    // Subsequent lookup for the same slow key skips pre-metadata with ZERO remote requests.
    exchanges = []
    const second = await cache.get("fast-local-target", { target: "Test", label: "//pkg:unit" })
    expect(second).toBeNull()
    expect(exchanges).toEqual([])
    expect(events.some((event) => event.kind === "adaptive_skip")).toBe(true)
    expect(logs.some((line) => line.includes("skipped slow remote restore"))).toBe(true)

    // Even after a previous blob budget cutoff, a caller with outputsPresent can still check fast metadata
    // and take the verified workspace fast path!
    exchanges = []
    const fastPathHit = await cache.get("fast-local-target", {
      target: "Test",
      label: "//pkg:unit",
      outputsPresent: async () => true
    })
    expect(fastPathHit).toEqual(entry)
    expect(count("GET", "/ac/fast-local-target")).toBe(1)
    expect(count("GET", `/cas/${digest}`)).toBe(0)
    await cache.close()
  })

  it("persists per-key and per-action economics across fresh handles and recovers via periodic probe", async () => {
    const blob1 = Buffer.from("action-blob-1")
    const digest1 = digestOf(blob1)
    const blob2 = Buffer.from("action-blob-2")
    const digest2 = digestOf(blob2)
    remoteEntry(buildResult("act-k1", [digest1], "Build", "//app:compile"), [blob1])
    remoteEntry(buildResult("act-k2", [digest2], "Build", "//app:compile"), [blob2])

    const stalled = gate()
    intercept = async ({ method, path }) => {
      if (method === "GET" && path === `/cas/${digest1}`) {
        await stalled.opened
      }
      return undefined
    }

    const root = await workspace()
    const first = await open(root, {
      telemetry: true,
      adaptiveRestore: { mode: "enforce", minWaitMs: 40, waitBudgetRatio: 0.7, probeEverySkips: 2 }
    })
    // Teach local execution cost via put(..., { executionDurationMs }).
    await first.cache.put("act-seed", buildResult("act-seed", [], "Build", "//app:compile"), {
      shared: false,
      executionDurationMs: 500
    })
    // Allow loopback metadata to finish even on busy workers. Hold the blob
    // until the adaptive budget (350ms) aborts it, independent of server timing.
    try {
      expect(await first.cache.get("act-k1", { target: "Build", label: "//app:compile" })).toBeNull()
      expect(count("GET", `/cas/${digest1}`)).toBe(1)
      expect(first.cache.telemetry?.().counts.budgetExceeded).toBe(1)
    } finally {
      stalled.open()
      await first.cache.close()
    }

    // Verify economics.json exists inside the confined cache base.
    const economicsRaw = await Fs.readFile(NodePath.join(root, ".flows", "economics.json"), "utf8")
    expect(JSON.parse(economicsRaw)).toMatchObject({ version: 1 })

    // Open a brand new handle in the same workspace: it immediately remembers the slow action!
    exchanges = []
    const second = await open(root, {
      adaptiveRestore: { mode: "enforce", minWaitMs: 40, waitBudgetRatio: 0.7, probeEverySkips: 2 },
      telemetry: { enabled: true }
    })
    // Skip #1 on a NEW key of the same action (skipped at hydration before downloading /cas/).
    expect(await second.cache.get("act-k2", { target: "Build", label: "//app:compile" })).toBeNull()
    expect(exchanges.filter((e) => e.path.startsWith("/cas/"))).toEqual([])
    expect(second.cache.telemetry?.().counts.adaptiveSkips).toBe(1)

    // Skip #2 (hits probeEverySkips = 2 streak).
    exchanges = []
    expect(await second.cache.get("act-k2", { target: "Build", label: "//app:compile" })).toBeNull()
    expect(exchanges.filter((e) => e.path.startsWith("/cas/"))).toEqual([])

    // Remote recovers and becomes fast! Next lookup performs a bounded recovery probe and succeeds.
    exchanges = []
    const recovered = await second.cache.get("act-k2", { target: "Build", label: "//app:compile" })
    expect(recovered).toMatchObject({ key: "act-k2" })
    expect(count("GET", `/cas/${digest2}`)).toBe(1)
    expect(await Fs.readFile(casPath(root, digest2))).toEqual(blob2)
    await second.cache.close()
  })

  it("supports observe mode (logs slow restores without skipping) and off mode (honors explicit maxRestoreWaitMs only)", async () => {
    const blob = Buffer.from("observe-blob")
    const digest = digestOf(blob)
    remoteEntry(buildResult("obs-key", [digest], "Test", "//pkg:obs"), [blob])

    intercept = async ({ method, path }) => {
      if (method === "GET" && path === `/cas/${digest}`) await sleep(90)
      return undefined
    }

    const root = await workspace()
    const events: Array<CacheTelemetryEvent> = []
    const logs: Array<string> = []
    const { cache } = await open(root, {
      adaptiveRestore: { mode: "observe", minWaitMs: 25 },
      telemetry: { enabled: true, onEvent: (e) => events.push(e), log: (line) => logs.push(line) }
    })
    // Expected execution 30ms, restore takes ~90ms: observe mode completes the hit and emits diagnostic.
    const hit = await cache.get("obs-key", { expectedExecutionMs: 30 })
    expect(hit).toMatchObject({ key: "obs-key" })
    expect(events.some((e) => e.kind === "slower_than_local")).toBe(true)
    expect(logs.some((line) => line.includes("recent local run"))).toBe(true)
    expect(cache.telemetry?.().counts.slowerThanLocalHits).toBe(1)
    await cache.close()

    // In mode: "off", expectedExecutionMs does not cut off, but explicit maxRestoreWaitMs still bounds wait.
    const root2 = await workspace()
    const offStore = await open(root2, { adaptiveRestore: { mode: "off" } })
    expect(await offStore.cache.get("obs-key", { expectedExecutionMs: 20, maxRestoreWaitMs: 30 })).toBeNull()
    expect(await offStore.cache.get("obs-key", { expectedExecutionMs: 20 })).toMatchObject({ key: "obs-key" })
  })

  it("learns execution cost implicitly from miss-to-put duration without explicit hints", async () => {
    const blob = Buffer.from("implicit-blob")
    const digest = digestOf(blob)
    remoteEntry(buildResult("imp-k2", [digest], "Test", "//pkg:imp"), [blob])

    intercept = async ({ method, path }) => {
      if (method === "GET" && path === `/cas/${digest}`) await sleep(400)
      return undefined
    }

    const root = await workspace()
    const { cache } = await open(root, {
      adaptiveRestore: { mode: "enforce", minWaitMs: 35, waitBudgetRatio: 0.75, minExecutionSampleMs: 20 }
    })
    // Miss on imp-k1, simulate 60ms local execution, then put -> teaches action //pkg:imp execution time.
    expect(await cache.get("imp-k1", { target: "Test", label: "//pkg:imp" })).toBeNull()
    await sleep(60)
    await cache.put("imp-k1", buildResult("imp-k1", [], "Test", "//pkg:imp"), { shared: false })

    // Now lookup imp-k2 (same target/label) against 400ms remote: cuts off well below 400ms!
    const t0 = performance.now()
    expect(await cache.get("imp-k2", { target: "Test", label: "//pkg:imp" })).toBeNull()
    expect(performance.now() - t0).toBeLessThan(250)
  })

  it("degrades cleanly when economics.json is corrupt or symlinked outside workspace", async () => {
    const root = await workspace()
    await Fs.mkdir(NodePath.join(root, ".flows"), { recursive: true })
    await Fs.writeFile(NodePath.join(root, ".flows", "economics.json"), "{corrupt json")
    remoteEntry({ ...buildResult("ok", []), output: { value: 42 } })

    const { cache, warnings } = await open(root)
    expect(await cache.get("ok")).toMatchObject({ key: "ok", output: { value: 42 } })
    expect(warnings).toEqual([])
    await cache.close()

    const outside = await workspace()
    const root2 = await workspace()
    await Fs.mkdir(NodePath.join(root2, ".flows"), { recursive: true })
    await Fs.symlink(NodePath.join(outside, "escaped.json"), NodePath.join(root2, ".flows", "economics.json"))
    const second = await open(root2)
    expect(await second.cache.get("ok")).toMatchObject({ key: "ok", output: { value: 42 } })
    await second.cache.close()
    expect(await Fs.readdir(outside)).toEqual([])
  })
})

describe("coherent coalescing, upload deduplication, and isolated cancellation", () => {
  it("cancels a caller waiting on workspace verification without starting any download", async () => {
    const entry = buildResult("workspace-cancel", [digestOf(Buffer.from("output"))])
    remoteEntry(entry)
    const { cache } = await open(await workspace(), { telemetry: true })
    const controller = new AbortController()
    const checking = gate()
    const release = gate()
    const result = cache.get(entry.key, {
      signal: controller.signal,
      outputsPresent: async () => {
        checking.open()
        await release.opened
        return true
      }
    })
    await checking.opened
    controller.abort()
    try {
      expect(await Promise.race([result, sleep(250).then(() => "still waiting")])).toBeNull()
      expect(cache.telemetry?.().counts.cancelledLookups).toBe(1)
      expect(exchanges.map((request) => request.path)).toEqual(["/ac/workspace-cancel"])
    } finally {
      release.open()
      await result
    }
  })

  it("coalesces concurrent metadata lookups and isolates one caller's abort from another", async () => {
    const entry = { ...buildResult("coalesced-meta", []), output: { ok: true } }
    remoteEntry(entry)
    const held = gate()
    intercept = async ({ method, path }) => {
      if (method === "GET" && path === "/ac/coalesced-meta") {
        await held.opened
        return undefined
      }
      return undefined
    }

    const root = await workspace()
    const { cache, warnings } = await open(root, { telemetry: { enabled: true } })
    const controllerA = new AbortController()
    const pA = cache.get("coalesced-meta", { signal: controllerA.signal })
    const pB = cache.get("coalesced-meta")

    await until(() => count("GET", "/ac/coalesced-meta") === 1 && cache.telemetry?.().counts.coalescedGets === 1)
    controllerA.abort("caller-a-done")
    expect(await pA).toBeNull()

    // Caller B still receives the hit from the single in-flight request.
    held.open()
    expect(await pB).toEqual(entry)
    expect(count("GET", "/ac/coalesced-meta")).toBe(1)
    expect(warnings).toEqual([])

    const snap = cache.telemetry?.()
    expect(snap?.counts.cancelledLookups).toBe(1)
    expect(snap?.counts.coalescedGets).toBe(1)
    expect(snap?.counts.remoteHits).toBe(1)
  })

  it("aborts the underlying request without degrading the remote when every concurrent caller cancels", async () => {
    const entry = { ...buildResult("cancel-all", []), output: { ok: true } }
    remoteEntry(entry)
    remoteEntry({ ...buildResult("after-cancel", []), output: { ok: 2 } })
    const held = gate()
    intercept = async ({ method, path }) => {
      if (method === "GET" && path === "/ac/cancel-all") {
        await Promise.race([held.opened, sleep(2_000)])
        return undefined
      }
      return undefined
    }

    const root = await workspace()
    const { cache, warnings } = await open(root)
    const c1 = new AbortController()
    const c2 = new AbortController()
    const p1 = cache.get("cancel-all", { signal: c1.signal })
    const p2 = cache.get("cancel-all", { signal: c2.signal })
    await until(() => count("GET", "/ac/cancel-all") === 1)
    c1.abort()
    c2.abort()
    expect(await Promise.all([p1, p2])).toEqual([null, null])
    held.open()

    // Remote remains completely healthy and enabled.
    expect(warnings).toEqual([])
    expect(await cache.get("after-cancel")).toMatchObject({ key: "after-cancel", output: { ok: 2 } })
  })

  it("deduplicates concurrent blob uploads shared by two parallel publications", async () => {
    const root = await workspace()
    const shared = await capture(root, Buffer.from("shared-upload-payload"))
    const held = gate()
    intercept = async ({ method, path }) => {
      if (method === "PUT" && path === `/cas/${shared}`) {
        await held.opened
        return undefined
      }
      return undefined
    }

    const { cache, warnings } = await open(root, { telemetry: { enabled: true } })
    const p1 = cache.put("pub-1", buildResult("pub-1", [shared]))
    const p2 = cache.put("pub-2", buildResult("pub-2", [shared]))
    await until(() => count("PUT", `/cas/${shared}`) === 1)
    // Give the second publication time to complete findMissing and join the in-flight upload.
    await until(() => count("POST", "/cas/findMissing") === 2)
    await sleep(30)
    held.open()
    await Promise.all([p1, p2])

    expect(count("PUT", `/cas/${shared}`)).toBe(1)
    expect(ac.has("pub-1")).toBe(true)
    expect(ac.has("pub-2")).toBe(true)
    expect(warnings).toEqual([])
    const snap = cache.telemetry?.()
    expect(snap?.counts.coalescedUploads).toBe(1)
    expect(snap?.bytes.savedByDedup).toBeGreaterThan(0)
  })

  it("isolates a per-caller wait budget expiry on a shared blob download so a patient caller still succeeds", async () => {
    const blob = Buffer.from("shared-slow-blob-" + "q".repeat(1024))
    const digest = digestOf(blob)
    remoteEntry(buildResult("impatient", [digest]), [blob])
    remoteEntry(buildResult("patient", [digest]), [blob])

    const blobGate = gate()
    intercept = async ({ method, path }) => {
      if (method === "GET" && path === `/cas/${digest}`) {
        await blobGate.opened
        return undefined
      }
      return undefined
    }

    const root = await workspace()
    const telemetryLogs: Array<string> = []
    const { cache, warnings } = await open(root, {
      telemetry: { enabled: true, log: (line) => telemetryLogs.push(line) }
    })
    // Start the short-budget caller first. Only the caller that joins an
    // existing transfer and completes it records a coalesced download.
    const pImpatient = cache.get("impatient", { maxRestoreWaitMs: 1000 })
    await until(() => count("GET", `/cas/${digest}`) === 1)
    const pPatient = cache.get("patient")
    expect(await pImpatient).toBeNull()

    blobGate.open()
    expect(await pPatient).toMatchObject({ key: "patient" })
    expect(count("GET", `/cas/${digest}`)).toBe(1)
    expect(await Fs.readFile(casPath(root, digest))).toEqual(blob)
    expect(warnings).toEqual([])
    expect(telemetryLogs.some((line) => line.includes("cancelled remote restore after budget"))).toBe(true)
    expect(cache.telemetry?.().counts.budgetExceeded).toBe(1)
    expect(cache.telemetry?.().counts.coalescedDownloads).toBe(1)
  })
})

describe("opt-in granular telemetry and option validation", () => {
  it("stays silent by default and emits structured text or JSON close summary without leaking tokens when opted in", async () => {
    const blob = Buffer.from("telemetry-blob")
    const digest = digestOf(blob)
    remoteEntry(buildResult("tel-1", [digest], "Build", "//pkg:tel"), [blob])

    const root1 = await workspace()
    const quietLogs: Array<string> = []
    const quiet = await open(root1, {
      readToken: () => "secret-read-token-xyz",
      warn: (line) => quietLogs.push(line)
    })
    expect(await quiet.cache.get("tel-1")).toMatchObject({ key: "tel-1" })
    await quiet.cache.close()
    expect(quietLogs).toEqual([])

    const root2 = await workspace()
    const jsonLogs: Array<string> = []
    const opted = await open(root2, {
      readToken: () => "secret-read-token-xyz",
      telemetry: { enabled: true, json: true, log: (line) => jsonLogs.push(line) }
    })
    expect(await opted.cache.get("tel-1")).toMatchObject({ key: "tel-1" })
    const snap = opted.cache.telemetry?.()
    expect(snap?.counts.remoteHits).toBe(1)
    expect(snap?.phases.metadataLookupMs).toBeGreaterThanOrEqual(0)
    expect(snap?.phases.downloadMs).toBeGreaterThanOrEqual(0)
    expect(snap?.phases.verificationAndWriteMs).toBeGreaterThanOrEqual(0)
    // Snapshots returned by existing third-party stores remain assignable.
    const legacy: CacheTelemetrySnapshot["phases"] = {
      localReadMs: 0,
      metadataLookupMs: 0,
      downloadMs: 0,
      verificationAndWriteMs: 0,
      localWriteMs: 0,
      prepareMs: 0,
      findMissingMs: 0,
      uploadMs: 0,
      observedExecutionMs: 0
    }
    for (const phase of Object.keys(legacy)) expect(snap?.phases).toHaveProperty(phase, expect.any(Number))
    const operations = Object.entries(snap!.phases).filter(([key]) => key.startsWith("blob"))
    expect(operations).toHaveLength(6)
    const measured = operations.reduce((sum, [, ms]) => sum + ms, 0)
    expect(measured).toBeGreaterThan(0)
    // Each phase and the enclosing timer are rounded independently to 0.01 ms.
    expect(measured).toBeLessThanOrEqual(snap!.phases.verificationAndWriteMs + 0.04)
    expect(snap?.byTarget).toHaveLength(1)
    expect(snap?.byTarget[0]).toMatchObject({ target: "Build", label: "//pkg:tel", remoteHits: 1 })
    await opted.cache.close()

    expect(jsonLogs).toHaveLength(1)
    expect(jsonLogs[0]).not.toContain("secret-read-token-xyz")
    const parsed = JSON.parse(jsonLogs[0]!) as { kind: string; counts: { remoteHits: number } }
    expect(parsed.kind).toBe("smithers-cache-telemetry")
    expect(parsed.counts.remoteHits).toBe(1)

    // SMITHERS_CACHE_TELEMETRY environment variable opts in automatically when no programmatic option is given.
    const previousEnv = process.env["SMITHERS_CACHE_TELEMETRY"]
    try {
      process.env["SMITHERS_CACHE_TELEMETRY"] = "1"
      const root3 = await workspace()
      const envLogs: Array<string> = []
      const envStore = await open(root3, { warn: (line) => envLogs.push(line) })
      expect(await envStore.cache.get("tel-1")).toMatchObject({ key: "tel-1" })
      await envStore.cache.close()
      expect(envLogs.some((line) => line.startsWith("smthrs: cache telemetry "))).toBe(true)
    } finally {
      if (previousEnv === undefined) delete process.env["SMITHERS_CACHE_TELEMETRY"]
      else process.env["SMITHERS_CACHE_TELEMETRY"] = previousEnv
    }
  })

  it("validates new openCache, get, put, and recordExecutionCost options strictly", async () => {
    const root = await workspace()
    await expect(openCache({ workspaceRoot: root, adaptiveRestore: { mode: "invalid" as never } })).rejects.toThrow(
      /adaptiveRestore\.mode/
    )
    await expect(openCache({ workspaceRoot: root, telemetry: { json: "yes" as never } })).rejects.toThrow(
      /telemetry\.json/
    )

    const { cache } = await open(root)
    await expect(cache.get("k", { outputsPresent: "not-a-fn" as never })).rejects.toThrow(/outputsPresent/)
    await expect(cache.get("k", { signal: {} as never })).rejects.toThrow(/signal/)
    await expect(cache.get("k", { expectedExecutionMs: 0 })).rejects.toThrow(/expectedExecutionMs/)
    await expect(cache.get("k", { localOnly: "true" as never })).rejects.toThrow(/localOnly/)
    await expect(cache.get("k", { maxRestoreWaitMs: 0 })).rejects.toThrow(/maxRestoreWaitMs/)
    await expect(
      cache.put("k", buildResult("k", []), { executionDurationMs: -5 })
    ).rejects.toThrow(/executionDurationMs/)
    expect(() => cache.recordExecutionCost?.({ key: "k", durationMs: Number.NaN })).toThrow(/durationMs/)
  })
})

describe("publication under a cobuild lease", () => {
  const cobuildId = "c".repeat(64)
  const owner = "a".repeat(32)

  interface Seen {
    readonly request: string
    readonly id: string | undefined
    readonly owner: string | undefined
  }

  /** Records which requests named a lease; `answer` may replace the default reply. */
  const watchLease = (answer: (exchange: Exchange) => Reply | undefined = () => undefined): Array<Seen> => {
    const seen: Array<Seen> = []
    intercept = (exchange, request) => {
      const header = (name: string): string | undefined => {
        const value = request.headers[name]
        return Array.isArray(value) ? value.join(",") : value
      }
      seen.push({
        request: `${exchange.method} ${exchange.path}`,
        id: header("smithers-cobuild-id"),
        owner: header("smithers-cobuild-owner")
      })
      return answer(exchange)
    }
    return seen
  }

  it("names the lease on the result entry only, asks for it before the uploads and before that entry, and reports the stored result", async () => {
    const root = await workspace()
    const digest = await capture(root, Buffer.from("cobuild-output"))
    const seen = watchLease()
    const askedAfter: Array<ReadonlyArray<string>> = []
    const outcomes: Array<boolean> = []
    const events: Array<CacheTelemetryEvent> = []
    const { cache, warnings } = await open(root, { telemetry: { onEvent: (event) => events.push(event) } })

    await cache.put("co-1", buildResult("co-1", [digest]), {
      cobuild: {
        id: cobuildId,
        owner,
        isCurrent: () => {
          askedAfter.push(seen.map((entry) => entry.request))
          return true
        },
        onPublish: (published) => outcomes.push(published)
      }
    })

    expect(outcomes).toEqual([true])
    expect(warnings).toEqual([])
    expect(seen).toEqual([
      { request: "POST /cas/findMissing", id: undefined, owner: undefined },
      { request: `PUT /cas/${digest}`, id: undefined, owner: undefined },
      { request: "PUT /ac/co-1", id: cobuildId, owner }
    ])
    // Once before any upload, once after every upload and before the result entry.
    expect(askedAfter).toEqual([[], ["POST /cas/findMissing", `PUT /cas/${digest}`]])
    expect(events.filter((event) => event.kind === "put")).toMatchObject([{ key: "co-1", detail: "cobuild_published" }])
  })

  it("keeps split read-only jobs local on put and never sends unauthenticated writes", async () => {
    const root = await workspace()
    const digest = await capture(root, Buffer.from("local-only"))
    const { cache, warnings } = await open(root, {
      readToken: () => "read-only",
      writeToken: () => undefined
    })
    const results: Array<boolean> = []
    await cache.put("metadata-only", buildResult("metadata-only", []))
    await cache.put("with-blobs", buildResult("with-blobs", [digest]), {
      cobuild: { id: cobuildId, owner, isCurrent: () => true, onPublish: (stored) => results.push(stored) }
    })
    expect(exchanges).toEqual([])
    expect(results).toEqual([false])
    expect(await cache.get("with-blobs")).toEqual(buildResult("with-blobs", [digest]))
    remoteEntry(buildResult("remote-readable", []))
    expect(await cache.get("remote-readable")).toEqual(buildResult("remote-readable", []))
    expect(warnings).toEqual([])
  })

  it("sends no lease headers for an ordinary publication", async () => {
    const root = await workspace()
    const digest = await capture(root, Buffer.from("ordinary-output"))
    const seen = watchLease()
    const { cache, warnings } = await open(root)

    await cache.put("plain-1", buildResult("plain-1", [digest]))

    expect(seen.map((entry) => entry.request)).toEqual([
      "POST /cas/findMissing",
      `PUT /cas/${digest}`,
      "PUT /ac/plain-1"
    ])
    expect(seen.every((entry) => entry.id === undefined && entry.owner === undefined)).toBe(true)
    expect(ac.has("plain-1")).toBe(true)
    expect(warnings).toEqual([])
  })

  it("uploads nothing when the lease is already lost, and keeps the local result", async () => {
    const root = await workspace()
    const digest = await capture(root, Buffer.from("lost-before-upload"))
    const outcomes: Array<boolean> = []
    const { cache, warnings } = await open(root)

    for (
      const isCurrent of [() => false, () => {
        throw new Error("lease state unreadable")
      }]
    ) {
      await cache.put("co-lost", buildResult("co-lost", [digest]), {
        cobuild: { id: cobuildId, owner, isCurrent, onPublish: (published) => outcomes.push(published) }
      })
    }

    expect(outcomes).toEqual([false, false])
    expect(exchanges).toEqual([])
    expect(warnings).toEqual([])
    expect(await cache.get("co-lost")).toMatchObject({ key: "co-lost" })
  })

  it("does not send the result entry when the lease is lost during the uploads", async () => {
    const root = await workspace()
    const digest = await capture(root, Buffer.from("lost-during-upload"))
    const outcomes: Array<boolean> = []
    const events: Array<CacheTelemetryEvent> = []
    const { cache, warnings } = await open(root, { telemetry: { onEvent: (event) => events.push(event) } })

    await cache.put("co-mid", buildResult("co-mid", [digest]), {
      cobuild: {
        id: cobuildId,
        owner,
        isCurrent: () => count("PUT", `/cas/${digest}`) === 0,
        onPublish: (published) => outcomes.push(published)
      }
    })

    expect(outcomes).toEqual([false])
    expect(count("PUT", `/cas/${digest}`)).toBe(1)
    expect(count("PUT", "/ac/co-mid")).toBe(0)
    expect(ac.has("co-mid")).toBe(false)
    expect(warnings).toEqual([])
    expect(events.filter((event) => event.kind === "put")).toMatchObject([{ detail: "cobuild_lease_lost" }])
  })

  it("takes a refused lease (HTTP 412) as a skipped publication and keeps publishing afterwards", async () => {
    const root = await workspace()
    let refuse = true
    watchLease(({ method, path }) =>
      refuse && method === "PUT" && path.startsWith("/ac/") ? { status: 412 } : undefined
    )
    const outcomes: Array<boolean> = []
    const { cache, warnings } = await open(root)
    const cobuild = {
      id: cobuildId,
      owner,
      isCurrent: () => true,
      onPublish: (published: boolean) => outcomes.push(published)
    }

    await cache.put("co-412", buildResult("co-412", []), { cobuild })
    expect(outcomes).toEqual([false])
    expect(ac.has("co-412")).toBe(false)
    expect(warnings).toEqual([])

    refuse = false
    await cache.put("co-412", buildResult("co-412", []), { cobuild })
    expect(outcomes).toEqual([false, true])
    expect(ac.has("co-412")).toBe(true)
    expect(warnings).toEqual([])
  })

  it("still disables the remote on a 412 that no lease explains", async () => {
    const root = await workspace()
    watchLease(({ method, path }) => method === "PUT" && path.startsWith("/ac/") ? { status: 412 } : undefined)
    const { cache, warnings } = await open(root)

    await cache.put("plain-412", buildResult("plain-412", []))

    expect(warnings).toEqual(["smthrs: remote cache disabled after a failure: PUT returned HTTP 412"])
  })

  it("reports false for every publication that did not store the result entry", async () => {
    const root = await workspace()
    let status = 409
    watchLease(({ method, path }) => method === "PUT" && path.startsWith("/ac/") ? { status } : undefined)
    const outcomes: Array<boolean> = []
    const cobuild = {
      id: cobuildId,
      owner,
      isCurrent: () => true,
      onPublish: (published: boolean) => outcomes.push(published)
    }
    const { cache, warnings } = await open(root)

    // Kept on this machine only.
    await cache.put("co-local", buildResult("co-local", []), { shared: false, cobuild })
    expect(exchanges).toEqual([])
    // A conflict, a busy service, a read-only credential.
    await cache.put("co-409", buildResult("co-409", []), { cobuild })
    status = 429
    await cache.put("co-429", buildResult("co-429", []), { cobuild })
    status = 403
    await cache.put("co-403", buildResult("co-403", []), { cobuild })
    // Publication is now refused for the handle, so nothing more is sent.
    const sent = exchanges.length
    await cache.put("co-denied", buildResult("co-denied", []), { cobuild })
    expect(exchanges).toHaveLength(sent)
    // A result that may not be cached at all.
    await expect(cache.put("co-failed", { ...buildResult("co-failed", []), exitOk: false }, { cobuild })).rejects
      .toThrow(/only successful results/)

    expect(outcomes).toEqual([false, false, false, false, false, false])
    expect(warnings).toEqual([
      "smthrs: remote cache conflict; keeping the first published result",
      "smthrs: remote cache busy (HTTP 429); skipped one request",
      "smthrs: remote cache publication refused; this credential may only read"
    ])

    // A handle with no remote and a handle whose remote failed.
    const localOnly = await open(await workspace(), { endpoint: undefined })
    await localOnly.cache.put("co-no-remote", buildResult("co-no-remote", []), { cobuild })
    status = 500
    const failing = await open(await workspace())
    await failing.cache.put("co-500", buildResult("co-500", []), { cobuild })
    await failing.cache.put("co-degraded", buildResult("co-degraded", []), { cobuild })
    expect(outcomes).toEqual([false, false, false, false, false, false, false, false, false])
    expect(failing.warnings).toEqual(["smthrs: remote cache disabled after a failure: PUT returned HTTP 500"])
  })

  it("keeps the stored result when the publication callback throws", async () => {
    const root = await workspace()
    const { cache, warnings } = await open(root)

    await cache.put("co-callback", buildResult("co-callback", []), {
      cobuild: {
        id: cobuildId,
        owner,
        isCurrent: () => true,
        onPublish: () => {
          throw new Error("runner bookkeeping failed")
        }
      }
    })

    expect(ac.has("co-callback")).toBe(true)
    expect(await cache.get("co-callback")).toMatchObject({ key: "co-callback" })
    expect(warnings).toEqual(["smthrs: cobuild publication callback failed; the cached result is unaffected"])
  })

  it("refuses a malformed lease before anything is stored or sent", async () => {
    const root = await workspace()
    const { cache } = await open(root)
    const calls: Array<boolean> = []
    const valid = {
      id: cobuildId,
      owner,
      isCurrent: () => true,
      onPublish: (published: boolean) => calls.push(published)
    }
    const put = (cobuild: unknown): Promise<void> =>
      cache.put("co-bad", buildResult("co-bad", []), { cobuild: cobuild as never })

    await expect(put({ ...valid, id: "id\r\nx-injected: 1" })).rejects.toThrow(/cobuild id/)
    await expect(put({ ...valid, id: cobuildId.slice(1) })).rejects.toThrow(/cobuild id/)
    await expect(put({ ...valid, owner: owner.toUpperCase() })).rejects.toThrow(/cobuild owner/)
    await expect(put({ ...valid, owner: "" })).rejects.toThrow(/cobuild owner/)
    await expect(put({ ...valid, isCurrent: true })).rejects.toThrow(/isCurrent/)
    await expect(put({ id: cobuildId, owner, isCurrent: () => true })).rejects.toThrow(/onPublish/)
    await expect(put({ ...valid, extra: 1 })).rejects.toThrow(/unknown property: extra/)

    expect(calls).toEqual([])
    expect(exchanges).toEqual([])
    expect(await cache.get("co-bad")).toBeNull()
  })
})

describe("bounded admission and economics bookkeeping", () => {
  const economics = async () => {
    const boundary = await Fs.realpath(await workspace())
    return openEconomicsStore({
      boundary,
      cacheBase: NodePath.join(boundary, ".flows"),
      endpointKey: endpointIdentifier(endpoint),
      policy: { ...defaultAdaptiveRestoreOptions, persist: false, probeEverySkips: 2 }
    })
  }

  it("refreshes a pending miss at capacity without evicting an unrelated execution", async () => {
    const store = await economics()
    for (let i = 0; i < 1_024; i++) store.recordPendingMiss(String(i), i)
    store.recordPendingMiss("1", 1_100)
    expect(store.consumePendingMiss("0", 1_200)).toBe(1_200)
    store.recordPendingMiss("new", 1_201)
    store.recordPendingMiss("overflow", 1_202)
    expect(store.consumePendingMiss("2", 1_300)).toBeUndefined()
    expect(store.consumePendingMiss("1", 1_300)).toBe(200)
    expect(store.consumePendingMiss("1", 1_301)).toBeUndefined()
  })

  it("probes a slow metadata endpoint after consecutive skips across known keys of the same action", async () => {
    const store = await economics()
    const hints = { target: "Build", label: "//pkg:compile", maxRestoreWaitMs: 60 }
    for (const key of ["first", "second", "third"]) store.recordExecution({ ...hints, key, durationMs: 100 })
    store.recordMetadataLatency(150)
    store.recordMetadataLatency(150)
    const plan = (key: string) => store.planPreMetadata(key, hints, 2)
    expect(plan("first").action).toBe("skip_slow_restore")
    expect(plan("second").action).toBe("skip_slow_restore")
    expect(plan("third")).toMatchObject({ action: "proceed", probe: true, budgetMs: 60, predictedRestoreMs: 150 })
    expect(store.planHydration("third", hints.target, hints.label, 1, 15, { ...hints, alreadyProbed: true }, 2))
      .toMatchObject({ action: "proceed", probe: true, budgetMs: 45 })
    store.recordRestoreHit("third", hints.target, hints.label, 20, 2_048, 1, true)
    expect(plan("first")).toMatchObject({ action: "proceed", probe: false })
  })

  it("halves once for a wave of refusals admitted under one capacity", () => {
    const limiter = makeFastAdaptiveLimiter(8, 8)
    const wave = limiter.epoch()
    for (let refused = 0; refused < 4; refused += 1) limiter.busy(wave)
    expect(limiter.capacity()).toBe(4)
    // A refusal of an exchange started after that halving is new evidence.
    limiter.busy(limiter.epoch())
    expect(limiter.capacity()).toBe(2)
  })

  it("settles at what the service admits after slow-start overshoots it", async () => {
    const blobs = Array.from({ length: 20 }, (_, index) => Buffer.from(`admission-blob-${index}`))
    remoteEntry(buildResult("admit-1", blobs.map(digestOf)), blobs)
    const admits = 4
    let inFlight = 0
    intercept = async ({ method, path }) => {
      if (method !== "GET" || !path.startsWith("/cas/")) return undefined
      if (inFlight >= admits) return { status: 429 }
      inFlight += 1
      await sleep(20)
      inFlight -= 1
      return undefined
    }
    const root = await workspace()
    const { cache, warnings } = await open(root, { telemetry: { enabled: true, log: () => undefined } })

    expect(await cache.get("admit-1")).toMatchObject({ key: "admit-1" })

    const snapshot = cache.telemetry?.()
    expect(snapshot?.concurrency.peak).toBe(remoteTransferConcurrency)
    expect(snapshot?.counts.retries429).toBeGreaterThan(0)
    // One halving for the refused half of the wave, not one per refusal.
    expect(snapshot?.concurrency.current).toBe(admits)
    expect(warnings).toEqual([])
  })

  it("writes learned economics when the handle closes, not on each lookup or publication", async () => {
    const blob = Buffer.from("economics-blob")
    remoteEntry(buildResult("eco-hit", [digestOf(blob)]), [blob])
    const root = await workspace()
    const economicsFile = NodePath.join(root, ".flows", "economics.json")
    const { cache } = await open(root)

    expect(await cache.get("eco-hit")).toMatchObject({ key: "eco-hit" })
    await cache.put("eco-put", buildResult("eco-put", []), { executionDurationMs: 25 })
    await expect(Fs.access(economicsFile)).rejects.toMatchObject({ code: "ENOENT" })

    await cache.close()
    expect(JSON.parse(await Fs.readFile(economicsFile, "utf8"))).toMatchObject({ version: 1 })
  })

  it("holds a bounded number of profiles however many keys a run touches", async () => {
    const root = await workspace()
    const cacheBase = NodePath.join(root, ".flows")
    await Fs.mkdir(cacheBase, { recursive: true })
    const boundary = await Fs.realpath(root)
    const store = await openEconomicsStore({
      cacheBase: NodePath.join(boundary, ".flows"),
      boundary,
      endpointKey: "e".repeat(32),
      policy: defaultAdaptiveRestoreOptions
    })

    for (let index = 0; index < 3_000; index += 1) {
      store.recordExecution({ key: `key-${index}`, target: "Build", label: `//pkg:${index}`, durationMs: 10 + index })
    }

    // The oldest profiles were dropped; the newest still answer.
    expect(store.expectedExecutionMs("key-0")).toBeUndefined()
    expect(store.expectedExecutionMs("unknown", "Build", "//pkg:0")).toBeUndefined()
    expect(store.expectedExecutionMs("key-2999")).toBe(3_009)
    expect(store.expectedExecutionMs("unknown", "Build", "//pkg:2999")).toBe(3_009)

    await store.flush()
    const persisted = JSON.parse(await Fs.readFile(NodePath.join(cacheBase, "economics.json"), "utf8")) as {
      readonly keys: Record<string, unknown>
      readonly actions: Record<string, unknown>
    }
    expect(Object.keys(persisted.keys)).toHaveLength(512)
    expect(Object.keys(persisted.actions)).toHaveLength(256)
  })

  it("reuses keep-alive connections across small 404 and 201 response bodies", async () => {
    intercept = ({ method, path }) => {
      if (method === "GET" && path.startsWith("/ac/miss-")) {
        const body = JSON.stringify({ error: "not_found" })
        return {
          status: 404,
          headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
          body
        }
      }
      if (method === "PUT" && path.startsWith("/ac/pub-")) {
        const body = JSON.stringify({ ok: true })
        return {
          status: 201,
          headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) },
          body
        }
      }
      return undefined
    }
    const root = await workspace()
    const { cache, warnings } = await open(root)
    for (let i = 0; i < 10; i += 1) {
      expect(await cache.get(`miss-${i}`)).toBeNull()
    }
    for (let i = 0; i < 10; i += 1) {
      await cache.put(`pub-${i}`, { ...buildResult(`pub-${i}`, []), output: { i } })
    }
    expect(tcpConnections).toBeLessThanOrEqual(2)
    expect(warnings).toEqual([])
  })

  it("deduplicates local entry writes across concurrent coalesced remote hits", async () => {
    const entry = { ...buildResult("coalesced-write", []), output: { ok: true } }
    remoteEntry(entry)
    const held = gate()
    intercept = async ({ method, path }) => {
      if (method === "GET" && path === "/ac/coalesced-write") {
        await held.opened
        return undefined
      }
      return undefined
    }
    let renames = 0
    const root = await workspace()
    const { cache } = await open(root, {
      io: {
        rename: async (from, to) => {
          renames += 1
          await Fs.rename(from, to)
        }
      }
    })
    const p1 = cache.get("coalesced-write")
    const p2 = cache.get("coalesced-write")
    const p3 = cache.get("coalesced-write")
    await until(() => count("GET", "/ac/coalesced-write") === 1)
    held.open()
    expect(await Promise.all([p1, p2, p3])).toEqual([entry, entry, entry])
    expect(renames).toBe(1)
  })

  it("never lets outputsPresent bypass CAS manifest validation or leak rejections on abort", async () => {
    const malformed: CachedResult = {
      key: "evil-manifest",
      target: "Build",
      label: "//:evil",
      exitOk: true,
      output: { kind: "build", manifests: "not-an-array", files: [{ digest: "../escape" }] },
      storedAt: "2026-12-01T00:00:00.000Z"
    }
    remoteEntry(malformed)
    const root = await workspace()
    const { cache, warnings } = await open(root)
    let called = 0
    expect(
      await cache.get("evil-manifest", {
        outputsPresent: async () => {
          called += 1
          return true
        }
      })
    ).toBeNull()
    expect(called).toBe(0)
    expect(warnings).toHaveLength(1)

    // A late rejection from an aborted outputsPresent callback is absorbed cleanly.
    const validBlob = Buffer.from("abort-reject-blob")
    const validEntry = buildResult("abort-reject", [digestOf(validBlob)])
    remoteEntry(validEntry, [validBlob])
    const root2 = await workspace()
    const second = await open(root2)
    const controller = new AbortController()
    const checking = gate()
    const rejectNow = gate()
    const lookup = second.cache.get("abort-reject", {
      signal: controller.signal,
      outputsPresent: async () => {
        checking.open()
        await rejectNow.opened
        throw new Error("late workspace verification failure")
      }
    })
    await checking.opened
    controller.abort("done")
    expect(await lookup).toBeNull()
    rejectNow.open()
    await sleep(20)
  })

  it.each([false, true])("cleans up cancelled disk writes before a miss returns (shared blob: %s)", async (shared) => {
    // A multi-write payload keeps a real temporary file open across several filesystem operations.
    const blob = Buffer.alloc(4 * 1024 * 1024, 73)
    const digest = digestOf(blob)
    const missing = "f".repeat(64)
    remoteEntry(buildResult("aborted-write", [digest, missing]), [blob])
    if (shared) remoteEntry(buildResult("healthy-write", [digest]))
    const root = await workspace()
    const { cache, warnings } = await open(root)
    const directory = NodePath.dirname(casPath(root, digest))
    await Fs.mkdir(directory, { recursive: true })
    // The only writer in this fresh CAS is the sibling download. Send the 404
    // on its first filesystem event, regardless of which GET arrived first.
    const watcher = watch(directory)
    const writing = once(watcher, "change")
    const blobRequested = gate()
    const missingRequested = gate()
    intercept = async ({ path }) => {
      if (path === `/cas/${digest}`) {
        blobRequested.open()
        await missingRequested.opened
      }
      if (path === `/cas/${missing}`) {
        missingRequested.open()
        await writing
      }
      return undefined
    }
    try {
      const healthy = shared ? cache.get("healthy-write") : undefined
      if (shared) await blobRequested.opened
      expect(await cache.get("aborted-write")).toBeNull()
      if (shared) {
        expect(await healthy).toMatchObject({ key: "healthy-write" })
        expect(digestOf(await Fs.readFile(casPath(root, digest)))).toBe(digest)
      }
      expect((await Fs.readdir(directory)).filter((name) => name.includes(".tmp-"))).toEqual([])
      expect(count("GET", `/cas/${missing}`)).toBe(1)
      expect(count("GET", `/cas/${digest}`)).toBe(1)
      expect(warnings).toEqual([])
    } finally {
      missingRequested.open()
      watcher.close()
    }
  })

  it("fast-fails a restore on a missing blob without stalling on or aborting another caller's shared blob", async () => {
    const missingDigest = "f".repeat(64)
    const sharedBlob = Buffer.from("shared-slow-sibling")
    const sharedDigest = digestOf(sharedBlob)
    remoteEntry(buildResult("doomed", [missingDigest, sharedDigest]), [sharedBlob])
    remoteEntry(buildResult("healthy", [sharedDigest]), [sharedBlob])

    const slowGate = gate()
    intercept = async ({ method, path }) => {
      if (method === "GET" && path === `/cas/${sharedDigest}`) {
        await slowGate.opened
        return undefined
      }
      return undefined
    }
    const root = await workspace()
    const { cache, warnings } = await open(root)
    const pHealthy = cache.get("healthy")
    await until(() => count("GET", `/cas/${sharedDigest}`) === 1)
    const pDoomed = cache.get("doomed")

    // Doomed lookup sees 404 on missingDigest and returns null immediately while sharedDigest is still gated.
    expect(await Promise.race([pDoomed, sleep(500).then(() => "stalled")])).toBeNull()
    slowGate.open()
    expect(await pHealthy).toMatchObject({ key: "healthy" })
    expect(count("GET", `/cas/${sharedDigest}`)).toBe(1)
    expect(warnings).toEqual([])
  })

  it("cuts off hydration immediately in mode off when metadata already spent maxRestoreWaitMs and stays quiet on disk", async () => {
    const blob = Buffer.from("off-mode-blob")
    const digest = digestOf(blob)
    remoteEntry(buildResult("off-expired", [digest]), [blob])
    intercept = async ({ method, path }) => {
      if (method === "GET" && path === "/ac/off-expired") await sleep(60)
      return undefined
    }
    const root = await workspace()
    const { cache } = await open(root, { adaptiveRestore: { mode: "off" } })
    expect(await cache.get("off-expired", { maxRestoreWaitMs: 40 })).toBeNull()
    expect(count("GET", `/cas/${digest}`)).toBe(0)
    await cache.close()
    await expect(Fs.access(NodePath.join(root, ".flows", "economics.json"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("stops remaining uploads when a multi-blob cobuild lease is lost and lets metadata-only cobuild puts bypass saturated work", async () => {
    const root = await workspace()
    const d1 = await capture(root, Buffer.from("multi-1"))
    const d2 = await capture(root, Buffer.from("multi-2"))
    const d3 = await capture(root, Buffer.from("multi-3"))
    const cobuildId = "d".repeat(64)
    const owner = "b".repeat(32)

    const outcomes: Array<boolean> = []
    const { cache, warnings } = await open(root)
    await cache.put("co-multi", buildResult("co-multi", [d1, d2, d3]), {
      cobuild: {
        id: cobuildId,
        owner,
        isCurrent: () => exchanges.filter((e) => e.method === "PUT" && e.path.startsWith("/cas/")).length === 0,
        onPublish: (published) => outcomes.push(published)
      }
    })
    expect(outcomes).toEqual([false])
    expect(exchanges.filter((e) => e.method === "PUT" && e.path.startsWith("/cas/"))).toHaveLength(1)
    expect(count("PUT", "/ac/co-multi")).toBe(0)
    expect(warnings).toEqual([])

    // Metadata-only cobuild publication does not stall behind saturated download work permits.
    const blobs = Array.from({ length: remoteTransferConcurrency }, (_, i) => Buffer.from(`sat-${i}`))
    remoteEntry(buildResult("saturate", blobs.map(digestOf)), blobs)
    const blockDownloads = gate()
    intercept = async ({ method, path }) => {
      if (method === "GET" && path.startsWith("/cas/")) {
        await blockDownloads.opened
        return undefined
      }
      return undefined
    }
    const saturating = cache.get("saturate")
    await until(() => exchanges.filter((e) => e.method === "GET" && e.path.startsWith("/cas/")).length >= 2)
    const metaOutcomes: Array<boolean> = []
    const metaPut = cache.put("co-meta-fast", { ...buildResult("co-meta-fast", []), output: { ok: true } }, {
      cobuild: {
        id: cobuildId,
        owner,
        isCurrent: () => true,
        onPublish: (published) => metaOutcomes.push(published)
      }
    })
    expect(await Promise.race([metaPut.then(() => "done"), sleep(500).then(() => "stalled")])).toBe("done")
    expect(metaOutcomes).toEqual([true])
    expect(ac.has("co-meta-fast")).toBe(true)
    blockDownloads.open()
    expect(await saturating).toMatchObject({ key: "saturate" })
  })

  it("scales prior full-manifest bytes and restore time down when only one file is missing locally", async () => {
    const root = await workspace()
    const localDigests = await Promise.all(Array.from({ length: 15 }, (_, i) => capture(root, Buffer.from(`f-${i}`))))
    const missingBlob = Buffer.from("last-missing-file")
    const missingDigest = digestOf(missingBlob)
    const entry = buildResult("partial-scaled", [...localDigests, missingDigest], "Build", "//app:scaled")
    remoteEntry(entry, [missingBlob])

    const boundary = await Fs.realpath(root)
    const costs = await openEconomicsStore({
      cacheBase: NodePath.join(boundary, ".flows"),
      boundary,
      endpointKey: endpointIdentifier(endpoint),
      policy: defaultAdaptiveRestoreOptions
    })
    // Record a previously slow 16-file restore (1600ms, 16MB) for this key.
    costs.recordRestoreHit("partial-scaled", "Build", "//app:scaled", 1_600, 16 * 1024 * 1024, 16)
    costs.recordBlobDownload(20, 100, 1024 * 1024)
    await costs.flush()

    // With 15/16 files already local, 1 missing file scales to ~100ms, well under expectedExecutionMs=300ms.
    const { cache } = await open(root)
    expect(await cache.get("partial-scaled", { expectedExecutionMs: 300 })).toEqual(entry)
    expect(count("GET", `/cas/${missingDigest}`)).toBe(1)
  })
})
