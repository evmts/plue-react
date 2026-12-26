/**
 * Unit and protocol tests for cobuild keying, local cross-process filesystem
 * coordination, remote HTTP protocol/error handling, renewable lease fencing,
 * target eligibility, and nonblocking scheduler deferral.
 */
import * as Effect from "effect/Effect"
import * as Fs from "node:fs/promises"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import * as Executor from "../src/Executor.ts"
import * as Cobuild from "../src/internal/Cobuild.ts"
import { startLease } from "../src/internal/CobuildLease.ts"
import type { PackageNode } from "../src/internal/PackageOptions.ts"
import type * as Planner from "../src/Planner.ts"
import type * as Workspace from "../src/Workspace.ts"

const tempDirs: Array<string> = []

const makeTempDir = async (prefix: string): Promise<string> => {
  const dir = await Fs.mkdtemp(Path.join(Os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await Fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

const startLoopbackServer = async (
  handler: (request: IncomingMessage, body: string, response: ServerResponse) => void | Promise<void>
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> => {
  const server = createServer((request, response) => {
    const chunks: Array<Buffer> = []
    request.on("data", (chunk: Buffer) => chunks.push(chunk))
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8")
      Promise.resolve(handler(request, body, response)).catch((cause: unknown) => {
        if (!response.headersSent) {
          response.writeHead(500, { "content-type": "application/json" })
          response.end(JSON.stringify({ error: String(cause) }))
        }
      })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const address = server.address()
  if (address === null || typeof address === "string") throw new Error("expected tcp loopback address")
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
  }
}

const makeNode = (overrides: Readonly<Record<string, unknown>> = {}): PackageNode =>
  ({
    label: "//:build",
    target: "Shell.Build",
    rule: "Shell.Build",
    family: "process",
    lane: undefined,
    mode: "execute",
    cacheable: true,
    refusal: undefined,
    observed: undefined,
    machine: undefined,
    approval: undefined,
    secrets: [],
    serviceDeps: [],
    shards: 1,
    sandbox: undefined,
    evidence: undefined,
    emit: undefined,
    dependencies: [],
    attrs: {},
    ...overrides
  }) as unknown as PackageNode

const plannedTarget = (
  label: string,
  dependencies: ReadonlyArray<string> = [],
  exclusive = false
): Planner.PlannedTarget =>
  ({ label, dependencies, attrs: exclusive ? { exclusive: true } : {} }) as unknown as Planner.PlannedTarget

describe("CobuildProtocol", () => {
  it("normalizes SMITHERS_COBUILD_CONTEXT cleanly", () => {
    expect(Cobuild.normalizeContext(undefined)).toEqual({ kind: "unset" })
    expect(Cobuild.normalizeContext("")).toEqual({ kind: "unset" })
    expect(Cobuild.normalizeContext("   \t ")).toEqual({ kind: "unset" })
    expect(Cobuild.normalizeContext("  gh-run-123-attempt-1  ")).toEqual({
      kind: "valid",
      value: "gh-run-123-attempt-1"
    })
    expect(Cobuild.normalizeContext("bad\ncontext").kind).toBe("invalid")
    expect(Cobuild.normalizeContext("bad\u0000context").kind).toBe("invalid")
    expect(Cobuild.normalizeContext("a".repeat(513)).kind).toBe("invalid")
    expect(Cobuild.normalizeContext("lone\ud800surrogate").kind).toBe("invalid")
  })

  it("derives injective 64-hex cobuild keys and unique 32-hex owner nonces", () => {
    const k1 = Cobuild.cobuildKey("attempt-1", "full-key-a")
    const k2 = Cobuild.cobuildKey("attempt-1", "full-key-a")
    const k3 = Cobuild.cobuildKey("attempt-2", "full-key-a")
    const k4 = Cobuild.cobuildKey("attempt-1", "full-key-b")
    const splitA = Cobuild.cobuildKey("ab", "c")
    const splitB = Cobuild.cobuildKey("a", "bc")

    expect(k1).toMatch(/^[0-9a-f]{64}$/)
    expect(Cobuild.isCobuildId(k1)).toBe(true)
    expect(k1).toBe(k2)
    expect(k1).not.toBe(k3)
    expect(k1).not.toBe(k4)
    expect(splitA).not.toBe(splitB)

    const nonces = new Set<string>()
    for (let i = 0; i < 64; i += 1) {
      const nonce = Cobuild.newOwnerNonce()
      expect(nonce).toMatch(/^[0-9a-f]{32}$/)
      expect(Cobuild.isOwnerNonce(nonce)).toBe(true)
      nonces.add(nonce)
    }
    expect(nonces.size).toBe(64)
  })

  it("validates cross-commit domains, publish namespaces, and domain-separated cobuild keys", () => {
    expect(Cobuild.normalizeDomain(undefined)).toEqual({ kind: "unset" })
    expect(Cobuild.normalizeDomain("   ")).toEqual({ kind: "unset" })
    expect(Cobuild.normalizeDomain("  github:org/repo:branch:main  ")).toEqual({
      kind: "valid",
      value: "github:org/repo:branch:main"
    })
    expect(Cobuild.normalizeDomain("bad\nline").kind).toBe("invalid")
    expect(Cobuild.normalizeDomain("a".repeat(513)).kind).toBe("invalid")

    expect(Cobuild.normalizePublishNamespace(undefined)).toBeUndefined()
    expect(Cobuild.normalizePublishNamespace("   ")).toBeUndefined()
    expect(Cobuild.normalizePublishNamespace(" pr-42 ")).toBe("pr-42")

    const attemptId = Cobuild.cobuildKey("same-string", "full-key-a")
    const domainId = Cobuild.cobuildDomainKey("same-string", "full-key-a")
    const nsId = Cobuild.cobuildNamespacedKey("pr-42", "same-string", "full-key-a")
    const splitA = Cobuild.cobuildDomainKey("ab", "c")
    const splitB = Cobuild.cobuildDomainKey("a", "bc")
    expect(domainId).toMatch(/^[0-9a-f]{64}$/)
    expect(nsId).toMatch(/^[0-9a-f]{64}$/)
    expect(domainId).not.toBe(attemptId)
    expect(nsId).not.toBe(attemptId)
    expect(nsId).not.toBe(domainId)
    expect(splitA).not.toBe(splitB)
    expect(Cobuild.cobuildKeyFor("domain", "same-string", "full-key-a")).toBe(domainId)
    expect(Cobuild.cobuildKeyFor("attempt", "same-string", "full-key-a")).toBe(attemptId)
    expect(Cobuild.cobuildKeyFor("attempt", "same-string", "full-key-a", "pr-42")).toBe(nsId)
  })

  it("strictly validates cobuild JSON answers", () => {
    for (const state of ["owned", "busy", "finished", "failed", "lost"] as const) {
      expect(Cobuild.decodeAnswer({ state, retryAfterMs: 250 })).toEqual({ state, retryAfterMs: 250 })
    }
    expect(Cobuild.decodeAnswer({ state: "owned", retryAfterMs: 0 })).toEqual({ state: "owned", retryAfterMs: 0 })
    expect(Cobuild.decodeAnswer({ state: "unknown", retryAfterMs: 10 })).toBeUndefined()
    expect(Cobuild.decodeAnswer({ state: "busy", retryAfterMs: -1 })).toBeUndefined()
    expect(Cobuild.decodeAnswer({ state: "busy", retryAfterMs: Number.POSITIVE_INFINITY })).toBeUndefined()
    expect(Cobuild.decodeAnswer({ state: "busy", retryAfterMs: "100" })).toBeUndefined()
    expect(Cobuild.decodeAnswer(null)).toBeUndefined()
    expect(Cobuild.decodeAnswer([])).toBeUndefined()
  })
})

describe("CobuildLocalStore", () => {
  it("handles acquire, busy, renew, expiry recovery, finish, attempt-scoped fail, and safe release", async () => {
    const root = await makeTempDir("smithers-cobuild-local-")
    let nowMs = 10_000
    const store = await Cobuild.openLocalStore({
      workspaceRoot: root,
      cacheDirectory: ".flows",
      leaseTtlMs: 30_000,
      busyRetryMs: 500,
      now: () => nowMs
    })

    const id1 = Cobuild.cobuildKey("attempt-1", "key-1")
    const o1 = Cobuild.newOwnerNonce()
    const o2 = Cobuild.newOwnerNonce()

    expect(await store.send(id1, "acquire", o1)).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })
    expect(await store.send(id1, "acquire", o2)).toEqual({ ok: true, state: "busy", retryAfterMs: 500 })

    // Foreign renew/finish/fail/release cannot steal or corrupt active lease.
    expect(await store.send(id1, "renew", o2)).toEqual({ ok: true, state: "lost", retryAfterMs: 0 })
    expect(await store.send(id1, "finish", o2)).toEqual({ ok: true, state: "lost", retryAfterMs: 0 })
    expect(await store.send(id1, "fail", o2)).toEqual({ ok: true, state: "lost", retryAfterMs: 0 })
    await store.release?.(id1, o2)

    // Owner renews at +10s, extending expiry to 50_000.
    nowMs = 20_000
    expect(await store.send(id1, "renew", o1)).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })
    nowMs = 45_000
    expect(await store.send(id1, "acquire", o2)).toEqual({ ok: true, state: "busy", retryAfterMs: 500 })

    // Advance past expiry (50_000): o1 loses lease, o2 takes over cleanly.
    nowMs = 50_001
    expect(await store.send(id1, "renew", o1)).toEqual({ ok: true, state: "lost", retryAfterMs: 0 })
    expect(await store.send(id1, "finish", o1)).toEqual({ ok: true, state: "lost", retryAfterMs: 0 })
    expect(await store.send(id1, "acquire", o2)).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })
    expect(await store.send(id1, "finish", o2)).toEqual({ ok: true, state: "finished", retryAfterMs: 0 })

    // Finished state sticks and stale owner cannot release or fail it.
    await store.release?.(id1, o2)
    expect(await store.send(id1, "acquire", Cobuild.newOwnerNonce())).toEqual({
      ok: true,
      state: "finished",
      retryAfterMs: 0
    })

    // Failure is scoped to the attempt context.
    const failAttempt1 = Cobuild.cobuildKey("attempt-1", "key-fail")
    const failAttempt2 = Cobuild.cobuildKey("attempt-2", "key-fail")
    const f1 = Cobuild.newOwnerNonce()
    expect(await store.send(failAttempt1, "acquire", f1)).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })
    expect(await store.send(failAttempt1, "fail", f1)).toEqual({ ok: true, state: "failed", retryAfterMs: 0 })
    expect(await store.send(failAttempt1, "acquire", Cobuild.newOwnerNonce())).toEqual({
      ok: true,
      state: "failed",
      retryAfterMs: 0
    })
    expect(await store.send(failAttempt2, "acquire", Cobuild.newOwnerNonce())).toEqual({
      ok: true,
      state: "owned",
      retryAfterMs: 0
    })

    // Clean release on active lease allows immediate takeover.
    const relId = Cobuild.cobuildKey("attempt-1", "key-release")
    const r1 = Cobuild.newOwnerNonce()
    expect(await store.send(relId, "acquire", r1)).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })
    await store.release?.(relId, r1)
    expect(await store.send(relId, "acquire", Cobuild.newOwnerNonce())).toEqual({
      ok: true,
      state: "owned",
      retryAfterMs: 0
    })
  })

  it("reclaims a stale mutex lockfile left by a crashed process and rejects symlink escape", async () => {
    const root = await makeTempDir("smithers-cobuild-lock-")
    const store = await Cobuild.openLocalStore({
      workspaceRoot: root,
      cacheDirectory: ".flows",
      staleLockMs: 2_000
    })
    const id = Cobuild.cobuildKey("attempt-stale", "key-stale")
    const shard = Path.join(root, ".flows", "cobuild", id.slice(0, 2))
    await Fs.mkdir(shard, { recursive: true })
    const lockPath = Path.join(shard, `${id}.lock`)
    await Fs.writeFile(lockPath, JSON.stringify({ pid: 999999, at: 0 }))
    expect(await store.send(id, "acquire", Cobuild.newOwnerNonce())).toEqual({
      ok: true,
      state: "busy",
      retryAfterMs: 25
    })
    const old = new Date(Date.now() - 5_000)
    await Fs.utimes(lockPath, old, old)

    const acquired = await store.send(id, "acquire", Cobuild.newOwnerNonce())
    expect(acquired).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })

    // Symlink escape refusal
    const escapeRoot = await makeTempDir("smithers-cobuild-escape-")
    const outside = await makeTempDir("smithers-cobuild-outside-")
    await Fs.mkdir(Path.join(escapeRoot, ".flows"), { recursive: true })
    await Fs.symlink(outside, Path.join(escapeRoot, ".flows", "cobuild"))
    await expect(Cobuild.openLocalStore({ workspaceRoot: escapeRoot, cacheDirectory: ".flows" })).rejects.toThrow(
      /leaves its allowed root/
    )
  })

  it("reports a linked shard and a live lock without touching either", async () => {
    const root = await makeTempDir("smithers-cobuild-refused-")
    const outside = await makeTempDir("smithers-cobuild-other-")
    const store = await Cobuild.openLocalStore({ workspaceRoot: root, cacheDirectory: ".flows", staleLockMs: 60_000 })
    const id = Cobuild.cobuildKey("attempt", "locked")
    const owner = Cobuild.newOwnerNonce()
    const shard = Path.join(await Fs.realpath(root), ".flows", "cobuild", id.slice(0, 2))
    await Fs.symlink(outside, shard)
    expect(await store.send(id, "acquire", owner)).toEqual({
      ok: false,
      kind: "unavailable",
      reason: `cobuild shard directory leaves its allowed root: ${shard} resolves to ${await Fs.realpath(outside)}`
    })
    expect(await Fs.readdir(outside)).toEqual([])
    await Fs.unlink(shard)
    await Fs.mkdir(shard)
    const lock = Path.join(shard, `${id}.lock`)
    await Fs.writeFile(lock, "held")
    expect(await store.send(id, "renew", owner)).toEqual({
      ok: false,
      kind: "unavailable",
      reason: `timed out waiting for local cobuild lock ${id}.lock`
    })
    expect(await Fs.readFile(lock, "utf8")).toBe("held")
  })

  it("recovers when a process dies holding a .reclaim guard without disturbing a fresh guard", async () => {
    const root = await makeTempDir("smithers-cobuild-reclaim-crash-")
    const store = await Cobuild.openLocalStore({
      workspaceRoot: root,
      cacheDirectory: ".flows",
      staleLockMs: 2_000
    })
    const id = Cobuild.cobuildKey("attempt-reclaim-crash", "key-reclaim")
    const shard = Path.join(root, ".flows", "cobuild", id.slice(0, 2))
    await Fs.mkdir(shard, { recursive: true })
    const lockPath = Path.join(shard, `${id}.lock`)
    await Fs.writeFile(lockPath, JSON.stringify({ pid: 999999, at: 0 }))
    const old = new Date(Date.now() - 5_000)
    await Fs.utimes(lockPath, old, old)
    const lockStats = await Fs.lstat(lockPath, { bigint: true })
    const guardPath = `${lockPath}.${lockStats.ino}.reclaim`

    // A fresh .reclaim guard represents a live reclaimer: contenders must back off.
    await Fs.writeFile(guardPath, "")
    expect(await store.send(id, "acquire", Cobuild.newOwnerNonce())).toEqual({
      ok: true,
      state: "busy",
      retryAfterMs: 25
    })
    expect(await Fs.lstat(lockPath).then(() => true, () => false)).toBe(true)

    // Once the .reclaim guard itself is stale (prior reclaimer crashed), a contender
    // recovers both the stale lock and the abandoned guard cleanly.
    await Fs.utimes(guardPath, old, old)
    expect(await store.send(id, "acquire", Cobuild.newOwnerNonce())).toEqual({
      ok: true,
      state: "owned",
      retryAfterMs: 0
    })
    expect(await Fs.lstat(guardPath).then(() => true, () => false)).toBe(false)
    expect(await Fs.lstat(lockPath).then(() => true, () => false)).toBe(false)
  })

  it("answers busy, finished, and failed acquire polls lock-free without contending on .lock", async () => {
    const root = await makeTempDir("smithers-cobuild-lockfree-")
    let nowMs = 10_000
    const store = await Cobuild.openLocalStore({
      workspaceRoot: root,
      cacheDirectory: ".flows",
      leaseTtlMs: 30_000,
      busyRetryMs: 500,
      staleLockMs: 60_000,
      now: () => nowMs
    })
    const id = Cobuild.cobuildKey("attempt-lockfree", "key-lockfree")
    const owner1 = Cobuild.newOwnerNonce()
    const owner2 = Cobuild.newOwnerNonce()
    expect(await store.send(id, "acquire", owner1)).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })

    // Even while another operation holds a fresh .lock, busy polls read the atomic
    // record lock-free and return the full busyRetryMs instead of 25ms contention.
    const lockPath = Path.join(root, ".flows", "cobuild", id.slice(0, 2), `${id}.lock`)
    await Fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }))
    expect(await store.send(id, "acquire", owner2)).toEqual({ ok: true, state: "busy", retryAfterMs: 500 })
    await Fs.unlink(lockPath)

    // Terminal finished state also answers lock-free when .lock is held.
    expect(await store.send(id, "finish", owner1)).toEqual({ ok: true, state: "finished", retryAfterMs: 0 })
    await Fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }))
    expect(await store.send(id, "acquire", Cobuild.newOwnerNonce())).toEqual({
      ok: true,
      state: "finished",
      retryAfterMs: 0
    })
    await Fs.unlink(lockPath)
  })

  it("rejects stale same-owner resurrection, expires terminal records after terminalTtlMs, and honors abort on mutex wait", async () => {
    const root = await makeTempDir("smithers-cobuild-local-ttl-")
    let nowMs = 10_000
    const store = await Cobuild.openLocalStore({
      workspaceRoot: root,
      cacheDirectory: ".flows",
      leaseTtlMs: 1_000,
      terminalTtlMs: 5_000,
      busyRetryMs: 50,
      staleLockMs: 60_000,
      now: () => nowMs
    })
    const id = Cobuild.cobuildDomainKey("github:org/repo:branch:main", "key-ttl")
    const owner1 = Cobuild.newOwnerNonce()
    const owner2 = Cobuild.newOwnerNonce()

    expect(await store.send(id, "acquire", owner1)).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })
    // Expire owner1's active lease: stale owner1 cannot resurrect it, while fresh owner2 takes over.
    nowMs = 11_001
    expect(await store.send(id, "acquire", owner1)).toEqual({ ok: true, state: "lost", retryAfterMs: 0 })
    expect(await store.send(id, "acquire", owner2)).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })

    // Finish writes a bounded terminal record that answers until terminalTtlMs elapses.
    expect(await store.send(id, "finish", owner2)).toEqual({ ok: true, state: "finished", retryAfterMs: 0 })
    nowMs = 16_000
    expect(await store.send(id, "acquire", Cobuild.newOwnerNonce())).toEqual({
      ok: true,
      state: "finished",
      retryAfterMs: 0
    })
    // Once expired, stale owner2 sees lost while a fresh owner can cleanly reclaim.
    nowMs = 16_002
    expect(await store.send(id, "acquire", owner2)).toEqual({ ok: true, state: "lost", retryAfterMs: 0 })
    const owner3 = Cobuild.newOwnerNonce()
    expect(await store.send(id, "acquire", owner3)).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })

    // Contended mutex wait on renew aborts cleanly without waiting for maximumMutexWaitMs.
    const lockPath = Path.join(root, ".flows", "cobuild", id.slice(0, 2), `${id}.lock`)
    await Fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }))
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error("stop mutex")), 20)
    const started = performance.now()
    expect(await store.send(id, "renew", owner3, controller.signal)).toMatchObject({ ok: false, kind: "aborted" })
    expect(performance.now() - started).toBeLessThan(1_000)
    await Fs.unlink(lockPath)
  })
})

describe("CobuildRemoteStore", () => {
  it.each([
    [" ", "must be bounded well-formed text"],
    ["https://cache.example.test/?p=ignored", "must not contain a query or fragment"]
  ])("rejects %j before requesting credentials", (endpoint, message) => {
    expect(() => Cobuild.makeRemoteStore({ endpoint, writeToken: () => undefined, warn: () => {} }))
      .toThrow(`remote cobuild endpoint ${message}`)
  })

  it("distinguishes an abort during credential lookup from a real request timeout", async () => {
    const server = await startLoopbackServer(() => {})
    try {
      const id = Cobuild.cobuildKey("attempt", "deadline")
      const owner = Cobuild.newOwnerNonce()
      const warnings: Array<string> = []
      for (const reason of [null, new Error("cancelled")]) {
        const controller = new AbortController()
        const cancelled = Cobuild.makeRemoteStore({
          endpoint: server.url,
          writeToken: () => {
            controller.abort(reason)
            return "credential"
          },
          warn: (line) => warnings.push(line)
        })
        expect(await cancelled.send(id, "acquire", owner, controller.signal)).toEqual({
          ok: false,
          kind: "aborted",
          reason: "aborted"
        })
      }
      expect(warnings).toEqual([])
      const store = Cobuild.makeRemoteStore({
        endpoint: server.url,
        writeToken: () => "credential",
        requestTimeoutMs: 100,
        warn: (line) => warnings.push(line)
      })
      const reason = "remote cobuild request timed out after 100ms"
      expect(await store.send(id, "acquire", owner)).toEqual({ ok: false, kind: "unavailable", reason })
      expect(warnings).toEqual([`smthrs: remote cobuild unavailable (${reason}); failing open`])
    } finally {
      await server.close()
    }
  })

  it("keeps the fence when an active coordinator disappears", async () => {
    let online = true
    const store = Cobuild.makeRemoteStore({
      endpoint: "https://cache.example.test",
      writeToken: () => "credential",
      warn: () => {},
      fetch: async () =>
        online
          ? Response.json({ state: "busy", retryAfterMs: 10 })
          : new Response(null, { status: 404 })
    })
    const id = Cobuild.cobuildKey("ctx", "busy")
    expect(await store.send(id, "acquire", Cobuild.newOwnerNonce())).toMatchObject({ state: "busy" })
    online = false
    expect(await store.send(id, "acquire", Cobuild.newOwnerNonce())).toMatchObject({ kind: "unavailable" })
    expect(store.disabledReason?.()).toBe("unavailable")
  })

  it("stops renewing cleanly when the credential reader fails", async () => {
    let available = true
    const warnings: Array<string> = []
    const store = Cobuild.makeRemoteStore({
      endpoint: "https://cache.example.test",
      writeToken: () => {
        if (available) return "private-credential"
        throw new Error("private-credential")
      },
      warn: (message) => warnings.push(message),
      fetch: async () => Response.json({ state: "owned", retryAfterMs: 0 })
    })
    const id = Cobuild.cobuildKey("ctx", "credential")
    const owner = Cobuild.newOwnerNonce()
    expect(await store.send(id, "acquire", owner)).toMatchObject({ state: "owned" })
    available = false
    expect(await store.send(id, "renew", owner)).toMatchObject({ kind: "unauthorized" })
    expect(warnings.join(" ")).not.toContain("private-credential")
  })

  it("cancels a stalled transport without waiting out the request timeout", async () => {
    const controller = new AbortController()
    const started = Promise.withResolvers<void>()
    const store = Cobuild.makeRemoteStore({
      endpoint: "https://cache.example.test",
      writeToken: () => "credential",
      warn: () => {},
      requestTimeoutMs: 60_000,
      fetch: () => {
        started.resolve()
        return new Promise<Response>(() => {})
      }
    })
    const id = Cobuild.cobuildKey("ctx", "stalled")
    const result = store.send(id, "acquire", Cobuild.newOwnerNonce(), controller.signal)
    await started.promise
    controller.abort()
    expect(await result).toMatchObject({ kind: "aborted" })
    expect(store.disabledReason?.()).toBeUndefined()
  }, 2_000)

  it("speaks POST /cobuild/<64-hex> with write bearer auth and handles 200, 429, 403, 404, 503, redaction", async () => {
    const seen: Array<{
      readonly method: string | undefined
      readonly url: string | undefined
      readonly auth: string | undefined
      readonly body: unknown
    }> = []
    let mode: "ok" | "429" | "503" | "403" | "404" = "ok"
    const server = await startLoopbackServer((request, body, response) => {
      seen.push({
        method: request.method,
        url: request.url,
        auth: request.headers.authorization,
        body: body === "" ? undefined : JSON.parse(body)
      })
      if (mode === "429") {
        response.writeHead(429, { "retry-after": "1" }).end()
        return
      }
      if (mode === "503") {
        response.writeHead(503).end("backend down")
        return
      }
      if (mode === "403") {
        response.writeHead(403).end("read-only token")
        return
      }
      if (mode === "404") {
        response.writeHead(404).end()
        return
      }
      response.writeHead(200, { "content-type": "application/json" })
      response.end(JSON.stringify({ state: "owned", retryAfterMs: 0 }))
    })

    try {
      const warnings: Array<string> = []
      const writeSecret = "super-secret-write-token-987654"
      const remote = Cobuild.makeRemoteStore({
        endpoint: server.url,
        writeToken: () => writeSecret,
        warn: (line) => warnings.push(line),
        consecutiveFailureLimit: 2
      })
      const id = Cobuild.cobuildKey("ctx-1", "key-1")
      const owner = Cobuild.newOwnerNonce()

      expect(await remote.send(id, "acquire", owner)).toEqual({ ok: true, state: "owned", retryAfterMs: 0 })
      expect(seen[0]).toEqual({
        method: "POST",
        url: `/cobuild/${id}`,
        auth: `Bearer ${writeSecret}`,
        body: { op: "acquire", owner }
      })

      // 429 backs off and does NOT disable remote cobuild.
      mode = "429"
      const throttled = await remote.send(id, "acquire", owner)
      expect(throttled.ok).toBe(false)
      if (!throttled.ok) {
        expect(throttled.kind).toBe("throttled")
        expect(throttled.retryAfterMs).toBe(1_000)
      }
      expect(remote.disabledReason?.()).toBeUndefined()

      // 503 fails open; 2 consecutive failures disable remote cobuild.
      mode = "503"
      const first503 = await remote.send(id, "acquire", owner)
      expect(first503.ok).toBe(false)
      expect(remote.disabledReason?.()).toBeUndefined()
      const second503 = await remote.send(id, "acquire", owner)
      expect(second503.ok).toBe(false)
      expect(remote.disabledReason?.()).toBe("unavailable")

      // 403 disables immediately as unauthorized.
      const authWarnings: Array<string> = []
      const authRemote = Cobuild.makeRemoteStore({
        endpoint: server.url,
        writeToken: () => writeSecret,
        warn: (line) => authWarnings.push(line)
      })
      mode = "403"
      const denied = await authRemote.send(id, "acquire", owner)
      expect(denied.ok).toBe(false)
      if (!denied.ok) expect(denied.kind).toBe("unauthorized")
      expect(authRemote.disabledReason?.()).toBe("unauthorized")
      expect(authWarnings.join("\n")).not.toContain(writeSecret)

      // 404 disables immediately as unsupported (older cache server).
      const oldWarnings: Array<string> = []
      const oldRemote = Cobuild.makeRemoteStore({
        endpoint: server.url,
        writeToken: () => writeSecret,
        warn: (line) => oldWarnings.push(line)
      })
      mode = "404"
      const unsupported = await oldRemote.send(id, "acquire", owner)
      expect(unsupported.ok).toBe(false)
      if (!unsupported.ok) expect(unsupported.kind).toBe("unsupported")
      expect(oldRemote.disabledReason?.()).toBe("unsupported")

      // Redacts bearer tokens if a fetch error echoes them.
      const redactWarnings: Array<string> = []
      const leakyRemote = Cobuild.makeRemoteStore({
        endpoint: "https://cache.example.invalid",
        writeToken: () => writeSecret,
        fetch: async () => {
          throw new Error(`network failure carrying ${writeSecret}`)
        },
        warn: (line) => redactWarnings.push(line)
      })
      const leakyRes = await leakyRemote.send(id, "acquire", owner)
      expect(leakyRes.ok).toBe(false)
      if (!leakyRes.ok) expect(leakyRes.reason).not.toContain(writeSecret)
      expect(redactWarnings.join("\n")).not.toContain(writeSecret)
      expect(redactWarnings.join("\n")).toContain("[redacted]")

      // Rejects plain HTTP off loopback and embedded credentials.
      expect(() =>
        Cobuild.makeRemoteStore({
          endpoint: "http://cache.example.com",
          writeToken: () => writeSecret,
          warn: () => {}
        })
      ).toThrow(/HTTPS/)
      expect(() =>
        Cobuild.makeRemoteStore({
          endpoint: "https://user:pass@cache.example.com",
          writeToken: () => writeSecret,
          warn: () => {}
        })
      ).toThrow(/credentials/)
    } finally {
      await server.close()
    }
  })
})

describe("CobuildLease", () => {
  const remoteLease = (send: Cobuild.CobuildStore["send"], signal?: AbortSignal) => {
    const clock = { mono: 0, wall: 0 }
    let losses = 0
    const lease = startLease({
      store: { kind: "remote", send },
      cobuildId: Cobuild.cobuildKey("ctx", "renewal"),
      owner: Cobuild.newOwnerNonce(),
      settings: {
        ...Cobuild.defaultSettings,
        leaseTtlMs: 100,
        renewIntervalMs: 30,
        now: () => clock.mono,
        wallNow: () => clock.wall
      },
      acquiredAtMono: 0,
      acquiredAtWall: 0,
      onLost: () => {
        losses++
      },
      signal
    })
    return { clock, lease, losses: () => losses }
  }

  it.each(["mono", "wall"] as const)("rejects an owned reply delivered at the renewed %s deadline", async (axis) => {
    const operations: Array<string> = []
    const { clock, lease, losses } = remoteLease(async (_id, op) => {
      operations.push(op)
      clock[axis] += 100
      return { ok: true, state: "owned", retryAfterMs: 0 }
    })
    try {
      expect(await lease.verifyForRemotePublish()).toBe(false)
      expect(lease.isOwned()).toBe(false)
      expect(losses()).toBe(1)
    } finally {
      await lease.finish()
    }
    expect(operations).toEqual(["renew"])
  })

  it("retries a transient failure once and counts the renewed lease from the second send", async () => {
    const operations: Array<string> = []
    const { clock, lease, losses } = remoteLease(async (_id, op) => {
      operations.push(op)
      if (operations.length === 1) {
        clock.mono = 20
        return { ok: false, kind: "unavailable", reason: "busy" }
      }
      clock.mono = 119
      return { ok: true, state: "owned", retryAfterMs: 0 }
    })
    try {
      expect(await lease.verifyForRemotePublish()).toBe(true)
      expect(lease.isOwned()).toBe(true)
      clock.mono++
      expect(lease.isOwned()).toBe(false)
      expect(losses()).toBe(0)
    } finally {
      await lease.finish()
    }
    expect(operations).toEqual(["renew", "renew"])
  })

  it.each(["unauthorized", "unsupported", "aborted", "unavailable"] as const)(
    "bounds pre-publish retries after %s and reports loss exactly once",
    async (kind) => {
      const operations: Array<string> = []
      const { lease, losses } = remoteLease(async (_id, op) => {
        operations.push(op)
        return { ok: false, kind, reason: kind }
      })
      try {
        expect(await lease.verifyForRemotePublish()).toBe(false)
        expect(await lease.verifyForRemotePublish()).toBe(false)
        expect(losses()).toBe(1)
      } finally {
        await lease.fail()
      }
      expect(operations).toEqual(kind === "unavailable" ? ["renew", "renew"] : ["renew"])
    }
  )

  it.each([30, 99, 100])("bounds background retries by the remaining lease at %i ms", async (elapsed) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const operations: Array<string> = []
    const { clock, lease, losses } = remoteLease(async (_id, op) => {
      operations.push(op)
      if (operations.length === 1) {
        clock.wall = elapsed
        return { ok: false, kind: "throttled", reason: "busy" }
      }
      return { ok: true, state: "owned", retryAfterMs: 0 }
    })
    try {
      await vi.advanceTimersByTimeAsync(39)
      expect(operations).toEqual(["renew"])
      await vi.advanceTimersByTimeAsync(1)
      if (elapsed === 30) {
        expect(operations).toEqual(["renew", "renew"])
        expect(lease.isOwned()).toBe(true)
        expect(losses()).toBe(0)
      } else {
        expect(operations).toEqual(["renew"])
        expect(lease.isOwned()).toBe(false)
        expect(losses()).toBe(1)
      }
    } finally {
      await lease.abandon()
      vi.useRealTimers()
    }
  })

  it("skips a background renewal if the event loop resumes after expiry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const operations: Array<string> = []
    const { clock, lease, losses } = remoteLease(async (_id, op) => {
      operations.push(op)
      return { ok: true, state: "owned", retryAfterMs: 0 }
    })
    try {
      clock.mono = 101
      await vi.advanceTimersByTimeAsync(30)
      expect(losses()).toBe(1)
      expect(operations).toEqual([])
    } finally {
      await lease.abandon()
      vi.useRealTimers()
    }
  })

  it.each(["return", "throw"])("propagates cancellation during verification (%s)", async (mode) => {
    const run = new AbortController()
    const publish = new AbortController()
    let aborted = false
    const { lease, losses } = remoteLease(async (_id, _op, _owner, signal) => {
      publish.abort()
      aborted = signal?.aborted === true
      if (mode === "throw") throw new Error("cancelled")
      return { ok: false, kind: "aborted", reason: "cancelled" }
    }, run.signal)
    try {
      expect(await lease.verifyForRemotePublish(publish.signal)).toBe(false)
      expect(aborted).toBe(true)
      expect(run.signal.aborted).toBe(false)
      expect(losses()).toBe(0)
    } finally {
      await lease.abandon()
    }
  })

  it.each(["finish", "fail"] as const)("sends %s only once even if the terminal reply is lost", async (terminal) => {
    const operations: Array<string> = []
    const { lease, losses } = remoteLease(async (_id, op) => {
      operations.push(op)
      if (op === terminal) throw new Error("reply lost")
      return { ok: true, state: "owned", retryAfterMs: 0 }
    })
    expect(await lease.verifyForRemotePublish()).toBe(true)
    await lease[terminal]()
    await lease[terminal]()
    expect(await lease.verifyForRemotePublish()).toBe(false)
    expect(operations).toEqual(["renew", terminal])
    expect(losses()).toBe(0)
  })

  it("can release a local lease without contacting a remote publisher", async () => {
    const settings = Effect.runSync(Cobuild.Services)
    const operations: Array<string> = []
    const lease = startLease({
      store: {
        kind: "local",
        async send(_id, op) {
          operations.push(op)
          return { ok: true, state: "owned", retryAfterMs: 0 }
        },
        async release() {
          operations.push("release")
          throw new Error("already removed")
        }
      },
      cobuildId: Cobuild.cobuildKey("ctx", "local"),
      owner: settings.newOwner(),
      settings,
      acquiredAtMono: settings.now(),
      acquiredAtWall: settings.wallNow(),
      onLost: () => {
        operations.push("lost")
      }
    })
    expect(await lease.verifyForRemotePublish()).toBe(true)
    await lease.abandon()
    await lease.abandon()
    expect(lease.isOwned()).toBe(false)
    expect(operations).toEqual(["release"])
  })

  it("honors cancellation while waiting for an in-flight background renewal", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const operations: Array<string> = []
    const reply = Promise.withResolvers<Cobuild.StoreResult>()
    const { lease, losses } = remoteLease((_id, op) => {
      operations.push(op)
      return reply.promise
    })
    try {
      await vi.advanceTimersByTimeAsync(30)
      const controller = new AbortController()
      const verification = lease.verifyForRemotePublish(controller.signal)
      controller.abort()
      reply.resolve({ ok: true, state: "owned", retryAfterMs: 0 })
      expect(await verification).toBe(false)
      expect(operations).toEqual(["renew"])
      expect(losses()).toBe(0)
    } finally {
      reply.resolve({ ok: false, kind: "aborted", reason: "cleanup" })
      await lease.abandon()
      vi.useRealTimers()
    }
  })

  it("stops renewing on a rejected store request and never marks it finished", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const operations: Array<string> = []
    const { lease, losses } = remoteLease(async (_id, op) => {
      operations.push(op)
      throw new Error("store disconnected")
    })
    try {
      await vi.advanceTimersByTimeAsync(100)
      expect(await lease.verifyForRemotePublish()).toBe(false)
      expect(losses()).toBe(1)
    } finally {
      await lease.finish()
      vi.useRealTimers()
    }
    expect(operations).toEqual(["renew"])
  })

  it("never schedules renewal for a lease acquired after cancellation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const controller = new AbortController()
    controller.abort()
    const { lease, losses } = remoteLease(async () => {
      throw new Error("cancelled lease should be idle")
    }, controller.signal)
    try {
      expect(lease.isOwned()).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
      expect(losses()).toBe(0)
    } finally {
      await lease.abandon()
      vi.useRealTimers()
    }
  })

  it("renews automatically and stops publishing/finishing when lease is lost", async () => {
    const ops: Array<string> = []
    let answer: "owned" | "lost" = "owned"
    const store: Cobuild.CobuildStore = {
      kind: "remote",
      async send(_id, op) {
        ops.push(op)
        return { ok: true, state: op === "finish" ? "finished" : answer, retryAfterMs: 0 }
      }
    }
    let lostCount = 0
    // Advance the renewal timer and both expiry clocks together, even on a busy runner.
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] })
    try {
      const now = () => performance.now()
      const wallNow = () => Date.now()
      const lease = startLease({
        store,
        cobuildId: Cobuild.cobuildKey("ctx", "key"),
        owner: Cobuild.newOwnerNonce(),
        settings: {
          ...Cobuild.defaultSettings,
          leaseTtlMs: 250,
          renewIntervalMs: 40,
          now,
          wallNow
        },
        acquiredAtMono: now(),
        acquiredAtWall: wallNow(),
        onLost: () => {
          lostCount += 1
        }
      })

      await vi.advanceTimersByTimeAsync(80)
      expect(ops).toEqual(["renew", "renew"])
      expect(lease.isOwned()).toBe(true)

      answer = "lost"
      await vi.advanceTimersByTimeAsync(40)
      expect(ops).toEqual(["renew", "renew", "renew"])
      expect(lease.isOwned()).toBe(false)
      expect(lostCount).toBe(1)
      expect(await lease.verifyForRemotePublish()).toBe(false)

      const opsBeforeFinish = ops.length
      await lease.finish()
      expect(ops.length).toBe(opsBeforeFinish)
    } finally {
      vi.useRealTimers()
    }
  })

  it("detects local expiry before pre-publish verification", async () => {
    let mono = 1_000
    let wall = 10_000
    const ops: Array<string> = []
    const store: Cobuild.CobuildStore = {
      kind: "remote",
      async send(_id, op) {
        ops.push(op)
        return { ok: true, state: "owned", retryAfterMs: 0 }
      }
    }
    let lost = false
    const lease = startLease({
      store,
      cobuildId: Cobuild.cobuildKey("ctx", "key-expire"),
      owner: Cobuild.newOwnerNonce(),
      settings: {
        ...Cobuild.defaultSettings,
        leaseTtlMs: 30_000,
        renewIntervalMs: 10_000,
        now: () => mono,
        wallNow: () => wall
      },
      acquiredAtMono: mono,
      acquiredAtWall: wall,
      onLost: () => {
        lost = true
      }
    })
    // Simulate process freeze past 30s lease TTL.
    mono += 35_000
    wall += 35_000
    expect(lease.isOwned()).toBe(false)
    expect(await lease.verifyForRemotePublish()).toBe(false)
    expect(lost).toBe(true)
    expect(ops).toEqual([])
    await lease.abandon()
  })

  it("aborts a stalled background renewal immediately on abandon and does not report abort as lease loss", async () => {
    const renewStarted = Promise.withResolvers<void>()
    let renewAborted = false
    const store: Cobuild.CobuildStore = {
      kind: "remote",
      send(_id, op, _owner, signal) {
        if (op === "renew") {
          renewStarted.resolve()
          return new Promise<Cobuild.StoreResult>((resolve) => {
            if (signal?.aborted) {
              renewAborted = true
              resolve({ ok: false, kind: "aborted", reason: "aborted" })
              return
            }
            signal?.addEventListener("abort", () => {
              renewAborted = true
              resolve({ ok: false, kind: "aborted", reason: "aborted" })
            }, { once: true })
          })
        }
        return Promise.resolve({ ok: true, state: "owned", retryAfterMs: 0 })
      }
    }
    let lostCount = 0
    const lease = startLease({
      store,
      cobuildId: Cobuild.cobuildKey("ctx", "key-abandon-fast"),
      owner: Cobuild.newOwnerNonce(),
      settings: {
        ...Cobuild.defaultSettings,
        leaseTtlMs: 30_000,
        renewIntervalMs: 10
      },
      acquiredAtMono: performance.now(),
      acquiredAtWall: Date.now(),
      onLost: () => {
        lostCount += 1
      }
    })
    await renewStarted.promise
    const started = performance.now()
    await lease.abandon()
    expect(renewAborted).toBe(true)
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(lostCount).toBe(0)

    // Aborting verifyForRemotePublish returns false cleanly without triggering onLost.
    const controller = new AbortController()
    controller.abort(new Error("cancelled"))
    const lease2 = startLease({
      store: {
        kind: "remote",
        send: async () => ({ ok: false, kind: "aborted", reason: "aborted" })
      },
      cobuildId: Cobuild.cobuildKey("ctx", "key-verify-abort"),
      owner: Cobuild.newOwnerNonce(),
      settings: Cobuild.defaultSettings,
      acquiredAtMono: performance.now(),
      acquiredAtWall: Date.now(),
      onLost: () => {
        lostCount += 1
      }
    })
    expect(await lease2.verifyForRemotePublish(controller.signal)).toBe(false)
    expect(lostCount).toBe(0)
    await lease2.abandon()
  })

  it("abandons instead of sending fail in domain scope and halts renewals on run-signal cancellation while still releasing local locks", async () => {
    const ops: Array<string> = []
    let released = 0
    const localStore: Cobuild.CobuildStore = {
      kind: "local",
      async send(_id, op) {
        ops.push(op)
        return { ok: true, state: "owned", retryAfterMs: 0 }
      },
      async release() {
        released += 1
      }
    }
    const domainLease = startLease({
      store: localStore,
      cobuildId: Cobuild.cobuildDomainKey("github:org/repo:branch:main", "key-dom-fail"),
      owner: Cobuild.newOwnerNonce(),
      settings: { ...Cobuild.defaultSettings, leaseTtlMs: 30_000, renewIntervalMs: 10_000 },
      acquiredAtMono: performance.now(),
      acquiredAtWall: Date.now(),
      scope: "domain",
      onLost: () => {}
    })
    expect(domainLease.scope).toBe("domain")
    await domainLease.fail()
    expect(ops).toEqual([])
    expect(released).toBe(1)
    expect(domainLease.isOwned()).toBe(false)

    // Run-signal abort stops renewals immediately without reporting lease loss, blocks publish/finish,
    // and still releases an active local lock on abandon().
    const runAbort = new AbortController()
    let lostCount = 0
    const renewOps: Array<string> = []
    let localReleases = 0
    const cancelledLocal = startLease({
      store: {
        kind: "local",
        async send(_id, op) {
          renewOps.push(op)
          return { ok: true, state: "owned", retryAfterMs: 0 }
        },
        async release() {
          localReleases += 1
        }
      },
      cobuildId: Cobuild.cobuildDomainKey("github:org/repo:branch:main", "key-sig-abort"),
      owner: Cobuild.newOwnerNonce(),
      settings: { ...Cobuild.defaultSettings, leaseTtlMs: 30_000, renewIntervalMs: 20 },
      acquiredAtMono: performance.now(),
      acquiredAtWall: Date.now(),
      scope: "domain",
      signal: runAbort.signal,
      onLost: () => {
        lostCount += 1
      }
    })
    runAbort.abort(new Error("superseded"))
    await sleep(60)
    expect(renewOps).toEqual([])
    expect(cancelledLocal.isOwned()).toBe(false)
    expect(await cancelledLocal.verifyForRemotePublish()).toBe(false)
    expect(lostCount).toBe(0)
    await cancelledLocal.abandon()
    expect(localReleases).toBe(1)
  })
})

describe("Cobuild eligibility and trust boundaries", () => {
  it("permits remote cobuild only with trusted write credentials and no untrusted publishNamespace", () => {
    const trusted: Workspace.RemoteCacheAccess = {
      endpoint: "https://cache.example.test",
      credentials: { _tag: "split", readTokenEnv: "R", writeTokenEnv: "W" },
      readToken: () => "read-tok",
      writeToken: () => "write-tok",
      publishNamespace: undefined,
      enabled: true
    }
    expect(Cobuild.canUseRemoteCobuild(trusted)).toBe(true)
    expect(Cobuild.canUseRemoteCobuild({ ...trusted, peerScope: "peer-private" })).toBe(false)
    expect(Cobuild.canUseRemoteCobuild(undefined)).toBe(false)
    expect(Cobuild.canUseRemoteCobuild({ ...trusted, enabled: false })).toBe(false)
    expect(Cobuild.canUseRemoteCobuild({ ...trusted, publishNamespace: "pr-42" })).toBe(false)
    expect(Cobuild.canUseRemoteCobuild({ ...trusted, writeToken: () => undefined })).toBe(false)
    expect(Cobuild.canUseRemoteCobuild({ ...trusted, writeToken: () => "   " })).toBe(false)
    expect(Cobuild.canUseRemoteCobuild(trusted, { SMITHERS_CACHE_NAMESPACE: "pr-42" })).toBe(false)
    expect(Cobuild.canUseRemoteCobuild(trusted, { SMITHERS_CACHE_NAMESPACE: "   " })).toBe(true)

    // resolveSessionPolicy isolates PR/fork namespaces and read-only credentials from cross-commit domains.
    const warnings: Array<string> = []
    const domainOnly = Cobuild.resolveSessionPolicy({
      environment: { SMITHERS_COBUILD_DOMAIN: "github:org/repo:branch:main" },
      remoteCache: trusted,
      warn: (line) => warnings.push(line)
    })
    expect(domainOnly).toEqual({
      scope: "domain",
      context: "github:org/repo:branch:main",
      domain: "github:org/repo:branch:main",
      attemptContext: undefined,
      publishNamespace: undefined,
      remoteEligible: true
    })
    expect(warnings).toEqual([])

    const prWarnings: Array<string> = []
    expect(
      Cobuild.resolveSessionPolicy({
        environment: {
          SMITHERS_COBUILD_DOMAIN: "github:org/repo:branch:main",
          SMITHERS_CACHE_NAMESPACE: "pr-12"
        },
        remoteCache: trusted,
        warn: (line) => prWarnings.push(line)
      })
    ).toBeUndefined()
    expect(prWarnings.join("\n")).toContain("cross-commit cobuild disabled under publish namespace")

    // With both domain and attempt context under a PR namespace, falls back to local isolated attempt only.
    const prFallback = Cobuild.resolveSessionPolicy({
      environment: {
        SMITHERS_COBUILD_DOMAIN: "github:org/repo:branch:main",
        SMITHERS_COBUILD_CONTEXT: "attempt-pr-12",
        SMITHERS_CACHE_NAMESPACE: "pr-12"
      },
      remoteCache: trusted,
      warn: () => {}
    })
    expect(prFallback).toEqual({
      scope: "attempt",
      context: "attempt-pr-12",
      domain: undefined,
      attemptContext: "attempt-pr-12",
      publishNamespace: "pr-12",
      remoteEligible: false
    })

    // Read-only remote credential refuses cross-commit domain even without a publish namespace.
    const roWarnings: Array<string> = []
    expect(
      Cobuild.resolveSessionPolicy({
        environment: { SMITHERS_COBUILD_DOMAIN: "github:org/repo:branch:main" },
        remoteCache: { ...trusted, writeToken: () => undefined },
        warn: (line) => roWarnings.push(line)
      })
    ).toBeUndefined()
    expect(roWarnings.join("\n")).toContain("trusted write credentials required")
  })

  it("admits only deterministic declared-input side-effect-free targets", () => {
    const baseCtx = { readCache: true, heldBack: false, remotelyPublishable: true }
    expect(Cobuild.isEligibleNode(makeNode(), baseCtx)).toBe(true)
    expect(Cobuild.isEligibleNode(makeNode({ rule: "Shell.Test", family: "process" }), baseCtx)).toBe(true)
    expect(
      Cobuild.isEligibleNode(makeNode({ rule: "Typecheck", family: "body", evidence: { mode: "declared" } }), baseCtx)
    ).toBe(true)

    expect(
      Cobuild.isEligibleNode(makeNode({ rule: "Vitest", family: "body", evidence: { mode: "attempt" } }), baseCtx)
    ).toBe(false)

    // Exclusions:
    expect(Cobuild.isEligibleNode(makeNode(), { ...baseCtx, readCache: false })).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode(), { ...baseCtx, heldBack: true })).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ cacheable: false }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ uncachedBecause: "incomplete contract" }), baseCtx)).toBe(false)
    expect(
      Cobuild.isEligibleNode(
        makeNode({
          observed: { key: "k", ignore: [], quiet: [], readAsData: [], byValue: [], variables: {} }
        }),
        baseCtx
      )
    ).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ mode: "write" }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ approval: "abc" }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ secrets: [{} as never] }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ serviceDeps: ["//:svc"] }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ shards: 2 }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ machine: "m1" }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ sandbox: { network: true } }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ sandbox: { network: "loopback" } }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ rule: "Shell.Run", family: "process" }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ rule: "Git.Commit", family: "outward" }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ rule: "Npm.Publish", family: "outward" }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ rule: "Fetch", family: "fetch" }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ rule: "Docker.Build", family: "container" }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ rule: "Agent.Lint", family: "agent" }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ rule: "Repo.Target", family: "repository" }), baseCtx)).toBe(false)
    expect(Cobuild.isEligibleNode(makeNode({ rule: "Filegroup", family: "value" }), baseCtx)).toBe(false)
    expect(
      Cobuild.isEligibleNode(
        makeNode({ rule: "Vitest", family: "body", evidence: { mode: "attempt" } }),
        { ...baseCtx, remotelyPublishable: false }
      )
    ).toBe(false)
  })
})

describe("Executor.scheduleEffect nonblocking deferral", () => {
  it("runs independent ready work immediately when a target defers even with jobs=1", async () => {
    const events: Array<string> = []
    let aAttempts = 0
    await Effect.runPromise(
      Executor.scheduleEffect(
        [plannedTarget("//:a"), plannedTarget("//:b"), plannedTarget("//:c", ["//:a"])],
        1,
        (label) =>
          Effect.sync(() => {
            if (label === "//:a") {
              aAttempts += 1
              if (aAttempts === 1) {
                events.push("a:defer")
                return Executor.defer(35)
              }
              events.push("a:done")
              return
            }
            events.push(`${label.slice(3)}:done`)
          })
      )
    )
    expect(events).toEqual(["a:defer", "b:done", "a:done", "c:done"])
  })

  it("wakes a deferred target while another target is still running and aborts cleanly while deferred", async () => {
    const events: Array<string> = []
    const bRelease = Promise.withResolvers<void>()
    let aAttempts = 0
    await Effect.runPromise(
      Executor.scheduleEffect(
        [plannedTarget("//:a"), plannedTarget("//:b")],
        2,
        (label) =>
          Effect.gen(function*() {
            if (label === "//:a") {
              aAttempts += 1
              if (aAttempts === 1) {
                events.push("a:defer")
                return Executor.defer(25)
              }
              events.push("a:done-while-b-running")
              bRelease.resolve()
              return
            }
            events.push("b:start")
            yield* Effect.promise(() => bRelease.promise)
            events.push("b:done")
          })
      )
    )
    expect(events).toEqual(["a:defer", "b:start", "a:done-while-b-running", "b:done"])

    // Abort wakes a waiting deferred target immediately without waiting for retryAfterMs.
    const controller = new AbortController()
    const started = performance.now()
    setTimeout(() => controller.abort(new Error("stop now")), 20)
    await expect(
      Effect.runPromise(
        Executor.scheduleEffect(
          [plannedTarget("//:slow")],
          1,
          () => Effect.succeed(Executor.defer(60_000)),
          controller.signal
        )
      )
    ).rejects.toThrow(/stop now/)
    expect(performance.now() - started).toBeLessThan(2_000)
  })

  it("re-probes a due deferred target ahead of work that became ready after it", async () => {
    const events: Array<string> = []
    let aAttempts = 0
    await Effect.runPromise(
      Executor.scheduleEffect(
        [
          plannedTarget("//:a"),
          plannedTarget("//:b1"),
          plannedTarget("//:b2", ["//:b1"]),
          plannedTarget("//:b3", ["//:b2"]),
          plannedTarget("//:b4", ["//:b3"])
        ],
        1,
        (label) =>
          Effect.gen(function*() {
            if (label === "//:a") {
              aAttempts += 1
              if (aAttempts === 1) {
                events.push("a:defer")
                return Executor.defer(5)
              }
              events.push("a:done")
              return
            }
            yield* Effect.promise(() => sleep(25))
            events.push(`${label.slice(3)}:done`)
          })
      )
    )
    // A chain that keeps the ready list fed must not hold the deferred target until it drains.
    expect(events[0]).toBe("a:defer")
    expect(events.indexOf("a:done")).toBeLessThan(events.indexOf("b4:done"))
    expect(events.filter((event) => event.endsWith(":done")).length).toBe(5)
  })

  it("lets other ready work in between retries of a preferred target that defers with no delay", async () => {
    const events: Array<string> = []
    let aAttempts = 0
    await Effect.runPromise(
      Executor.scheduleEffect(
        [plannedTarget("//:a"), plannedTarget("//:b")],
        1,
        (label) =>
          Effect.sync(() => {
            if (label === "//:a") {
              aAttempts += 1
              if (aAttempts <= 3) {
                events.push("a:defer")
                return Executor.defer(0)
              }
              events.push("a:done")
              return
            }
            events.push("b:done")
          }),
        undefined,
        { priority: new Map([["//:a", 10]]) }
      )
    )
    expect(events).toEqual(["a:defer", "b:done", "a:defer", "a:defer", "a:done"])
  })

  it("handles deferred exclusive targets alongside ordinary work and honors duration ordering", async () => {
    const events: Array<string> = []
    let excAttempts = 0
    await Effect.runPromise(
      Executor.scheduleEffect(
        [
          plannedTarget("//:exc", [], true),
          plannedTarget("//:short"),
          plannedTarget("//:long"),
          plannedTarget("//:after-exc", ["//:exc"])
        ],
        2,
        (label) =>
          Effect.sync(() => {
            if (label === "//:exc") {
              excAttempts += 1
              if (excAttempts === 1) {
                events.push("exc:defer")
                return Executor.defer(15)
              }
              events.push("exc:done")
              return
            }
            events.push(`${label.slice(3)}:done`)
          }),
        undefined,
        {
          durations: new Map([
            ["//:short", 10],
            ["//:long", 500],
            ["//:exc", 20],
            ["//:after-exc", 100]
          ])
        }
      )
    )
    // Ordinary work drains first in duration order (long then short), then exc defers and completes before after-exc.
    expect(events).toEqual(["long:done", "short:done", "exc:defer", "exc:done", "after-exc:done"])
  })
})

describe("Cobuild session fencing and bounds", () => {
  const sessionOptions = (
    root: string,
    overrides: Partial<Cobuild.OpenSessionOptions> = {}
  ): Cobuild.OpenSessionOptions => ({
    workspaceRoot: root,
    cacheDirectory: ".flows",
    environment: { SMITHERS_COBUILD_CONTEXT: "attempt-session" },
    remoteCache: undefined,
    log: () => undefined,
    warn: () => undefined,
    settings: Cobuild.defaultSettings,
    ...overrides
  })

  it("gives a local lease back when the caller aborts as the grant arrives", async () => {
    const root = await makeTempDir("smithers-cobuild-session-")
    const controller = new AbortController()
    let wallReads = 0
    const aborting = Cobuild.openSession(sessionOptions(root, {
      settings: {
        ...Cobuild.defaultSettings,
        // The second read is the local store's own, inside the acquire that grants the lease.
        wallNow: () => {
          wallReads += 1
          if (wallReads === 2) controller.abort(new Error("stop"))
          return Date.now()
        }
      }
    }))!
    const request = { label: "//:build", key: "key-abort", timeoutMs: 60_000, remotePublishable: false }
    expect(await aborting.enter({ ...request, signal: controller.signal })).toEqual({ _tag: "aborted" })
    expect(wallReads).toBe(2)

    // Nothing holds the lease, so the next runner owns it at once instead of waiting out its TTL.
    const next = Cobuild.openSession(sessionOptions(root))!
    const decision = await next.enter(request)
    if (decision._tag !== "run" || decision.lease === undefined) {
      throw new Error(`expected an owned lease, received ${JSON.stringify(decision)}`)
    }
    expect(decision.lease.isOwned()).toBe(true)
    await decision.lease.abandon()
  })

  it("keeps a wait bounded when the target names no usable timeout", async () => {
    const root = await makeTempDir("smithers-cobuild-session-")
    let mono = 1_000
    const settings: Cobuild.Settings = {
      ...Cobuild.defaultSettings,
      waitBudgetMs: 200,
      busyRetryMs: 40,
      now: () => mono
    }
    const owner = Cobuild.openSession(sessionOptions(root, { settings }))!
    const waiter = Cobuild.openSession(sessionOptions(root, { settings }))!
    const held = await owner.enter({
      label: "//:build",
      key: "key-untimed",
      timeoutMs: 60_000,
      remotePublishable: false
    })
    if (held._tag !== "run" || held.lease === undefined) throw new Error("expected an owned lease")
    try {
      const request = { label: "//:build", key: "key-untimed", timeoutMs: Number.NaN, remotePublishable: false }
      expect(await waiter.enter(request)).toEqual({ _tag: "defer", retryAfterMs: 40 })
      mono += 250
      expect(await waiter.enter(request)).toMatchObject({ _tag: "run", lease: undefined, mode: "fail-open" })
    } finally {
      await held.lease.abandon()
    }
  })

  it("keeps a run no remote lease covers from publishing once the coordinator stops answering", async () => {
    const root = await makeTempDir("smithers-cobuild-session-")
    let status = 503
    const remoteCache: Workspace.RemoteCacheAccess = {
      endpoint: "https://cache.example.test",
      credentials: { _tag: "split", readTokenEnv: "R", writeTokenEnv: "W" },
      readToken: () => "read-tok",
      writeToken: () => "write-tok",
      publishNamespace: undefined,
      enabled: true
    }
    const open = (context: string): Cobuild.Session =>
      Cobuild.openSession(sessionOptions(root, {
        environment: { SMITHERS_COBUILD_CONTEXT: context },
        remoteCache,
        settings: {
          ...Cobuild.defaultSettings,
          consecutiveFailureLimit: 1,
          fetch: (async () => new Response(null, { status })) as typeof globalThis.fetch
        }
      }))!
    const request = (key: string) => ({ label: `//:${key}`, key, timeoutMs: 60_000, remotePublishable: true })

    // The request that finds the coordinator down runs with no lease and stays local.
    const unavailable = open("attempt-unavailable")
    expect(await unavailable.enter(request("first"))).toMatchObject({
      _tag: "run",
      lease: undefined,
      allowRemotePublish: false,
      mode: "fail-open"
    })
    // Later targets are coordinated on this machine only: another runner may hold the remote lease.
    const local = await unavailable.enter(request("second"))
    expect(local).toMatchObject({ _tag: "run", allowRemotePublish: false, mode: "local" })
    if (local._tag === "run") await local.lease?.abandon()

    // A service with no cobuild route holds nobody's lease, so an ordinary publication stays allowed.
    status = 404
    const older = open("attempt-older")
    expect(await older.enter(request("third"))).toMatchObject({
      _tag: "run",
      lease: undefined,
      allowRemotePublish: true
    })
    const afterOlder = await older.enter(request("fourth"))
    expect(afterOlder).toMatchObject({ _tag: "run", allowRemotePublish: true, mode: "local" })
    if (afterOlder._tag === "run") await afterOlder.lease?.abandon()
  })

  it("tracks session phase transitions cleanly and avoids re-entering after finished", async () => {
    const root = await makeTempDir("smithers-cobuild-phase-")
    let nowMs = 10_000
    let mono = 1_000
    const settings: Cobuild.Settings = {
      ...Cobuild.defaultSettings,
      waitBudgetMs: 500,
      busyRetryMs: 25,
      finishedMissRetries: 1,
      finishedMissDelayMs: 20,
      now: () => mono,
      wallNow: () => nowMs
    }
    const owner = Cobuild.openSession(sessionOptions(root, { settings }))!
    const waiter = Cobuild.openSession(sessionOptions(root, { settings }))!
    const req = { label: "//:build", key: "key-phase", timeoutMs: 60_000, remotePublishable: false }

    expect(owner.phase("//:build", "key-phase")).toBe("fresh")
    const held = await owner.enter(req)
    if (held._tag !== "run" || held.lease === undefined) throw new Error("expected owned lease")
    // Uncontended owned path leaves no dangling wait phase.
    expect(owner.phase("//:build", "key-phase")).toBe("fresh")

    // Busy poll moves waiter into "waiting".
    expect(await waiter.enter(req)).toEqual({ _tag: "defer", retryAfterMs: 25 })
    expect(waiter.phase("//:build", "key-phase")).toBe("waiting")

    // Owner finishes -> waiter transitions to finished phase.
    await held.lease.finish()
    expect(await waiter.enter(req)).toMatchObject({ _tag: "finished", mode: "local" })
    expect(waiter.phase("//:build", "key-phase")).toEqual({ _tag: "finished", mode: "local" })

    // First miss defers while staying in finished phase; second miss fails open and clears wait state.
    expect(waiter.onFinishedWithoutHit({ label: "//:build", mode: "local", timeoutMs: 60_000 })).toEqual({
      _tag: "defer",
      retryAfterMs: 20
    })
    expect(waiter.phase("//:build", "key-phase")).toEqual({ _tag: "finished", mode: "local" })
    expect(waiter.onFinishedWithoutHit({ label: "//:build", mode: "local", timeoutMs: 60_000 })).toMatchObject({
      _tag: "run",
      lease: undefined,
      mode: "fail-open"
    })
    expect(waiter.phase("//:build", "key-phase")).toBe("fresh")
  })

  it("handles domain-mode foreign failures, remote 403 isolation, follower drop, and takeover metrics safely", async () => {
    const root = await makeTempDir("smithers-cobuild-domain-session-")
    const logs: Array<string> = []
    const domain = "github:org/repo:branch:main"
    const key = "key-domain-fail-open"
    const cobuildId = Cobuild.cobuildDomainKey(domain, key)

    // 1. Foreign `failed` record on a domain cobuildId must fail open (never short-circuit fail).
    const local = await Cobuild.openLocalStore({ workspaceRoot: root, cacheDirectory: ".flows" })
    const foreignOwner = Cobuild.newOwnerNonce()
    expect(await local.send(cobuildId, "acquire", foreignOwner)).toMatchObject({ state: "owned" })
    expect(await local.send(cobuildId, "fail", foreignOwner)).toMatchObject({ state: "failed" })

    const domainSession = Cobuild.openSession(sessionOptions(root, {
      environment: { SMITHERS_COBUILD_DOMAIN: domain },
      log: (line) => logs.push(line)
    }))!
    expect(domainSession.scope).toBe("domain")
    expect(domainSession.domain).toBe(domain)
    expect(
      await domainSession.enter({ label: "//:check", key, timeoutMs: 60_000, remotePublishable: false })
    ).toMatchObject({ _tag: "run", lease: undefined, mode: "fail-open" })
    expect(logs.join("\n")).toContain("cobuild domain reported prior failure; running independently")

    // 2. Follower drop clears wait state and increments `dropped`, and takeover increments `takeover`.
    const leader = Cobuild.openSession(sessionOptions(root, {
      environment: { SMITHERS_COBUILD_DOMAIN: domain },
      settings: { ...Cobuild.defaultSettings, busyRetryMs: 20 }
    }))!
    const followerDrop = Cobuild.openSession(sessionOptions(root, {
      environment: { SMITHERS_COBUILD_DOMAIN: domain },
      settings: { ...Cobuild.defaultSettings, busyRetryMs: 20 }
    }))!
    const followerTakeover = Cobuild.openSession(sessionOptions(root, {
      environment: { SMITHERS_COBUILD_DOMAIN: domain },
      settings: { ...Cobuild.defaultSettings, busyRetryMs: 20 }
    }))!
    const req = { label: "//:shared", key: "key-drop-takeover", timeoutMs: 60_000, remotePublishable: false }
    const held = await leader.enter(req)
    if (held._tag !== "run" || held.lease === undefined) throw new Error("expected owned lease")
    expect(await followerDrop.enter(req)).toMatchObject({ _tag: "defer" })
    expect(await followerTakeover.enter(req)).toMatchObject({ _tag: "defer" })

    const dropSignal = new AbortController()
    dropSignal.abort(new Error("superseded"))
    expect(await followerDrop.enter({ ...req, signal: dropSignal.signal })).toEqual({ _tag: "aborted" })
    expect(followerDrop.phase(req.label, req.key)).toBe("fresh")
    expect(followerDrop.summaryLine()).toContain("1 dropped")

    // Leader abandons -> followerTakeover takes over immediately!
    await held.lease.abandon()
    const taken = await followerTakeover.enter(req)
    if (taken._tag !== "run" || taken.lease === undefined) throw new Error("expected takeover lease")
    expect(followerTakeover.summaryLine()).toContain("1 takeover")
    await taken.lease.abandon()

    // 3. Domain session receiving 403 unauthorized from remote refuses subsequent local domain sharing too.
    const remoteCache: Workspace.RemoteCacheAccess = {
      endpoint: "https://cache.example.test",
      credentials: { _tag: "split", readTokenEnv: "R", writeTokenEnv: "W" },
      readToken: () => "ro",
      writeToken: () => "revoked-write",
      publishNamespace: undefined,
      enabled: true
    }
    const denied = Cobuild.openSession(sessionOptions(root, {
      environment: { SMITHERS_COBUILD_DOMAIN: domain },
      remoteCache,
      settings: {
        ...Cobuild.defaultSettings,
        fetch: (async () => new Response(null, { status: 403 })) as typeof globalThis.fetch
      }
    }))!
    expect(
      await denied.enter({ label: "//:a", key: "k1", timeoutMs: 60_000, remotePublishable: true })
    ).toMatchObject({ _tag: "run", lease: undefined, allowRemotePublish: false, mode: "fail-open" })
    expect(
      await denied.enter({ label: "//:b", key: "k2", timeoutMs: 60_000, remotePublishable: true })
    ).toMatchObject({ _tag: "run", lease: undefined, allowRemotePublish: false, mode: "fail-open" })
  })
})
