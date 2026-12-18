/** Differential verification of build/infra CAS, D1 cobuild leases, fenced action cache, and retention against Lean 4 golden vectors. */
import type { D1Database } from "@cloudflare/workers-types"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { makeActionCache } from "../D1ActionCache.ts"
import { makeCobuildStore } from "../D1CobuildStore.ts"
import {
  type CobuildOperation,
  type CobuildOutcome,
  createHandler,
  maxArtifactBodyBytes
} from "../protocol.ts"
import { makeContentStore } from "../R2ContentStore.ts"
import { pruneExpiredCobuildLeases } from "../RetentionSweep.ts"
import { makeTestDatabase, type TestDatabase } from "./d1.ts"
import fixture from "./fixtures/cas-cobuild.ts"
import { MemoryActionCache, MemoryCobuildStore, MemoryContentStore } from "./MemoryStores.ts"

const readCredential = "lean-diff-read-credential-with-sufficient-entropy"
const writeCredential = "lean-diff-write-credential-with-sufficient-entropy"
const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex")
const sha256Buffer = (bytes: Uint8Array): ArrayBuffer =>
  Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer
const readTokenHash = sha256Hex(readCredential)
const writeTokenHash = sha256Hex(writeCredential)

const serverNowExpr = "CAST(round(unixepoch('now', 'subsec') * 1000) AS INTEGER)"

/**
 * Wraps the real `node:sqlite` D1 shim with a deterministic virtual server clock
 * so production SQL statements (`D1CobuildStore`, `D1ActionCache`, `RetentionSweep`)
 * run verbatim against real SQLite with exact millisecond control.
 */
const makeClockedD1 = async (initialNowMs: number): Promise<{
  readonly d1: TestDatabase
  readonly database: D1Database
  readonly now: () => number
  readonly advance: (dt: number) => void
}> => {
  const d1 = await makeTestDatabase()
  let currentMs = initialNowMs
  d1.sqlite.function("virtual_now_ms", () => currentMs)
  const database = {
    prepare: (query: string) => d1.database.prepare(query.replaceAll(serverNowExpr, "virtual_now_ms()")),
    batch: d1.database.batch,
    exec: d1.database.exec,
    dump: d1.database.dump,
    withSession: d1.database.withSession
  } as unknown as D1Database
  return {
    d1,
    database,
    now: () => currentMs,
    advance: (dt: number) => {
      currentMs += dt
    }
  }
}

// ============================================================================
// CasStore Differential Helpers (exact mirror of spec/lean/cas_cobuild/CasStore.lean)
// ============================================================================

type LeanCasAction =
  | {
    readonly kind: "put"
    readonly digestId: number
    readonly payloadId: number
    readonly payloadDigestId: number
    readonly size: number
    readonly hasContentRange: boolean
    readonly isOctetStream: boolean
  }
  | { readonly kind: "get"; readonly digestId: number }
  | { readonly kind: "has"; readonly digestId: number }
  | { readonly kind: "findMissing"; readonly digestIds: ReadonlyArray<number> }
  | { readonly kind: "seedUnverified"; readonly digestId: number; readonly payloadId: number; readonly size: number }
  | { readonly kind: "seedCorruptShape"; readonly digestId: number }

const payloadFor = (payloadId: number, size: number): Uint8Array<ArrayBuffer> => {
  const length = Math.min(size, 64)
  const bytes = new Uint8Array(new ArrayBuffer(length))
  bytes[0] = payloadId & 0xff
  bytes[1] = (payloadId >> 8) & 0xff
  for (let i = 2; i < length; i += 1) bytes[i] = (payloadId * 31 + i) & 0xff
  return bytes
}

interface StoredR2Entry {
  readonly key: string
  readonly bytes: Uint8Array
  readonly size: number
  readonly checksum: ArrayBuffer | undefined
}

const makeSimulatedBucket = () => {
  const stored = new Map<string, StoredR2Entry>()
  const objectFor = (lookupKey: string): R2ObjectBody | null => {
    const entry = stored.get(lookupKey)
    if (entry === undefined) return null
    return {
      body: new Response(Uint8Array.from(entry.bytes)).body!,
      checksums: entry.checksum === undefined ? {} : { sha256: entry.checksum },
      key: entry.key,
      size: entry.size
    } as unknown as R2ObjectBody
  }
  const bucket = {
    get: async (key: string) => objectFor(key),
    head: async (key: string) => objectFor(key),
    put: async (key: string, body: Uint8Array, options?: R2PutOptions) => {
      if (options?.onlyIf !== undefined && stored.has(key)) return null
      const bytes = Uint8Array.from(body)
      stored.set(key, { key, bytes, size: bytes.byteLength, checksum: sha256Buffer(bytes) })
      return objectFor(key)
    }
  } as unknown as R2Bucket
  return { bucket, stored }
}

// ============================================================================
// CobuildLease Differential Helpers (exact mirror of spec/lean/cas_cobuild/CobuildLease.lean)
// ============================================================================

type LeanCobuildAction =
  | { readonly kind: "advance"; readonly dt: number }
  | { readonly kind: "cobuild"; readonly cid: number; readonly op: CobuildOperation; readonly owner: number }
  | { readonly kind: "acPutUnfenced"; readonly key: number; readonly body: number; readonly result: number }
  | {
    readonly kind: "acPutFenced"
    readonly key: number
    readonly body: number
    readonly result: number
    readonly cid: number
    readonly owner: number
  }
  | { readonly kind: "acDelete"; readonly key: number }
  | { readonly kind: "pruneInline"; readonly excludeCid: number }
  | { readonly kind: "pruneRetention"; readonly cutoffMs: number }

const cidHex = (cid: number): string => cid.toString(16).padStart(64, "0")
const ownerHex = (owner: number): string => owner.toString(16).padStart(32, "0")
const ownerIdFromHex = (hex: string): number => Number.parseInt(hex, 16)
const acKey = (key: number): string => `lean-ac-key-${key}`

const encodeOutcomeState = (state: CobuildOutcome["state"]): number => {
  switch (state) {
    case "owned":
      return 1
    case "busy":
      return 2
    case "finished":
      return 3
    case "failed":
      return 4
    case "lost":
      return 5
  }
}

const encodePutOutcome = (outcome: "inserted" | "identical" | "conflict" | "fenced"): number => {
  switch (outcome) {
    case "inserted":
      return 1
    case "identical":
      return 2
    case "conflict":
      return 3
    case "fenced":
      return 4
  }
}

const encodeStatus = (status: string | undefined): number => {
  if (status === "leased") return 1
  if (status === "finished") return 2
  if (status === "failed") return 3
  return 0
}

const runCobuildTraceOnD1 = async (
  initialNow: number,
  actions: ReadonlyArray<LeanCobuildAction>,
  alsoCheckMemory: boolean
): Promise<ReadonlyArray<number>> => {
  const { d1, database, now, advance } = await makeClockedD1(initialNow)
  const cobuildStore = makeCobuildStore(database)
  const actionCache = makeActionCache(database)
  const handler = createHandler({
    actionCache,
    contentStore: new MemoryContentStore(),
    cobuildStore,
    readTokenHash,
    writeTokenHash
  })

  const memCobuild = new MemoryCobuildStore(now)
  const memAc = new MemoryActionCache(memCobuild)

  const readLeaseRow = (cid: number): { readonly status: string; readonly owner: string } | undefined =>
    d1.sqlite
      .prepare("SELECT status, owner FROM smithers_build_cobuild_lease WHERE cobuild_id = ?")
      .all(cidHex(cid))[0] as { readonly status: string; readonly owner: string } | undefined

  const readAcResult = (key: number): number => {
    const row = d1.sqlite
      .prepare("SELECT result_json FROM smithers_build_cache_entry WHERE key_digest = ?")
      .all(acKey(key))[0] as { readonly result_json: string } | undefined
    if (row === undefined) return 0
    return (JSON.parse(row.result_json) as { readonly r: number }).r
  }

  const observed: Array<number> = []
  try {
    for (const action of actions) {
      let tag = 0
      let v1 = 0
      let v2 = 0

      switch (action.kind) {
        case "advance": {
          advance(action.dt)
          tag = 1
          v1 = action.dt
          v2 = 0
          break
        }
        case "cobuild": {
          const response = await handler(new Request(`https://cache.test/cobuild/${cidHex(action.cid)}`, {
            method: "POST",
            headers: {
              authorization: `Bearer ${writeCredential}`,
              "content-type": "application/json"
            },
            body: JSON.stringify({ op: action.op, owner: ownerHex(action.owner) })
          }))
          expect(response.status).toBe(200)
          const out = await response.json() as CobuildOutcome
          if (alsoCheckMemory) {
            const memOut = await memCobuild.transition(cidHex(action.cid), action.op, ownerHex(action.owner))
            expect(memOut).toEqual(out)
          }
          tag = 2
          v1 = encodeOutcomeState(out.state)
          v2 = out.retryAfterMs
          break
        }
        case "acPutUnfenced": {
          const key = acKey(action.key)
          const response = await handler(new Request(`https://cache.test/ac/${key}`, {
            method: "PUT",
            headers: {
              authorization: `Bearer ${writeCredential}`,
              "content-type": "application/json"
            },
            body: JSON.stringify({ keyDigest: key, bodyId: action.body, result: { r: action.result } })
          }))
          const outcome = response.status === 201
            ? "inserted"
            : response.status === 200
            ? "identical"
            : "conflict"
          expect([200, 201, 409]).toContain(response.status)
          if (alsoCheckMemory) {
            const memOut = await memAc.put(key, {
              body: JSON.stringify({ keyDigest: key, bodyId: action.body, result: { r: action.result } }),
              resultJson: JSON.stringify({ r: action.result }),
              createdAtMs: null,
              recordedRunId: null,
              recordedEventSeq: null
            })
            expect(memOut).toBe(outcome)
          }
          tag = 3
          v1 = encodePutOutcome(outcome)
          v2 = 0
          break
        }
        case "acPutFenced": {
          const key = acKey(action.key)
          const response = await handler(new Request(`https://cache.test/ac/${key}`, {
            method: "PUT",
            headers: {
              authorization: `Bearer ${writeCredential}`,
              "content-type": "application/json",
              "smithers-cobuild-id": cidHex(action.cid),
              "smithers-cobuild-owner": ownerHex(action.owner)
            },
            body: JSON.stringify({ keyDigest: key, bodyId: action.body, result: { r: action.result } })
          }))
          const outcome = response.status === 201
            ? "inserted"
            : response.status === 200
            ? "identical"
            : response.status === 409
            ? "conflict"
            : "fenced"
          expect([200, 201, 409, 412]).toContain(response.status)
          if (alsoCheckMemory) {
            const memOut = await memAc.put(key, {
              body: JSON.stringify({ keyDigest: key, bodyId: action.body, result: { r: action.result } }),
              resultJson: JSON.stringify({ r: action.result }),
              createdAtMs: null,
              recordedRunId: null,
              recordedEventSeq: null,
              cobuildFence: { cobuildId: cidHex(action.cid), owner: ownerHex(action.owner) }
            })
            expect(memOut).toBe(outcome)
          }
          tag = 4
          v1 = encodePutOutcome(outcome)
          v2 = 0
          break
        }
        case "acDelete": {
          const key = acKey(action.key)
          const response = await handler(new Request(`https://cache.test/ac/${key}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${writeCredential}` }
          }))
          expect([200, 404]).toContain(response.status)
          const deleted = response.status === 200
          if (alsoCheckMemory) {
            expect(await memAc.delete(key, null)).toBe(deleted)
          }
          tag = 5
          v1 = deleted ? 1 : 0
          v2 = 0
          break
        }
        case "pruneInline": {
          // Trigger D1CobuildStore's real inline `pruneExpiredBatch` via a fresh acquire on `excludeCid`.
          const out = await cobuildStore.transition(cidHex(action.excludeCid), "acquire", ownerHex(99))
          expect(out.state).toBe("owned")
          tag = 6
          v1 = 0
          v2 = 0
          break
        }
        case "pruneRetention": {
          await pruneExpiredCobuildLeases(database, action.cutoffMs, { now })
          tag = 7
          v1 = 0
          v2 = 0
          break
        }
      }

      const l1 = readLeaseRow(1)
      const l2 = readLeaseRow(2)
      observed.push(
        tag,
        v1,
        v2,
        encodeStatus(l1?.status),
        l1 === undefined ? 0 : ownerIdFromHex(l1.owner),
        encodeStatus(l2?.status),
        l2 === undefined ? 0 : ownerIdFromHex(l2.owner),
        readAcResult(1),
        readAcResult(2)
      )
    }
  } finally {
    d1.close()
  }
  return observed
}

describe("build/infra CAS & cobuild Lean 4 differential oracle", () => {
  let errors: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
  })

  afterEach(() => {
    errors.mockRestore()
  })

  it("verifies Lean 4 spec integrity, axioms, and fixture digest", () => {
    const checkScript = join(import.meta.dirname, "../../spec/lean/cas_cobuild/check.mjs")
    const out = execFileSync(process.execPath, [checkScript, "--test"], { encoding: "utf8" })
    expect(out).toMatch(/Verified \d+ proofs and 2 reference tables|Verified cas-cobuild fixture integrity only/)
  }, 120_000)

  it("matches Lean 4 CasStore.vectors step-for-step against real R2ContentStore and HTTP protocol", async () => {
    const { bucket, stored } = makeSimulatedBucket()
    const contentStore = makeContentStore(bucket)
    const handler = createHandler({
      actionCache: new MemoryActionCache(),
      contentStore,
      readTokenHash,
      writeTokenHash
    })

    // Deterministic payloads & digests matching CasStore.casTrace
    const payloadById: Readonly<Record<number, Uint8Array<ArrayBuffer>>> = {
      1: payloadFor(1, 16),
      2: payloadFor(2, 20),
      3: payloadFor(3, 12),
      4: payloadFor(4, 16)
    }
    const digestById: Readonly<Record<number, string>> = {
      1: sha256Hex(payloadById[1]!),
      2: sha256Hex(payloadById[2]!),
      3: sha256Hex(payloadById[3]!),
      4: sha256Hex(payloadById[4]!)
    }

    const actions: ReadonlyArray<LeanCasAction> = [
      { kind: "get", digestId: 1 },
      { kind: "has", digestId: 1 },
      { kind: "findMissing", digestIds: [1, 2, 3] },
      { kind: "put", digestId: 1, payloadId: 1, payloadDigestId: 1, size: 16, hasContentRange: true, isOctetStream: true },
      { kind: "has", digestId: 1 },
      { kind: "get", digestId: 1 },
      { kind: "put", digestId: 1, payloadId: 1, payloadDigestId: 1, size: 16, hasContentRange: false, isOctetStream: false },
      { kind: "has", digestId: 1 },
      {
        kind: "put",
        digestId: 1,
        payloadId: 1,
        payloadDigestId: 1,
        size: maxArtifactBodyBytes + 1,
        hasContentRange: false,
        isOctetStream: true
      },
      { kind: "has", digestId: 1 },
      { kind: "put", digestId: 1, payloadId: 2, payloadDigestId: 2, size: 16, hasContentRange: false, isOctetStream: true },
      { kind: "has", digestId: 1 },
      { kind: "put", digestId: 1, payloadId: 1, payloadDigestId: 1, size: 16, hasContentRange: false, isOctetStream: true },
      { kind: "has", digestId: 1 },
      { kind: "get", digestId: 1 },
      { kind: "findMissing", digestIds: [1, 2, 3] },
      { kind: "put", digestId: 1, payloadId: 1, payloadDigestId: 1, size: 16, hasContentRange: false, isOctetStream: true },
      { kind: "get", digestId: 1 },
      { kind: "seedUnverified", digestId: 2, payloadId: 99, size: 8 },
      { kind: "has", digestId: 2 },
      { kind: "get", digestId: 2 },
      { kind: "findMissing", digestIds: [1, 2, 3] },
      { kind: "put", digestId: 2, payloadId: 2, payloadDigestId: 2, size: 20, hasContentRange: false, isOctetStream: true },
      { kind: "has", digestId: 2 },
      { kind: "get", digestId: 2 },
      { kind: "findMissing", digestIds: [1, 2, 3] },
      { kind: "seedCorruptShape", digestId: 3 },
      { kind: "has", digestId: 3 },
      { kind: "get", digestId: 3 },
      { kind: "findMissing", digestIds: [1, 3] },
      { kind: "put", digestId: 3, payloadId: 3, payloadDigestId: 3, size: 12, hasContentRange: false, isOctetStream: true },
      { kind: "has", digestId: 3 },
      { kind: "get", digestId: 1 },
      { kind: "get", digestId: 2 },
      { kind: "findMissing", digestIds: [1, 2, 4] }
    ]

    const observed: Array<number> = []
    for (const action of actions) {
      switch (action.kind) {
        case "put": {
          const digest = digestById[action.digestId]!
          const headers = new Headers({
            authorization: `Bearer ${writeCredential}`,
            "content-type": action.isOctetStream ? "application/octet-stream" : "text/plain"
          })
          if (action.hasContentRange) headers.set("content-range", "bytes 0-15/32")
          let body: Uint8Array<ArrayBuffer> = payloadById[action.payloadId]!
          if (action.size > maxArtifactBodyBytes) {
            headers.set("content-length", String(action.size))
            body = new Uint8Array(new ArrayBuffer(0))
          }
          const response = await handler(new Request(`https://cache.test/cas/${digest}`, {
            method: "PUT",
            headers,
            body
          }))
          observed.push(1, response.status, 0)
          break
        }
        case "get": {
          const digest = digestById[action.digestId]!
          const response = await handler(new Request(`https://cache.test/cas/${digest}`, {
            method: "GET",
            headers: { authorization: `Bearer ${readCredential}` }
          }))
          let payloadId = 0
          if (response.status === 200) {
            const bytes = new Uint8Array(await response.arrayBuffer())
            payloadId = bytes[0] ?? 0
          }
          observed.push(2, response.status, payloadId)
          break
        }
        case "has": {
          const digest = digestById[action.digestId]!
          const response = await handler(new Request(`https://cache.test/cas/${digest}`, {
            method: "HEAD",
            headers: { authorization: `Bearer ${readCredential}` }
          }))
          observed.push(3, response.status, 0)
          break
        }
        case "findMissing": {
          const digests = action.digestIds.map((id) => digestById[id]!)
          const response = await handler(new Request("https://cache.test/cas/findMissing", {
            method: "POST",
            headers: {
              authorization: `Bearer ${readCredential}`,
              "content-type": "application/json"
            },
            body: JSON.stringify({ digests })
          }))
          let mask = 0
          if (response.status === 200) {
            const parsed = await response.json() as { readonly missing: ReadonlyArray<string> }
            for (const m of parsed.missing) {
              const id = action.digestIds.find((candidate) => digestById[candidate] === m)
              if (id !== undefined) mask |= 1 << (id - 1)
            }
          }
          observed.push(4, response.status, mask)
          break
        }
        case "seedUnverified": {
          const digest = digestById[action.digestId]!
          const bytes = payloadFor(action.payloadId, action.size)
          stored.set(digest, { key: digest, bytes, size: action.size, checksum: undefined })
          observed.push(5, 0, 0)
          break
        }
        case "seedCorruptShape": {
          const digest = digestById[action.digestId]!
          stored.set(digest, {
            key: "0".repeat(64),
            bytes: new Uint8Array([1, 2, 3]),
            size: 3,
            checksum: sha256Buffer(new Uint8Array([1, 2, 3]))
          })
          observed.push(6, 0, 0)
          break
        }
      }
    }

    expect(observed).toEqual(fixture.casstore)
  })

  it("matches Lean 4 CobuildLease.vectors step-for-step against real D1 SQLite, RetentionSweep, and MemoryStores", async () => {
    const trace1: ReadonlyArray<LeanCobuildAction> = [
      { kind: "cobuild", cid: 1, op: "acquire", owner: 1 },
      { kind: "cobuild", cid: 1, op: "acquire", owner: 2 },
      { kind: "advance", dt: 28_500 },
      { kind: "cobuild", cid: 1, op: "acquire", owner: 2 },
      { kind: "advance", dt: 1_499 },
      { kind: "cobuild", cid: 1, op: "acquire", owner: 2 },
      { kind: "cobuild", cid: 1, op: "acquire", owner: 1 },
      { kind: "cobuild", cid: 1, op: "renew", owner: 2 },
      { kind: "cobuild", cid: 1, op: "finish", owner: 2 },
      { kind: "cobuild", cid: 1, op: "fail", owner: 2 },
      { kind: "advance", dt: 5_000 },
      { kind: "cobuild", cid: 1, op: "renew", owner: 1 },
      { kind: "cobuild", cid: 2, op: "acquire", owner: 2 },
      { kind: "cobuild", cid: 1, op: "finish", owner: 1 },
      { kind: "cobuild", cid: 1, op: "finish", owner: 1 },
      { kind: "cobuild", cid: 1, op: "acquire", owner: 2 },
      { kind: "cobuild", cid: 1, op: "renew", owner: 1 },
      { kind: "cobuild", cid: 1, op: "fail", owner: 1 },
      { kind: "cobuild", cid: 1, op: "finish", owner: 2 },
      { kind: "cobuild", cid: 2, op: "renew", owner: 2 }
    ]

    const trace2: ReadonlyArray<LeanCobuildAction> = [
      { kind: "cobuild", cid: 1, op: "acquire", owner: 1 },
      { kind: "acPutFenced", key: 1, body: 10, result: 100, cid: 1, owner: 2 },
      { kind: "advance", dt: 29_999 },
      { kind: "cobuild", cid: 1, op: "acquire", owner: 2 },
      { kind: "advance", dt: 1 },
      { kind: "cobuild", cid: 1, op: "acquire", owner: 1 },
      { kind: "cobuild", cid: 1, op: "renew", owner: 1 },
      { kind: "cobuild", cid: 1, op: "finish", owner: 1 },
      { kind: "cobuild", cid: 1, op: "fail", owner: 1 },
      { kind: "acPutFenced", key: 1, body: 10, result: 100, cid: 1, owner: 1 },
      { kind: "cobuild", cid: 1, op: "acquire", owner: 2 },
      { kind: "acPutFenced", key: 1, body: 10, result: 100, cid: 1, owner: 1 },
      { kind: "acPutFenced", key: 1, body: 20, result: 200, cid: 1, owner: 2 },
      { kind: "acPutFenced", key: 1, body: 21, result: 200, cid: 1, owner: 2 },
      { kind: "acPutFenced", key: 1, body: 22, result: 201, cid: 1, owner: 2 },
      { kind: "acPutFenced", key: 1, body: 10, result: 100, cid: 1, owner: 1 },
      { kind: "cobuild", cid: 1, op: "finish", owner: 2 },
      { kind: "acPutFenced", key: 2, body: 30, result: 300, cid: 1, owner: 2 },
      { kind: "acPutUnfenced", key: 2, body: 30, result: 300 },
      { kind: "acPutUnfenced", key: 2, body: 31, result: 301 },
      { kind: "acDelete", key: 2 },
      { kind: "acPutUnfenced", key: 2, body: 31, result: 301 }
    ]

    const trace3: ReadonlyArray<LeanCobuildAction> = [
      { kind: "cobuild", cid: 1, op: "acquire", owner: 1 },
      { kind: "cobuild", cid: 1, op: "fail", owner: 1 },
      { kind: "cobuild", cid: 1, op: "fail", owner: 1 },
      { kind: "cobuild", cid: 1, op: "finish", owner: 1 },
      { kind: "cobuild", cid: 1, op: "acquire", owner: 2 },
      { kind: "cobuild", cid: 2, op: "acquire", owner: 2 },
      { kind: "advance", dt: 30_000 },
      { kind: "pruneRetention", cutoffMs: 999_999_999 },
      { kind: "cobuild", cid: 2, op: "acquire", owner: 3 },
      { kind: "advance", dt: 30_000 },
      { kind: "advance", dt: 59_999 },
      { kind: "pruneInline", excludeCid: 3 },
      { kind: "advance", dt: 1 },
      { kind: "pruneInline", excludeCid: 4 },
      { kind: "advance", dt: 3_480_000 },
      { kind: "cobuild", cid: 1, op: "acquire", owner: 1 },
      { kind: "cobuild", cid: 1, op: "acquire", owner: 3 }
    ]

    const observed = [
      ...(await runCobuildTraceOnD1(1_000_000, trace1, true)),
      ...(await runCobuildTraceOnD1(2_000_000, trace2, true)),
      ...(await runCobuildTraceOnD1(3_000_000, trace3, false))
    ]

    expect(observed).toEqual(fixture.cobuildlease)
  })
})
