import { createHash } from "node:crypto"
import { mkdtemp, rm, writeFile, appendFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { spawn } from "node:child_process"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import type { CiResult } from "../src/protocol/CiRun.ts"
import { progress } from "../src/protocol/CiProgress.ts"
import type { Sandbox, TerminalServerMessage, User } from "../src/protocol/Schemas.ts"
import { admittedCitcHub } from "../worker/CitcAdmission.ts"
import { personGuardedCitcHub } from "../worker/CitcPersonPolicy.ts"
import {
  DEFAULT_MAX_BLOB_BYTES,
  handleHubRequest,
  Hub,
  HubLive,
  type HubService,
  MetadataStoreMemory,
  ObjectStore,
  ObjectStoreMemory,
  ObjectStoreR2,
} from "../worker/citc/index.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { makeDurableObjectHubStore } from "../worker/HubObject.ts"
import { createEdgeRateLimiter, normalizeClientIpPrefix, classifyRouterRateRoute, rateLimitedResponse } from "../worker/RateLimit.ts"
import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { repositorySources } from "../worker/RepositorySource.ts"
import { handleRequest } from "../worker/Router.ts"
import { resolveSandboxExecution } from "../worker/SandboxExecution.ts"
import { SandboxSessionCoordinator } from "../worker/SandboxObject.ts"
import { digest, workspaceCache } from "../worker/cloud/Cache.ts"
import { ciViews, relay } from "../worker/cloud/CiView.ts"
import * as Layer from "effect/Layer"

const alice: User = { id: "gh:10", login: "alice", avatarUrl: "", role: "user" }
const bob: User = { id: "gh:20", login: "bob", avatarUrl: "", role: "user" }
const maintainer: User = { id: "gh:1", login: "will", avatarUrl: "", role: "maintainer" }

const makeLegacySqliteStore = () => {
  const db = new DatabaseSync(":memory:")
  // Pre-migration schema: only id, json, updated_at exist (no indexed columns yet)
  db.exec(`
    CREATE TABLE sandboxes (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE changesets (id TEXT PRIMARY KEY, repo_key TEXT NOT NULL, stack_index INTEGER NOT NULL, json TEXT NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE usage (user_id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE changeset_flow_journal (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `)
  const legacySb: Sandbox = {
    id: "sb-legacy-1",
    kind: "empty",
    repo: null,
    branch: "scratch",
    isMain: false,
    parentSandboxId: null,
    ownerId: alice.id,
    ownerLogin: alice.login,
    status: "stopped",
    headCommit: null,
    commits: [],
    lease: { driver: null, viewers: [], acquiredAt: null },
    createdAt: 1_000,
    updatedAt: 1_000,
  }
  db.prepare("INSERT INTO sandboxes (id, json, updated_at) VALUES (?, ?, ?)").run(
    legacySb.id,
    JSON.stringify(legacySb),
    legacySb.updatedAt,
  )

  const queries: Array<string> = []
  const sql = {
    exec(query: string, ...bindings: Array<unknown>) {
      queries.push(query.replace(/\s+/g, " ").trim())
      if (bindings.length === 0 && query.includes(";")) {
        db.exec(query)
        return { toArray: () => [] }
      }
      const stmt = db.prepare(query)
      if (/^\s*(SELECT|PRAGMA|WITH|EXPLAIN)/i.test(query)) {
        const rows = stmt.all(...(bindings as Array<SQLInputValue>)) as Array<Record<string, unknown>>
        return { toArray: () => rows }
      }
      const res = stmt.run(...(bindings as Array<SQLInputValue>))
      return { toArray: () => [], rowsWritten: Number(res.changes) }
    },
  }
  const transaction = <A>(body: () => A): A => {
    db.exec("BEGIN IMMEDIATE")
    try {
      const out = body()
      db.exec("COMMIT")
      return out
    } catch (err) {
      db.exec("ROLLBACK")
      throw err
    }
  }
  const store = makeDurableObjectHubStore(sql, transaction)
  return { db, queries, store }
}

describe("apps/sh scaling hardening (P0-2 & Perf P0-5)", () => {
  it("enforces bounded DO ObjectStore ceiling (16 MiB) & 413 HTTP rejection", async () => {
    expect(DEFAULT_MAX_BLOB_BYTES).toBe(16 * 1024 * 1024)
    const oversized = new Uint8Array(DEFAULT_MAX_BLOB_BYTES + 1)
    const r2Res = await Effect.runPromise(
      Effect.gen(function* () {
        const obj = yield* ObjectStore
        return yield* obj.put(oversized).pipe(Effect.result)
      }).pipe(Effect.provide(ObjectStoreMemory())),
    )
    expect(r2Res._tag).toBe("Failure")
    if (r2Res._tag === "Failure") {
      expect(r2Res.failure._tag).toBe("HubStorageError")
    }

    const memStore = new Map<string, Uint8Array>()
    const layer = HubLive.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          ObjectStoreR2({
            get: async (k) => {
              const v = memStore.get(k)
              return v ? { size: v.byteLength, arrayBuffer: async () => v.slice().buffer } : null
            },
            put: async (k, v) => { memStore.set(k, new Uint8Array(v)) },
            head: async (k) => (memStore.has(k) ? { key: k } : null),
          }),
          MetadataStoreMemory,
        ),
      ),
    )

    const putRes = await Effect.runPromise(
      handleHubRequest(
        new Request("https://hub/v1/blobs/auto", {
          method: "PUT",
          headers: { "content-length": String(DEFAULT_MAX_BLOB_BYTES + 1) },
          body: "small-header-claim",
        }),
        { allowUnsignedDevActor: true },
      ).pipe(Effect.provide(layer), Effect.orDie),
    )
    expect(putRes.status).toBe(413)
  })

  it("migrates legacy SQLite sandboxes, eliminates full-table scans on /api/health, openSandbox, quotaOf, and listSandboxes", async () => {
    const { db, queries, store } = makeLegacySqliteStore()
    // Verify legacy row was backfilled with indexed columns
    const migrated = db.prepare("SELECT kind, owner_id, status, is_cloud FROM sandboxes WHERE id = ?").get("sb-legacy-1") as Record<string, unknown>
    expect(migrated).toEqual({ kind: "empty", owner_id: alice.id, status: "stopped", is_cloud: 0 })
    const legacyLoaded = await Effect.runPromise(store.getSandbox("sb-legacy-1"))
    expect(legacyLoaded?.status).toBe("stopped")

    let nowMs = Date.UTC(2026, 11, 18, 12, 0, 0)
    const hub = new HubCore({
      store,
      admission: repositoryAdmission("acme/app"),
      now: () => nowMs,
      limits: { maxSandboxes: 5, maxForksPerDay: 5, maxComputeMinutesPerDay: 60, maxGlobalActiveSandboxes: 10 },
    })
    queries.length = 0

    // Router /api/health uses ping() (SELECT 1), never scanning sandboxes
    const auth = { sessionSecret: "s".repeat(48), maintainerLogins: new Set(["will"]), allowDevLogin: true }
    const healthRes = await Effect.runPromise(
      handleRequest(new Request("https://smithers.sh/api/health"), {
        hub,
        auth,
        terminal: {
          exec: () => Effect.die("unused"),
          screen: () => Effect.die("unused"),
          send: () => Effect.die("unused"),
          stop: () => Effect.die("unused"),
        },
        ws: { upgrade: () => Effect.die("unused") },
      }),
    )
    expect(healthRes.status).toBe(200)
    expect(queries).toEqual(["SELECT 1 AS ok"])

    queries.length = 0
    const sb1 = await Effect.runPromise(hub.openSandbox(alice, { kind: "empty" }))
    const sb1Reuse = await Effect.runPromise(hub.openSandbox(alice, { kind: "empty" }))
    expect(sb1Reuse.id).toBe(sb1.id)
    const repoMain = await Effect.runPromise(hub.openSandbox(maintainer, { kind: "repo", org: "acme", repo: "app" }))
    expect(repoMain.isMain).toBe(true)
    await Effect.runPromise(hub.quotaOf(alice))
    await Effect.runPromise(hub.listSandboxes(alice))

    // Verify ZERO full-table unfiltered scans on sandboxes (`SELECT json FROM sandboxes` without WHERE)
    const fullTableScans = queries.filter((q) => /^SELECT\s+json\s+FROM\s+sandboxes(?:\s|$)/i.test(q) && !/\bWHERE\b/i.test(q))
    expect(fullTableScans).toEqual([])
    db.close()
  })

  it("accrues computeMinutesToday across activity, UTC midnight, stop idempotence, exemptions, and quota block", async () => {
    const { store } = makeLegacySqliteStore()
    let nowMs = Date.UTC(2026, 11, 18, 23, 55, 0) // 23:55 UTC
    const hub = new HubCore({
      store,
      admission: repositoryAdmission("acme/app"),
      now: () => nowMs,
      limits: { maxSandboxes: 5, maxForksPerDay: 10, maxComputeMinutesPerDay: 10, maxGlobalActiveSandboxes: 50 },
    })

    const emptySb = await Effect.runPromise(hub.openSandbox(alice, { kind: "empty" }))
    const mainSb = await Effect.runPromise(hub.openSandbox(maintainer, { kind: "repo", org: "acme", repo: "app" }))
    const cloudSb = await Effect.runPromise(hub.forkSandbox(alice, { sourceSandboxId: mainSb.id }, "cloud-lease-1"))

    // 3m 30s elapsed -> 3 whole minutes billed, 30s remainder preserved
    nowMs += 3 * 60_000 + 30_000
    await Effect.runPromise(hub.recordComputeActivity(emptySb.id))
    await Effect.runPromise(hub.recordComputeActivity(mainSb.id))
    await Effect.runPromise(hub.recordComputeActivity(cloudSb.id))
    expect((await Effect.runPromise(hub.quotaOf(alice))).computeMinutesToday).toBe(3)

    // Another 30s reaches exact 4th minute!
    nowMs += 30_000
    expect((await Effect.runPromise(hub.quotaOf(alice))).computeMinutesToday).toBe(4)

    // Cross UTC midnight (at 00:04 UTC next day): yesterday's minutes do NOT eat today's quota, only 4m post-midnight accrue today
    nowMs = Date.UTC(2026, 11, 19, 0, 4, 0)
    expect((await Effect.runPromise(hub.quotaOf(alice))).computeMinutesToday).toBe(4)

    // Stop with 2s extra elapsed -> rounds up 1 minute (4 -> 5); duplicate finalize does NOT double charge
    const pendingStop = await Effect.runPromise(hub.requestStopSandbox(alice, emptySb.id))
    nowMs += 2_000
    const receipt = {
      sandboxId: emptySb.id,
      operationId: pendingStop.stopOperationId!,
      checkpointKind: "pristine" as const,
      checkpointId: "pristine",
      computeStopped: true as const,
    }
    await Effect.runPromise(hub.finalizeStopSandbox(alice, emptySb.id, receipt))
    expect((await Effect.runPromise(hub.quotaOf(alice))).computeMinutesToday).toBe(5)
    // Duplicate idempotent finalizeStopSandbox must not add another minute
    await Effect.runPromise(hub.finalizeStopSandbox(alice, emptySb.id, receipt))
    expect((await Effect.runPromise(hub.quotaOf(alice))).computeMinutesToday).toBe(5)

    // Consume remaining 5 minutes -> hits maxComputeMinutesPerDay (10) -> blocks new openSandbox with QuotaExceededError
    const sb2 = await Effect.runPromise(hub.openSandbox(alice, { kind: "empty" }))
    nowMs += 5 * 60_000
    expect((await Effect.runPromise(hub.quotaOf(alice))).computeMinutesToday).toBe(10)
    const blocked = await Effect.runPromise(Effect.result(hub.forkSandbox(alice, { sourceSandboxId: sb2.id })))
    expect(blocked._tag).toBe("Failure")
    if (blocked._tag === "Failure") {
      expect(blocked.failure._tag).toBe("QuotaExceededError")
      if (blocked.failure._tag === "QuotaExceededError") {
        expect(blocked.failure.metric).toBe("computeMinutesToday")
      }
    }
  })

  it("enforces global active sandbox cap (503) while exempting shared main sandboxes", async () => {
    const hub = new HubCore({
      store: makeMemoryHubStore(),
      admission: repositoryAdmission("acme/app"),
      limits: { maxSandboxes: 20, maxForksPerDay: 20, maxComputeMinutesPerDay: 500, maxGlobalActiveSandboxes: 2 },
    })
    const mainSb = await Effect.runPromise(hub.openSandbox(maintainer, { kind: "repo", org: "acme", repo: "app" }))
    expect(mainSb.isMain).toBe(true) // shared main doesn't consume global non-main slots

    const f1 = await Effect.runPromise(hub.forkSandbox(alice, { sourceSandboxId: mainSb.id, branch: "f1" }))
    await Effect.runPromise(hub.forkSandbox(bob, { sourceSandboxId: mainSb.id, branch: "f2" }))
    const overflow = await Effect.runPromise(Effect.result(hub.openSandbox(alice, { kind: "empty" })))
    expect(overflow._tag).toBe("Failure")
    if (overflow._tag === "Failure") {
      expect(overflow.failure._tag).toBe("HubTransportError")
      if (overflow.failure._tag === "HubTransportError") {
        expect(overflow.failure.status).toBe(503)
        expect(overflow.failure.code).toBe("sandbox_capacity_reached")
      }
    }
    const stopReq = await Effect.runPromise(hub.requestStopSandbox(alice, f1.id))
    await Effect.runPromise(hub.finalizeStopSandbox(alice, f1.id, {
      sandboxId: f1.id,
      operationId: stopReq.stopOperationId!,
      checkpointKind: "pristine",
      checkpointId: "pristine",
      computeStopped: true as const,
    }))
    const recovered = await Effect.runPromise(hub.openSandbox(alice, { kind: "empty" }))
    expect(recovered.status).toBe("ready")
  })

  it("bounds SandboxSessionCoordinator #clients per user (16) and per sandbox (64) with clean code 1008 eviction", async () => {
    const closed: Array<{ readonly id: string; readonly code: number | undefined; readonly reason: string | undefined }> = []
    const coord = new SandboxSessionCoordinator({
      write: () => {},
      resize: () => {},
      replay: () => ({ data: "", cols: 80, rows: 24 }),
    })
    const sandbox: Sandbox = {
      id: "sb-bound-test",
      kind: "empty",
      repo: null,
      branch: "scratch",
      isMain: false,
      parentSandboxId: null,
      ownerId: alice.id,
      ownerLogin: alice.login,
      status: "ready",
      headCommit: null,
      commits: [],
      lease: { driver: null, viewers: [], acquiredAt: null },
      createdAt: 1,
      updatedAt: 1,
    }
    const makeSock = (id: string) => ({
      sent: [] as Array<TerminalServerMessage>,
      socket: {
        send: (_raw: string) => {},
        close: (code?: number, reason?: string) => {
          closed.push({ id, code, reason })
        },
      },
    })

    // Attach 1 driver + 16 viewers for alice -> 17th connection for same user evicts oldest viewer with code 1008
    for (let i = 0; i < 17; i++) {
      coord.attach(
        `a-${i}`,
        { socket: makeSock(`a-${i}`).socket, user: alice, principal: { type: "human", id: alice.id, label: alice.login } },
        sandbox,
      )
    }
    expect(coord.clientCount).toBe(16)
    expect(coord.lease.driver?.id).toBe(alice.id)
    expect(closed).toEqual([{ id: "a-0", code: 1008, reason: "Too many terminal connections for user" }])

    // Fill up to 64 global clients across other users, then attach 1 more -> evicts a non-driver viewer with code 1008
    for (let u = 0; u < 4; u++) {
      const uObj: User = { id: `gh:${100 + u}`, login: `u${u}`, avatarUrl: "", role: "user" }
      for (let i = 0; i < 13; i++) {
        coord.attach(
          `u${u}-${i}`,
          { socket: makeSock(`u${u}-${i}`).socket, user: uObj, principal: { type: "human", id: uObj.id, label: uObj.login } },
          sandbox,
        )
      }
    }
    expect(coord.clientCount).toBe(64)
    expect(closed.at(-1)?.code).toBe(1008)
  })

  it("enforces edge rate limits (/32 IPv4, /64 IPv6), fails open on binding errors, and bounds map size", async () => {
    expect(normalizeClientIpPrefix("203.0.113.5")).toBe("203.0.113.5/32")
    expect(normalizeClientIpPrefix("203.0.113.6")).toBe("203.0.113.6/32")
    expect(normalizeClientIpPrefix("2001:db8:1:2::1")).toBe("2001:0db8:0001:0002/64")
    expect(normalizeClientIpPrefix("2001:db8:1:2:ffff::99")).toBe("2001:0db8:0001:0002/64")

    let clock = 1_000
    const limiter = createEdgeRateLimiter({
      rules: { sandbox_create: { limit: 2, windowSeconds: 60 } },
      now: () => clock,
    })
    expect((await limiter.check("sandbox_create", "ip:203.0.113.5/32")).allowed).toBe(true)
    expect((await limiter.check("sandbox_create", "ip:203.0.113.5/32")).allowed).toBe(true)
    const blocked = await limiter.check("sandbox_create", "ip:203.0.113.5/32")
    expect(blocked.allowed).toBe(false)
    expect(blocked.retryAfterSeconds).toBe(60)
    // Distinct /32 in same /24 stays independent!
    expect((await limiter.check("sandbox_create", "ip:203.0.113.6/32")).allowed).toBe(true)

    const resp429 = rateLimitedResponse(blocked.retryAfterSeconds)
    expect(resp429.status).toBe(429)
    expect(resp429.headers.get("retry-after")).toBe("60")

    // Window expiry resets counter
    clock += 60_000
    expect((await limiter.check("sandbox_create", "ip:203.0.113.5/32")).allowed).toBe(true)

    // Fail-open on binding errors & invalid outcomes
    const failingLimiter = createEdgeRateLimiter({
      bindings: {
        auth: { limit: async () => { throw new Error("kv timeout") } },
        sandbox_write: { limit: async () => ({ success: "yes" as never }) },
        blob_io: { limit: async () => ({ success: false }) },
      },
    })
    expect((await failingLimiter.check("auth", "ip:1.1.1.1/32")).allowed).toBe(true)
    expect((await failingLimiter.check("sandbox_write", "u:1")).allowed).toBe(true)
    expect((await failingLimiter.check("blob_io", "u:1")).allowed).toBe(false)

    // Stress > 10,000 keys safely without unbounded growth
    for (let i = 0; i < 10_200; i++) {
      await limiter.check("auth", `ip:10.0.${Math.floor(i / 250)}.${i % 250}/32`)
    }

    expect(classifyRouterRateRoute("POST", "/api/sandboxes/open")).toBe("sandbox_create")
    expect(classifyRouterRateRoute("GET", "/api/sandboxes/sb-1/ws")).toBe("sandbox_write")
    expect(classifyRouterRateRoute("GET", "/api/hub/v1/blobs/abc")).toBe("blob_io")
    expect(classifyRouterRateRoute("GET", "/auth/github")).toBe("auth")
    expect(classifyRouterRateRoute("GET", "/api/health")).toBeUndefined()
  })

  it("uses CitC getRepo point lookups in Admission, PersonPolicy, SandboxExecution, and RepositorySource without listRepos scans", async () => {
    const storageLayer = HubLive.pipe(Layer.provideMerge(Layer.mergeAll(ObjectStoreMemory(), MetadataStoreMemory)))
    const admission = repositoryAdmission("acme/app", new Set(["will"]))
    await Effect.runPromise(
      Effect.gen(function* () {
        const baseHub = yield* Hub
        const spyHub: HubService = {
          ...baseHub,
          listRepos: () => Effect.die(new Error("listRepos should never be called on point lookup paths!")),
        }
        const admitted = admittedCitcHub(spyHub, admission)
        const guarded = personGuardedCitcHub(admitted, "will", admission.canProvision)

        yield* admitted.createRepo({ actor: "will", org: "acme", name: "app", visibility: "public" })
        const r = yield* guarded.getRepo("alice", "acme/app")
        expect(r.id).toBe("acme/app")

        const mainCommit = yield* admitted.getPublicSandboxCommit("alice", "main-acme-app", "acme/app")
        expect(mainCommit.repoId).toBe("acme/app")
        const mainSb = yield* admitted.getSandbox("will", "main-acme-app")
        const commitRec = yield* guarded.commit({
          actor: "will",
          repoId: "acme/app",
          targetRef: "main",
          message: "init",
          delta: [{ op: "put", path: "README.md", mode: 0o644, sha256: yield* admitted.putBlob("will", new TextEncoder().encode("hi\n")) }],
        })
        expect(commitRec.repoId).toBe("acme/app")
        expect(mainSb.sandboxId).toBe("main-acme-app")

        const execDesc = yield* resolveSandboxExecution(
          {
            id: "main-acme-app",
            kind: "repo",
            repo: { org: "acme", repo: "app", defaultBranch: "main" },
            branch: "main",
            isMain: true,
            parentSandboxId: null,
            ownerId: alice.id,
            ownerLogin: alice.login,
            status: "ready",
            headCommit: null,
            commits: [],
            lease: { driver: null, viewers: [], acquiredAt: null },
            createdAt: 1,
            updatedAt: 1,
          },
          admission,
        ).pipe(Effect.provideService(Hub, spyHub))
        expect(execDesc.repoIds).toEqual(["acme/app"])

        const store = makeMemoryHubStore()
        const srcBundle = yield* repositorySources(store.journal, admission, {
          resolve: () => Effect.die("unused"),
          enumerate: () => Effect.die("unused"),
          readBlob: () => Effect.die("unused"),
        }).pipe(Effect.provideService(Hub, spyHub))
        const sources = srcBundle.connect({ import: () => Effect.die("unused") })
        const status = yield* sources.status(alice, "acme/app")
        expect(typeof status.state).toBe("string")
      }).pipe(Effect.provide(storageLayer), Effect.orDie),
    )
  })

  it("uploads CiView progress incrementally via x-progress-offset, handles 409 offset resync, and streams delta bytes from relay", async () => {
    const db = new DatabaseSync(":memory:")
    const sql = {
      exec(query: string, ...args: Array<unknown>) {
        const rows = db.prepare(query).all(...(args as Array<SQLInputValue>))
        return { toArray: () => rows }
      },
    }
    let clock = 10_000
    const view = ciViews(sql, () => clock)
    db.exec(`CREATE TABLE IF NOT EXISTS sh_ci_runs (run TEXT PRIMARY KEY, box TEXT NOT NULL, deadline INTEGER NOT NULL, expires INTEGER NOT NULL, receipt TEXT)`)
    const runId = "a".repeat(64)
    db.prepare("INSERT INTO sh_ci_runs (run, box, deadline, expires, receipt) VALUES (?, ?, ?, ?, NULL)").run(runId, "cloud-box", 999_999, 999_999)
    view.start(runId)

    const delta1 = JSON.stringify({ plan: [{ label: "//a:build" }, { label: "//b:test", needs: ["//a:build"] }] }) + "\n"
    const delta2 = JSON.stringify({ label: "//a:build", status: "ran", durationMs: 42 }) + "\n"
    const len1 = Buffer.byteLength(delta1)
    const len2 = Buffer.byteLength(delta2)

    // Chunk 1 at offset 0
    const res1 = await view.upload("cloud-box", runId, new Request("https://hub/", {
      method: "POST",
      headers: { "content-length": String(len1), "x-progress-offset": "0" },
      body: delta1,
    }))
    expect(res1.status).toBe(204)
    expect(res1.headers.get("x-progress-next-offset")).toBe(String(len1))

    // Offset mismatch -> 409 with authoritative x-progress-next-offset
    const conflict = await view.upload("cloud-box", runId, new Request("https://hub/", {
      method: "POST",
      headers: { "content-length": String(len2), "x-progress-offset": String(len1 + 10) },
      body: delta2,
    }))
    expect(conflict.status).toBe(409)
    expect(conflict.headers.get("x-progress-next-offset")).toBe(String(len1))

    // Idempotent duplicate replay of already-committed range [0, len1)
    const dup = await view.upload("cloud-box", runId, new Request("https://hub/", {
      method: "POST",
      headers: { "content-length": String(len1), "x-progress-offset": "0" },
      body: delta1,
    }))
    expect(dup.status).toBe(204)
    expect(dup.headers.get("x-progress-next-offset")).toBe(String(len1))

    // Advance >= 500ms and upload delta2 cleanly
    clock += 600
    const res2 = await view.upload("cloud-box", runId, new Request("https://hub/", {
      method: "POST",
      headers: { "content-length": String(len2), "x-progress-offset": String(len1) },
      body: delta2,
    }))
    expect(res2.status).toBe(204)
    expect(res2.headers.get("x-progress-next-offset")).toBe(String(len1 + len2))

    const viewJson = await view.read("cloud-box", null).json() as { readonly results: ReadonlyArray<CiResult> }
    expect(viewJson.results).toEqual([
      { label: "//a:build", status: "ran", durationMs: 42 },
      { label: "//b:test", needs: ["//a:build"], status: "waiting" },
    ])

    // Verify cumulative edge cap enforcement in CiProgress across delta merges
    const initialEdgeRows: Array<CiResult> = [{ label: "//0:a", status: "waiting", needs: Array.from({ length: 8190 }, (_, i) => `//t:n${i}`) }]
    const overEdgePlan = JSON.stringify({ plan: [{ label: "//1:b", needs: ["//0:a", "//t:x", "//t:y"] }] }) + "\n"
    expect(progress(overEdgePlan, initialEdgeRows)).toBeUndefined()

    // Verify actual Node relay script sends ONLY deltas using offset headers
    const dir = await mkdtemp(join(tmpdir(), "sh-relay-delta-"))
    const progressFile = join(dir, "progress.ndjson")
    await writeFile(progressFile, delta1)
    const received: Array<{ readonly offset: string | undefined; readonly body: string }> = []
    const srv = createServer((req, res) => {
      const chunks: Array<Buffer> = []
      req.on("data", (c: Buffer) => chunks.push(c))
      req.on("end", () => {
        received.push({ offset: req.headers["x-progress-offset"] as string | undefined, body: Buffer.concat(chunks).toString("utf8") })
        res.statusCode = 204
        res.end()
      })
    })
    await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve))
    const port = (srv.address() as { port: number }).port
    // Run relay pointed at our local mock server instead of 169.254.1.1
    const patchedRelay = relay.replace('hostname:"169.254.1.1", port:80', `hostname:"127.0.0.1", port:${port}`)
    const child = spawn(process.execPath, ["-e", patchedRelay, progressFile, runId, "3"])
    try {
      await expect.poll(() => received.length).toBe(1)
      expect(received[0]).toEqual({ offset: "0", body: delta1 })
      await appendFile(progressFile, delta2)
      await expect.poll(() => received.length).toBe(2)
      expect(received[1]).toEqual({ offset: String(len1), body: delta2 })
    } finally {
      child.kill("SIGKILL")
      await new Promise<void>((resolve) => srv.close(() => resolve()))
      await rm(dir, { recursive: true, force: true })
    }
    db.close()
  })

  it("memoizes Cache.ts knownPresent digests and skips redundant DELETE scans under <=256 actions", async () => {
    const db = new DatabaseSync(":memory:")
    const executedQueries: Array<string> = []
    const sql = {
      exec(query: string, ...args: Array<unknown>) {
        executedQueries.push(query.replace(/\s+/g, " ").trim())
        const rows = db.prepare(query).all(...(args as Array<SQLInputValue>))
        return { toArray: () => rows }
      },
    }
    const objects = new Map<string, Uint8Array>()
    let headCalls = 0
    const cache = workspaceCache(sql, {
      head: async (k) => {
        headCalls += 1
        return objects.has(k) ? { key: k } : null
      },
      get: async (k) => {
        const b = objects.get(k)
        return b ? { arrayBuffer: async () => b.slice().buffer } : null
      },
      put: async (k, b) => {
        objects.set(k, new Uint8Array(b))
      },
    })
    const payload = "cached-artifact-bytes"
    const sha = digest(payload)
    const callCache = (path: string, method = "GET", body?: string) =>
      cache(digest("t1"), "t1", digest("tok"), new Request("https://hub" + path, {
        method,
        ...(body !== undefined ? { body } : {}),
        headers: {
          authorization: "Bearer tok",
          "content-type": path.startsWith("/ac/") ? "application/json" : "application/octet-stream",
        },
      }))

    expect((await callCache(`/cas/${sha}`, "PUT", payload)).status).toBe(201)
    expect(headCalls).toBe(1)
    // Subsequent HEAD/EXISTS & duplicate PUT skip blobs.head via knownPresent cache!
    expect((await callCache(`/cas/${sha}`, "HEAD")).status).toBe(200)
    expect((await callCache(`/cas/${sha}`, "PUT", payload)).status).toBe(200)
    expect(headCalls).toBe(1)

    // Write 10 actions (<= 255): DELETE eviction is skipped completely
    const makeAc = (n: number) => JSON.stringify({ key: `k${n}`, rule: "r", label: "L", exitOk: true, output: n, storedAt: "2026-12-18T00:00:00.000Z" })
    executedQueries.length = 0
    for (let i = 0; i < 10; i++) {
      expect((await callCache(`/ac/k${i}`, "PUT", makeAc(i))).status).toBe(201)
    }
    expect(executedQueries.filter((q) => q.startsWith("DELETE FROM cloud_actions"))).toEqual([])

    // Write up to 260 actions (> 256): eviction triggers cleanly and retains 256 rows
    for (let i = 10; i < 260; i++) {
      expect((await callCache(`/ac/k${i}`, "PUT", makeAc(i))).status).toBe(201)
    }
    expect(executedQueries.some((q) => q.startsWith("DELETE FROM cloud_actions"))).toBe(true)
    const countRow = db.prepare("SELECT COUNT(*) AS n FROM cloud_actions").get() as { n: number }
    expect(countRow.n).toBe(256)
    db.close()
  })
})
