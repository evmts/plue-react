/** Heavy stateful differential and concurrency fuzzer for build/infra CAS, cobuild leases, fenced action cache, and retention. */
import type { D1Database } from "@cloudflare/workers-types"
import { Fuzz } from "@smthrs/fuzz"
import { Arbitrary, Effect, Schema } from "effect"
import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { makeActionCache } from "../D1ActionCache.ts"
import { makeCobuildStore } from "../D1CobuildStore.ts"
import {
  cobuildBusyRetryMaxMilliseconds,
  cobuildCleanupGraceMilliseconds,
  cobuildLeaseMilliseconds,
  type CobuildOperation,
  type CobuildOutcome,
  cobuildRenewIntervalMilliseconds,
  cobuildTerminalTtlMilliseconds,
  createHandler,
  makeAdmissionState,
  maxArtifactBodyBytes
} from "../protocol.ts"
import { makeContentStore } from "../R2ContentStore.ts"
import { pruneExpiredCobuildLeases } from "../RetentionSweep.ts"
import { makeTestDatabase, type TestDatabase } from "./d1.ts"
import { MemoryActionCache, MemoryContentStore } from "./MemoryStores.ts"

const DEFAULT_SEED = Number(process.env.EFFECT_FUZZ_SEED ?? "20261218")
const COBUILD_TRACES = Number(process.env.EFFECT_FUZZ_COBUILD_EXECUTIONS ?? "2000")
const CAS_TRACES = Number(process.env.EFFECT_FUZZ_CAS_EXECUTIONS ?? "1000")
const COBUILD_RACES = Number(process.env.EFFECT_FUZZ_COBUILD_RACES ?? "500")
const CAS_RACES = Number(process.env.EFFECT_FUZZ_CAS_RACES ?? "500")

const intBetween = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))

const readCredential = "fuzz-read-credential-with-sufficient-entropy"
const writeCredential = "fuzz-write-credential-with-sufficient-entropy"
const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex")
const sha256Buffer = (bytes: Uint8Array): ArrayBuffer =>
  Uint8Array.from(createHash("sha256").update(bytes).digest()).buffer
const readTokenHash = sha256Hex(readCredential)
const writeTokenHash = sha256Hex(writeCredential)
const serverNowExpr = "CAST(round(unixepoch('now', 'subsec') * 1000) AS INTEGER)"

const cidHex = (cid: number): string => cid.toString(16).padStart(64, "0")
const ownerHex = (owner: number): string => owner.toString(16).padStart(32, "0")
const acKeyName = (key: number): string => `fuzz-ac-key-${key}`

const makeClockedD1 = async (
  initialNowMs: number,
  beforeQuery?: (query: string) => Promise<void> | void
): Promise<{
  readonly d1: TestDatabase
  readonly database: D1Database
  readonly now: () => number
  readonly advance: (dt: number) => void
}> => {
  const d1 = await makeTestDatabase(beforeQuery === undefined ? {} : { beforeQuery })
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
// Pure Reference Model for Cobuild Leases + Fenced Action Cache + Retention
// (exact mirror of spec/lean/cas_cobuild/CobuildLease.lean + D1 inline cleanup)
// ============================================================================

interface ModelLease {
  readonly status: "leased" | "finished" | "failed"
  readonly owner: number
  readonly gen: number
  readonly expiresAt: number
  readonly updatedAt: number
}

interface ModelAcEntry {
  readonly body: string
  readonly result: number
  readonly runId: string | null
  readonly eventSeq: number | null
}

interface CobuildModel {
  now: number
  readonly leases: Map<number, ModelLease>
  readonly maxGen: Map<number, number>
  readonly ac: Map<number, ModelAcEntry>
}

const makeCobuildModel = (initialNow: number): CobuildModel => ({
  now: initialNow,
  leases: new Map(),
  maxGen: new Map(),
  ac: new Map()
})

const modelHolds = (m: CobuildModel, cid: number, owner: number): boolean => {
  const row = m.leases.get(cid)
  return row !== undefined && row.status === "leased" && row.owner === owner && row.expiresAt > m.now
}

const modelPruneInline = (m: CobuildModel, excludeCid: number): void => {
  for (const [k, row] of m.leases) {
    if (k !== excludeCid && row.expiresAt <= m.now - cobuildCleanupGraceMilliseconds) {
      m.leases.delete(k)
    }
  }
}

const modelCobuild = (m: CobuildModel, cid: number, op: CobuildOperation, owner: number): CobuildOutcome => {
  const cur = m.leases.get(cid)
  if (op === "acquire") {
    if (cur === undefined) {
      const gen = (m.maxGen.get(cid) ?? 0) + 1
      m.maxGen.set(cid, gen)
      m.leases.set(cid, {
        status: "leased",
        owner,
        gen,
        expiresAt: m.now + cobuildLeaseMilliseconds,
        updatedAt: m.now
      })
      modelPruneInline(m, cid)
      return { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
    }
    if (cur.expiresAt <= m.now) {
      if (cur.owner === owner) return { state: "lost", retryAfterMs: 0 }
      const gen = (m.maxGen.get(cid) ?? 0) + 1
      m.maxGen.set(cid, gen)
      m.leases.set(cid, {
        status: "leased",
        owner,
        gen,
        expiresAt: m.now + cobuildLeaseMilliseconds,
        updatedAt: m.now
      })
      modelPruneInline(m, cid)
      return { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
    }
    if (cur.status === "finished") return { state: "finished", retryAfterMs: 0 }
    if (cur.status === "failed") return { state: "failed", retryAfterMs: 0 }
    if (cur.owner === owner) {
      m.leases.set(cid, {
        ...cur,
        expiresAt: m.now + cobuildLeaseMilliseconds,
        updatedAt: m.now
      })
      return { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
    }
    return {
      state: "busy",
      retryAfterMs: Math.max(1, Math.min(cur.expiresAt - m.now, cobuildBusyRetryMaxMilliseconds))
    }
  }
  if (op === "renew") {
    if (cur !== undefined && cur.status === "leased" && cur.owner === owner && cur.expiresAt > m.now) {
      m.leases.set(cid, {
        ...cur,
        expiresAt: m.now + cobuildLeaseMilliseconds,
        updatedAt: m.now
      })
      return { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
    }
    return { state: "lost", retryAfterMs: 0 }
  }
  const term = op === "finish" ? "finished" : "failed"
  if (cur !== undefined && cur.status === "leased" && cur.owner === owner && cur.expiresAt > m.now) {
    m.leases.set(cid, {
      ...cur,
      status: term,
      expiresAt: m.now + cobuildTerminalTtlMilliseconds,
      updatedAt: m.now
    })
    return { state: term, retryAfterMs: 0 }
  }
  if (cur !== undefined && cur.status === term && cur.owner === owner && cur.expiresAt > m.now) {
    return { state: term, retryAfterMs: 0 }
  }
  return { state: "lost", retryAfterMs: 0 }
}

const modelAcPut = (
  m: CobuildModel,
  key: number,
  body: string,
  result: number,
  fence?: { readonly cid: number; readonly owner: number }
): "inserted" | "identical" | "conflict" | "fenced" => {
  if (fence !== undefined && !modelHolds(m, fence.cid, fence.owner)) return "fenced"
  const cur = m.ac.get(key)
  if (cur === undefined) {
    m.ac.set(key, { body, result, runId: null, eventSeq: null })
    return "inserted"
  }
  return cur.result === result ? "identical" : "conflict"
}

const modelAcDelete = (m: CobuildModel, key: number): boolean => m.ac.delete(key)

const modelPruneRetention = (m: CobuildModel, cutoffMs: number): number => {
  const effective = Math.min(cutoffMs, m.now)
  let removed = 0
  for (const [k, row] of m.leases) {
    if (row.expiresAt <= effective) {
      m.leases.delete(k)
      removed += 1
    }
  }
  return removed
}

const boundaryDeltas: ReadonlyArray<number> = [
  0,
  1,
  500,
  1_500,
  2_000,
  10_000,
  29_999,
  30_000,
  30_001,
  59_999,
  60_000,
  60_001,
  90_000,
  3_599_999,
  3_600_000,
  3_660_000
]

const CobuildOpSchema = Schema.Union([
  Schema.Struct({
    tag: Schema.Literal("cobuild"),
    cid: intBetween(1, 3),
    op: Schema.Literals(["acquire", "renew", "finish", "fail"]),
    owner: intBetween(1, 4)
  }),
  Schema.Struct({
    tag: Schema.Literal("advance"),
    deltaIdx: intBetween(0, boundaryDeltas.length - 1)
  }),
  Schema.Struct({
    tag: Schema.Literal("acPutUnfenced"),
    key: intBetween(1, 3),
    result: intBetween(1, 3),
    nonce: intBetween(1, 100)
  }),
  Schema.Struct({
    tag: Schema.Literal("acPutFenced"),
    key: intBetween(1, 3),
    result: intBetween(1, 3),
    nonce: intBetween(1, 100),
    cid: intBetween(1, 3),
    owner: intBetween(1, 4)
  }),
  Schema.Struct({
    tag: Schema.Literal("acDelete"),
    key: intBetween(1, 3)
  }),
  Schema.Struct({
    tag: Schema.Literal("pruneRetention"),
    cutoffOffset: Schema.Literals([-120_000, -60_000, -1, 0, 1, 60_000, 10_000_000])
  })
])

const CobuildTraceSchema = Schema.Array(CobuildOpSchema).check(Schema.isMinLength(10), Schema.isMaxLength(32))

// ============================================================================
// Pure Reference Model & Schema for R2 CAS + HTTP /cas + Credential Split
// ============================================================================

type ModelCasSlot =
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly payloadId: number }
  | { readonly kind: "unverified"; readonly payloadId: number }
  | { readonly kind: "corruptShape" }

const casPayloads: ReadonlyArray<Uint8Array<ArrayBuffer>> = [0, 1, 2, 3, 4, 5].map((id) => {
  const bytes = new Uint8Array(new ArrayBuffer(12 + id * 3))
  bytes[0] = id
  for (let i = 1; i < bytes.byteLength; i += 1) bytes[i] = (id * 37 + i * 13) & 0xff
  return bytes
})
const casDigests: ReadonlyArray<string> = casPayloads.map((bytes) => sha256Hex(bytes))

const CasFuzzOpSchema = Schema.Union([
  Schema.Struct({
    tag: Schema.Literal("putValid"),
    id: intBetween(1, 5),
    asReader: Schema.Boolean
  }),
  Schema.Struct({
    tag: Schema.Literal("putMismatch"),
    targetId: intBetween(1, 5),
    bodyId: intBetween(1, 5),
    asReader: Schema.Boolean
  }),
  Schema.Struct({
    tag: Schema.Literal("putPartial"),
    id: intBetween(1, 5)
  }),
  Schema.Struct({
    tag: Schema.Literal("putWrongType"),
    id: intBetween(1, 5)
  }),
  Schema.Struct({
    tag: Schema.Literal("get"),
    id: intBetween(1, 5),
    cred: Schema.Literals(["write", "read", "scopedRead", "none"])
  }),
  Schema.Struct({
    tag: Schema.Literal("head"),
    id: intBetween(1, 5),
    cred: Schema.Literals(["write", "read", "scopedRead", "none"])
  }),
  Schema.Struct({
    tag: Schema.Literal("findMissing"),
    ids: Schema.Array(intBetween(1, 5)).check(Schema.isMaxLength(6)),
    cred: Schema.Literals(["write", "read", "scopedRead"])
  }),
  Schema.Struct({
    tag: Schema.Literal("seedUnverified"),
    id: intBetween(1, 5),
    wrongChecksum: Schema.Boolean
  }),
  Schema.Struct({
    tag: Schema.Literal("seedCorruptShape"),
    id: intBetween(1, 5),
    badSize: Schema.Boolean
  })
])

const CasTraceSchema = Schema.Array(CasFuzzOpSchema).check(Schema.isMinLength(12), Schema.isMaxLength(26))

interface StoredR2Entry {
  readonly key: string
  readonly bytes: Uint8Array
  readonly size: number
  readonly checksum: ArrayBuffer | undefined
}

const makeFuzzR2Bucket = (delayBeforeOp?: (op: string) => Promise<void>) => {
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
    get: async (key: string) => {
      await delayBeforeOp?.("get")
      return objectFor(key)
    },
    head: async (key: string) => {
      await delayBeforeOp?.("head")
      return objectFor(key)
    },
    put: async (key: string, body: Uint8Array, options?: R2PutOptions) => {
      await delayBeforeOp?.(options?.onlyIf !== undefined ? "put-cond" : "put-repair")
      if (options?.onlyIf !== undefined && stored.has(key)) return null
      const bytes = Uint8Array.from(body)
      stored.set(key, { key, bytes, size: bytes.byteLength, checksum: sha256Buffer(bytes) })
      return objectFor(key)
    }
  } as unknown as R2Bucket
  return { bucket, stored }
}

// ============================================================================
// Concurrent Race Schemas
// ============================================================================

const CobuildRaceSchema = Schema.Struct({
  preExpired: Schema.Boolean,
  delayMask: intBetween(0, 63),
  raceFinishWithFail: Schema.Boolean,
  expireMidFlightAtStep: Schema.Literals([0, 3, 5, 7, 9]),
  staleResult: intBetween(1, 3),
  winnerResult: intBetween(1, 3),
  pruneWithFutureCutoff: Schema.Boolean
})

const CasRaceSchema = Schema.Struct({
  initialState: Schema.Literals(["absent", "unverified", "present"]),
  delayMask: intBetween(0, 63),
  digestId: intBetween(1, 5),
  otherDigestId: intBetween(1, 5)
})

describe("build/infra CAS & cobuild heavy stateful and concurrency fuzzing", () => {
  let errors: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
  })

  afterEach(() => {
    errors.mockRestore()
  })

  it("differential-fuzzes D1CobuildStore + D1ActionCache + RetentionSweep against Lean reference model", async () => {
    const arb = Arbitrary.schema(CobuildTraceSchema)
    const report = await Effect.runPromise(
      Fuzz.run(
        arb,
        (ops) =>
          Effect.promise(async () => {
            const initialNow = 10_000_000
            const { d1, database, now, advance } = await makeClockedD1(initialNow)
            const cobuildStore = makeCobuildStore(database)
            const actionCache = makeActionCache(database)
            const model = makeCobuildModel(initialNow)

            try {
              for (const op of ops) {
                switch (op.tag) {
                  case "advance": {
                    const dt = boundaryDeltas[op.deltaIdx]!
                    advance(dt)
                    model.now += dt
                    break
                  }
                  case "cobuild": {
                    const prevMaxGen = model.maxGen.get(op.cid) ?? 0
                    const prevLease = model.leases.get(op.cid)
                    const expected = modelCobuild(model, op.cid, op.op, op.owner)
                    const actual = await cobuildStore.transition(cidHex(op.cid), op.op, ownerHex(op.owner))
                    expect(actual).toEqual(expected)
                    expect(actual.retryAfterMs).toBeGreaterThanOrEqual(0)
                    expect(actual.retryAfterMs).toBeLessThanOrEqual(cobuildLeaseMilliseconds)

                    // Fencing-token monotonicity check on fresh acquire / expired takeover
                    const nextMaxGen = model.maxGen.get(op.cid) ?? 0
                    expect(nextMaxGen).toBeGreaterThanOrEqual(prevMaxGen)
                    if (
                      op.op === "acquire" &&
                      expected.state === "owned" &&
                      (prevLease === undefined || (prevLease.expiresAt <= model.now && prevLease.owner !== op.owner))
                    ) {
                      expect(nextMaxGen).toBe(prevMaxGen + 1)
                    }
                    break
                  }
                  case "acPutUnfenced": {
                    const key = acKeyName(op.key)
                    const body = JSON.stringify({ keyDigest: key, n: op.nonce, result: { r: op.result } })
                    const resultJson = JSON.stringify({ r: op.result })
                    const prevEntry = model.ac.get(op.key)
                    const expected = modelAcPut(model, op.key, body, op.result)
                    const actual = await actionCache.put(key, {
                      body,
                      resultJson,
                      createdAtMs: null,
                      recordedRunId: null,
                      recordedEventSeq: null
                    })
                    expect(actual).toBe(expected)
                    // First-writer-wins immutability: existing body never overwritten
                    if (prevEntry !== undefined) {
                      expect(await actionCache.get(key)).toBe(prevEntry.body)
                    }
                    break
                  }
                  case "acPutFenced": {
                    const key = acKeyName(op.key)
                    const body = JSON.stringify({ keyDigest: key, n: op.nonce, result: { r: op.result } })
                    const resultJson = JSON.stringify({ r: op.result })
                    const prevEntry = model.ac.get(op.key)
                    const heldBefore = modelHolds(model, op.cid, op.owner)
                    const expected = modelAcPut(model, op.key, body, op.result, { cid: op.cid, owner: op.owner })
                    const actual = await actionCache.put(key, {
                      body,
                      resultJson,
                      createdAtMs: null,
                      recordedRunId: null,
                      recordedEventSeq: null,
                      cobuildFence: { cobuildId: cidHex(op.cid), owner: ownerHex(op.owner) }
                    })
                    expect(actual).toBe(expected)
                    if (!heldBefore) {
                      expect(actual).toBe("fenced")
                      expect(await actionCache.get(key)).toBe(prevEntry?.body ?? null)
                    }
                    if (prevEntry !== undefined) {
                      expect(await actionCache.get(key)).toBe(prevEntry.body)
                    }
                    break
                  }
                  case "acDelete": {
                    const expected = modelAcDelete(model, op.key)
                    const actual = await actionCache.delete(acKeyName(op.key), null)
                    expect(actual).toBe(expected)
                    break
                  }
                  case "pruneRetention": {
                    const cutoffMs = Math.max(0, model.now + op.cutoffOffset)
                    const expectedRemoved = modelPruneRetention(model, cutoffMs)
                    const actual = await pruneExpiredCobuildLeases(database, cutoffMs, { now })
                    expect(actual).toEqual({ removed: expectedRemoved, backlog: false })
                    break
                  }
                }

                // Verify full SQLite table state equals pure model after every step
                const rows = d1.sqlite
                  .prepare(
                    "SELECT cobuild_id, status, owner, expires_at_ms, updated_at_ms FROM smithers_build_cobuild_lease"
                  )
                  .all() as unknown as ReadonlyArray<{
                  readonly cobuild_id: string
                  readonly status: string
                  readonly owner: string
                  readonly expires_at_ms: number
                  readonly updated_at_ms: number
                }>
                expect(rows).toHaveLength(model.leases.size)
                for (const row of rows) {
                  const cid = Number.parseInt(row.cobuild_id, 16)
                  const expectedRow = model.leases.get(cid)
                  expect(expectedRow).toBeDefined()
                  expect(row.status).toBe(expectedRow!.status)
                  expect(row.owner).toBe(ownerHex(expectedRow!.owner))
                  expect(row.expires_at_ms).toBe(expectedRow!.expiresAt)
                  expect(row.updated_at_ms).toBe(expectedRow!.updatedAt)
                  expect(row.expires_at_ms).toBeGreaterThanOrEqual(row.updated_at_ms)
                  expect(row.updated_at_ms).toBeLessThanOrEqual(model.now)
                }

                // Single active lease mutual exclusion check across all owners
                for (let cid = 1; cid <= 3; cid += 1) {
                  let activeCount = 0
                  for (let owner = 1; owner <= 4; owner += 1) {
                    if (modelHolds(model, cid, owner)) activeCount += 1
                  }
                  expect(activeCount).toBeLessThanOrEqual(1)
                }

                // Verify /ac table equals pure model
                for (let key = 1; key <= 3; key += 1) {
                  const storedBody = await actionCache.get(acKeyName(key))
                  expect(storedBody).toBe(model.ac.get(key)?.body ?? null)
                }
              }
              return true
            } finally {
              d1.close()
            }
          }),
        { seed: DEFAULT_SEED, executions: COBUILD_TRACES }
      )
    )

    expect(Fuzz.formatReport(report)).toBeUndefined()
  }, 120_000)

  it("differential-fuzzes R2ContentStore + HTTP /cas + /cas/findMissing + credential split", async () => {
    const arb = Arbitrary.schema(CasTraceSchema)
    const report = await Effect.runPromise(
      Fuzz.run(
        arb,
        (ops) =>
          Effect.promise(async () => {
            const { bucket, stored } = makeFuzzR2Bucket()
            const contentStore = makeContentStore(bucket)
            const admission = makeAdmissionState()
            const handler = createHandler(
              {
                actionCache: new MemoryActionCache(),
                contentStore,
                readTokenHash,
                writeTokenHash
              },
              admission
            )
            const scopedAdmission = makeAdmissionState()
            const scopedHandler = createHandler(
              {
                actionCache: new MemoryActionCache(),
                contentStore,
                readTokenHash,
                readNamespacePrefix: "pr-42/",
                writeTokenHash
              },
              scopedAdmission
            )

            const model = new Map<number, ModelCasSlot>()
            for (let i = 1; i <= 5; i += 1) model.set(i, { kind: "absent" })

            const authHeader = (cred: "write" | "read" | "scopedRead" | "none"): Record<string, string> => {
              if (cred === "write") return { authorization: `Bearer ${writeCredential}` }
              if (cred === "read" || cred === "scopedRead") return { authorization: `Bearer ${readCredential}` }
              return {}
            }

            for (const op of ops) {
              switch (op.tag) {
                case "putValid": {
                  const digest = casDigests[op.id]!
                  const bytes = casPayloads[op.id]!
                  const slot = model.get(op.id)!
                  const response = await handler(new Request(`https://cache.test/cas/${digest}`, {
                    method: "PUT",
                    headers: {
                      authorization: `Bearer ${op.asReader ? readCredential : writeCredential}`,
                      "content-type": "application/octet-stream"
                    },
                    body: bytes
                  }))
                  if (op.asReader) {
                    expect(response.status).toBe(403)
                  } else if (slot.kind === "corruptShape") {
                    // Broken bucket refuses without overwriting!
                    expect(response.status).toBe(503)
                  } else if (slot.kind === "valid") {
                    expect(response.status).toBe(200)
                  } else {
                    expect(response.status).toBe(201)
                    model.set(op.id, { kind: "valid", payloadId: op.id })
                  }
                  break
                }
                case "putMismatch": {
                  const digest = casDigests[op.targetId]!
                  const bytes = casPayloads[op.bodyId]!
                  const slot = model.get(op.targetId)!
                  const response = await handler(new Request(`https://cache.test/cas/${digest}`, {
                    method: "PUT",
                    headers: {
                      authorization: `Bearer ${op.asReader ? readCredential : writeCredential}`,
                      "content-type": "application/octet-stream"
                    },
                    body: bytes
                  }))
                  if (op.asReader) {
                    expect(response.status).toBe(403)
                  } else if (op.targetId !== op.bodyId) {
                    expect(response.status).toBe(400)
                  } else if (slot.kind === "corruptShape") {
                    expect(response.status).toBe(503)
                  } else if (slot.kind === "valid") {
                    expect(response.status).toBe(200)
                  } else {
                    expect(response.status).toBe(201)
                    model.set(op.targetId, { kind: "valid", payloadId: op.targetId })
                  }
                  break
                }
                case "putPartial": {
                  const digest = casDigests[op.id]!
                  const response = await handler(new Request(`https://cache.test/cas/${digest}`, {
                    method: "PUT",
                    headers: {
                      authorization: `Bearer ${writeCredential}`,
                      "content-type": "application/octet-stream",
                      "content-range": "bytes 0-3/12"
                    },
                    body: casPayloads[op.id]!.subarray(0, 4)
                  }))
                  expect(response.status).toBe(400)
                  break
                }
                case "putWrongType": {
                  const digest = casDigests[op.id]!
                  const response = await handler(new Request(`https://cache.test/cas/${digest}`, {
                    method: "PUT",
                    headers: {
                      authorization: `Bearer ${writeCredential}`,
                      "content-type": "text/plain"
                    },
                    body: casPayloads[op.id]!
                  }))
                  expect(response.status).toBe(415)
                  break
                }
                case "get": {
                  const digest = casDigests[op.id]!
                  const target = op.cred === "scopedRead" ? scopedHandler : handler
                  const response = await target(new Request(`https://cache.test/cas/${digest}`, {
                    method: "GET",
                    headers: authHeader(op.cred)
                  }))
                  if (op.cred === "none") {
                    expect(response.status).toBe(401)
                  } else if (op.cred === "scopedRead") {
                    expect(response.status).toBe(403)
                  } else {
                    const slot = model.get(op.id)!
                    if (slot.kind === "corruptShape") {
                      expect(response.status).toBe(503)
                    } else if (slot.kind === "valid") {
                      expect(response.status).toBe(200)
                      const body = new Uint8Array(await response.arrayBuffer())
                      expect(sha256Hex(body)).toBe(digest)
                      expect(Array.from(body)).toEqual(Array.from(casPayloads[slot.payloadId]!))
                    } else {
                      expect(response.status).toBe(404)
                    }
                  }
                  break
                }
                case "head": {
                  const digest = casDigests[op.id]!
                  const target = op.cred === "scopedRead" ? scopedHandler : handler
                  const response = await target(new Request(`https://cache.test/cas/${digest}`, {
                    method: "HEAD",
                    headers: authHeader(op.cred)
                  }))
                  if (op.cred === "none") {
                    expect(response.status).toBe(401)
                  } else if (op.cred === "scopedRead") {
                    expect(response.status).toBe(403)
                  } else {
                    const slot = model.get(op.id)!
                    expect(response.status).toBe(
                      slot.kind === "corruptShape" ? 503 : slot.kind === "valid" ? 200 : 404
                    )
                  }
                  break
                }
                case "findMissing": {
                  const target = op.cred === "scopedRead" ? scopedHandler : handler
                  const uniqueIds = [...new Set(op.ids)]
                  const response = await target(new Request("https://cache.test/cas/findMissing", {
                    method: "POST",
                    headers: { ...authHeader(op.cred), "content-type": "application/json" },
                    body: JSON.stringify({ digests: op.ids.map((id) => casDigests[id]!) })
                  }))
                  if (op.cred === "scopedRead") {
                    expect(response.status).toBe(403)
                  } else if (uniqueIds.some((id) => model.get(id)!.kind === "corruptShape")) {
                    expect(response.status).toBe(503)
                  } else {
                    expect(response.status).toBe(200)
                    const parsed = await response.json() as { readonly missing: ReadonlyArray<string> }
                    const expectedMissing = uniqueIds
                      .filter((id) => model.get(id)!.kind !== "valid")
                      .map((id) => casDigests[id]!)
                    expect(parsed.missing).toEqual(expectedMissing)
                  }
                  break
                }
                case "seedUnverified": {
                  const digest = casDigests[op.id]!
                  const bogus = casPayloads[0]!
                  stored.set(digest, {
                    key: digest,
                    bytes: bogus,
                    size: bogus.byteLength,
                    checksum: op.wrongChecksum ? sha256Buffer(bogus) : undefined
                  })
                  model.set(op.id, { kind: "unverified", payloadId: 0 })
                  break
                }
                case "seedCorruptShape": {
                  const digest = casDigests[op.id]!
                  const bogus = casPayloads[0]!
                  stored.set(digest, {
                    key: op.badSize ? digest : "0".repeat(64),
                    bytes: bogus,
                    size: op.badSize ? maxArtifactBodyBytes + 1 : bogus.byteLength,
                    checksum: sha256Buffer(bogus)
                  })
                  model.set(op.id, { kind: "corruptShape" })
                  break
                }
              }

              // Zero admission slot leaks across every single request
              expect(admission.activeCacheRequests).toBe(0)
              expect(admission.activeArtifactTransfers).toBe(0)
              expect(admission.activeArtifactReads).toBe(0)
              expect(admission.activeFindMissingRequests).toBe(0)
              expect(scopedAdmission.activeCacheRequests).toBe(0)
              expect(scopedAdmission.activeFindMissingRequests).toBe(0)
            }
            return true
          }),
        { seed: DEFAULT_SEED + 1, executions: CAS_TRACES }
      )
    )

    expect(Fuzz.formatReport(report)).toBeUndefined()
  }, 120_000)

  it("concurrency-fuzzes D1 cobuild races, expiry takeovers, and fenced /ac publications", async () => {
    const arb = Arbitrary.schema(CobuildRaceSchema)
    const report = await Effect.runPromise(
      Fuzz.run(
        arb,
        (c) =>
          Effect.promise(async () => {
            let stepIdx = 0
            let racePhase = false
            let expiredMidFlight = false
            let advanceClock: (dt: number) => void = () => undefined
            const beforeQuery = async (): Promise<void> => {
              const bit = (c.delayMask >> (stepIdx % 6)) & 1
              stepIdx += 1
              if (racePhase && c.expireMidFlightAtStep > 0 && stepIdx === c.expireMidFlightAtStep && !expiredMidFlight) {
                expiredMidFlight = true
                advanceClock(cobuildLeaseMilliseconds)
              }
              if (bit === 1) {
                await Promise.resolve()
                await Promise.resolve()
              }
            }
            const { d1, database, now, advance } = await makeClockedD1(5_000_000, beforeQuery)
            advanceClock = advance
            const cobuildStore = makeCobuildStore(database)
            const actionCache = makeActionCache(database)
            const admission = makeAdmissionState()
            const handler = createHandler(
              {
                actionCache,
                contentStore: new MemoryContentStore(),
                cobuildStore,
                readTokenHash,
                writeTokenHash
              },
              admission
            )

            try {
              const cid = cidHex(1)
              const staleOwner = ownerHex(9)
              if (c.preExpired) {
                const initial = await cobuildStore.transition(cid, "acquire", staleOwner)
                expect(initial.state).toBe("owned")
                advance(cobuildLeaseMilliseconds)
              }

              // Race A: 4 distinct owners race to acquire fresh/expired lease simultaneously
              const rivals = [1, 2, 3, 4].map((o) => ownerHex(o))
              const acquireResults = await Promise.all(
                rivals.map((o) => cobuildStore.transition(cid, "acquire", o))
              )
              const winners = acquireResults
                .map((res, idx) => ({ res, owner: rivals[idx]! }))
                .filter((x) => x.res.state === "owned")
              const busyCount = acquireResults.filter((r) => r.state === "busy").length
              expect(winners).toHaveLength(1)
              expect(busyCount).toBe(3)
              const winner = winners[0]!.owner
              const loser = rivals.find((o) => o !== winner)!

              // Race B: Winner races fenced /ac put, renew, finish, optional fail; loser & stale owner race fenced puts & transitions;
              // read-token cobuild attempt must be refused with 403 and never mutate lease state; optional mid-flight clock expiry!
              stepIdx = 0
              racePhase = true
              const key = "race-ac-key"
              const winnerBody = JSON.stringify({ keyDigest: key, result: { r: c.winnerResult } })
              const staleBody = JSON.stringify({ keyDigest: key, result: { r: c.staleResult } })
              const raceTasks: Array<Promise<unknown>> = [
                handler(new Request(`https://cache.test/ac/${key}`, {
                  method: "PUT",
                  headers: {
                    authorization: `Bearer ${writeCredential}`,
                    "content-type": "application/json",
                    "smithers-cobuild-id": cid,
                    "smithers-cobuild-owner": winner
                  },
                  body: winnerBody
                })),
                handler(new Request(`https://cache.test/ac/${key}`, {
                  method: "PUT",
                  headers: {
                    authorization: `Bearer ${writeCredential}`,
                    "content-type": "application/json",
                    "smithers-cobuild-id": cid,
                    "smithers-cobuild-owner": loser
                  },
                  body: staleBody
                })),
                handler(new Request(`https://cache.test/ac/${key}`, {
                  method: "PUT",
                  headers: {
                    authorization: `Bearer ${writeCredential}`,
                    "content-type": "application/json",
                    "smithers-cobuild-id": cid,
                    "smithers-cobuild-owner": staleOwner
                  },
                  body: staleBody
                })),
                handler(new Request(`https://cache.test/cobuild/${cid}`, {
                  method: "POST",
                  headers: {
                    authorization: `Bearer ${readCredential}`,
                    "content-type": "application/json"
                  },
                  body: JSON.stringify({ op: "finish", owner: winner })
                })),
                cobuildStore.transition(cid, "renew", winner),
                cobuildStore.transition(cid, "finish", winner),
                cobuildStore.transition(cid, c.raceFinishWithFail ? "fail" : "finish", winner),
                cobuildStore.transition(cid, "finish", loser),
                cobuildStore.transition(cid, "fail", staleOwner),
                pruneExpiredCobuildLeases(database, c.pruneWithFutureCutoff ? Number.MAX_SAFE_INTEGER : now(), { now })
              ]

              const [winPutRes, loserPutRes, stalePutRes, readCobuildRes, , finOut, secondTermOut, loserFinOut, staleFailOut] =
                await Promise.all(raceTasks) as [
                  Response,
                  Response,
                  Response,
                  Response,
                  CobuildOutcome,
                  CobuildOutcome,
                  CobuildOutcome,
                  CobuildOutcome,
                  CobuildOutcome,
                  unknown
                ]

              // Read credential is ALWAYS forbidden (403) on /cobuild
              expect(readCobuildRes.status).toBe(403)
              // Loser and stale owner are ALWAYS fenced (412) and ALWAYS lost on cobuild mutations
              expect(loserPutRes.status).toBe(412)
              expect(stalePutRes.status).toBe(412)
              expect(loserFinOut.state).toBe("lost")
              expect(staleFailOut.state).toBe("lost")

              // Winner's fenced publication either landed before expiry/terminal (201) or was fenced after (412)
              expect([201, 412]).toContain(winPutRes.status)
              if (winPutRes.status === 201) {
                expect(await actionCache.get(key)).toBe(winnerBody)
              } else {
                expect(await actionCache.get(key)).toBeNull()
              }

              // Mutual exclusion of finish vs fail (even under mid-flight expiry and retention sweep!)
              const finalRow = d1.sqlite
                .prepare("SELECT status, owner, expires_at_ms FROM smithers_build_cobuild_lease WHERE cobuild_id = ?")
                .all(cid)[0] as { readonly status: string; readonly owner: string; readonly expires_at_ms: number } | undefined
              if (!expiredMidFlight) {
                expect(finalRow).toBeDefined()
                expect(finalRow!.owner).toBe(winner)
                expect(finalRow!.expires_at_ms).toBeGreaterThan(now())
                if (c.raceFinishWithFail) {
                  expect(["finished", "failed"]).toContain(finalRow!.status)
                  if (finalRow!.status === "finished") {
                    expect(finOut.state).toBe("finished")
                    expect(secondTermOut.state).toBe("lost")
                  } else {
                    expect(finOut.state).toBe("lost")
                    expect(secondTermOut.state).toBe("failed")
                  }
                } else {
                  expect(finalRow!.status).toBe("finished")
                  expect(finOut.state).toBe("finished")
                  expect(secondTermOut.state).toBe("finished")
                }
              } else {
                // Even if lease expired mid-flight, finish and fail NEVER both succeed!
                if (c.raceFinishWithFail) {
                  expect(finOut.state === "finished" && secondTermOut.state === "failed").toBe(false)
                }
                if (finalRow !== undefined) {
                  expect(finalRow.owner).toBe(winner)
                }
              }

              // Zero admission slot leaks
              expect(admission.activeCacheRequests).toBe(0)
              expect(admission.activeCobuildRequests).toBe(0)
              expect(admission.activeActionCachePublications).toBe(0)
              return true
            } finally {
              d1.close()
            }
          }),
        { seed: DEFAULT_SEED + 2, executions: COBUILD_RACES }
      )
    )

    expect(Fuzz.formatReport(report)).toBeUndefined()
  }, 120_000)

  it("concurrency-fuzzes R2 CAS conditional inserts, repairs, reads, and admission slots", async () => {
    const arb = Arbitrary.schema(CasRaceSchema)
    const report = await Effect.runPromise(
      Fuzz.run(
        arb,
        (c) =>
          Effect.promise(async () => {
            let stepIdx = 0
            const { bucket, stored } = makeFuzzR2Bucket(async () => {
              const bit = (c.delayMask >> (stepIdx % 6)) & 1
              stepIdx += 1
              if (bit === 1) await Promise.resolve()
            })
            const contentStore = makeContentStore(bucket)
            const admission = makeAdmissionState()
            const handler = createHandler(
              {
                actionCache: new MemoryActionCache(),
                contentStore,
                readTokenHash,
                writeTokenHash
              },
              admission
            )

            const digest = casDigests[c.digestId]!
            const bytes = casPayloads[c.digestId]!
            const otherDigest = casDigests[c.otherDigestId]!
            const otherBytes = casPayloads[c.otherDigestId]!

            if (c.initialState === "unverified") {
              stored.set(digest, {
                key: digest,
                bytes: casPayloads[0]!,
                size: casPayloads[0]!.byteLength,
                checksum: undefined
              })
            } else if (c.initialState === "present") {
              stored.set(digest, {
                key: digest,
                bytes,
                size: bytes.byteLength,
                checksum: sha256Buffer(bytes)
              })
            }

            const makePut = (d: string, b: Uint8Array<ArrayBuffer>, token: string) =>
              handler(new Request(`https://cache.test/cas/${d}`, {
                method: "PUT",
                headers: {
                  authorization: `Bearer ${token}`,
                  "content-type": "application/octet-stream"
                },
                body: b
              }))

            const [put1, put2, readPut, get1, head1, find1, otherPut] = await Promise.all([
              makePut(digest, bytes, writeCredential),
              makePut(digest, bytes, writeCredential),
              makePut(digest, bytes, readCredential),
              handler(new Request(`https://cache.test/cas/${digest}`, {
                method: "GET",
                headers: { authorization: `Bearer ${readCredential}` }
              })),
              handler(new Request(`https://cache.test/cas/${digest}`, {
                method: "HEAD",
                headers: { authorization: `Bearer ${readCredential}` }
              })),
              handler(new Request("https://cache.test/cas/findMissing", {
                method: "POST",
                headers: {
                  authorization: `Bearer ${readCredential}`,
                  "content-type": "application/json"
                },
                body: JSON.stringify({ digests: [digest, otherDigest] })
              })),
              makePut(otherDigest, otherBytes, writeCredential)
            ])

            expect(readPut.status).toBe(403)
            // Concurrent uploads bounded by maxConcurrentArtifactTransfers = 2 may see 201, 200, or 429
            expect([200, 201, 429]).toContain(put1.status)
            expect([200, 201, 429]).toContain(put2.status)
            expect([200, 201, 429]).toContain(otherPut.status)
            if (c.initialState === "present") {
              expect([200, 429]).toContain(put1.status)
              expect([200, 429]).toContain(put2.status)
            }
            expect([200, 404]).toContain(get1.status)
            if (get1.status === 200) {
              const body = new Uint8Array(await get1.arrayBuffer())
              expect(sha256Hex(body)).toBe(digest)
            }
            expect([200, 404]).toContain(head1.status)
            expect(find1.status).toBe(200)

            // Final verification: digest is now valid and serves exact SHA-256-matching bytes
            const finalGet = await handler(new Request(`https://cache.test/cas/${digest}`, {
              method: "GET",
              headers: { authorization: `Bearer ${readCredential}` }
            }))
            expect(finalGet.status).toBe(200)
            const finalBytes = new Uint8Array(await finalGet.arrayBuffer())
            expect(sha256Hex(finalBytes)).toBe(digest)
            expect(Array.from(finalBytes)).toEqual(Array.from(bytes))

            // Zero admission slot leaks across concurrent transfers and streaming reads
            expect(admission.activeCacheRequests).toBe(0)
            expect(admission.activeArtifactTransfers).toBe(0)
            expect(admission.activeArtifactReads).toBe(0)
            expect(admission.activeFindMissingRequests).toBe(0)
            return true
          }),
        { seed: DEFAULT_SEED + 3, executions: CAS_RACES }
      )
    )

    expect(Fuzz.formatReport(report)).toBeUndefined()
  }, 120_000)
})
