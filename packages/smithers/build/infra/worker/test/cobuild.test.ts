import { createHash } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { makeActionCache } from "../D1ActionCache.ts"
import { makeCobuildStore } from "../D1CobuildStore.ts"
import {
  cobuildBusyRetryMaxMilliseconds,
  cobuildCleanupBatchRows,
  cobuildCleanupGraceMilliseconds,
  cobuildLeaseMilliseconds,
  type CobuildOperation,
  type CobuildOutcome,
  cobuildRenewIntervalMilliseconds,
  type CobuildStore,
  cobuildTerminalTtlMilliseconds,
  createHandler,
  type CredentialBudget,
  maxCobuildBodyBytes,
  maxConcurrentCobuildRequests
} from "../protocol.ts"
import { makeTestDatabase, type TestDatabase } from "./d1.ts"
import { MemoryActionCache, MemoryCobuildStore, MemoryContentStore } from "./MemoryStores.ts"

const readCredential = "cobuild-read-credential-with-sufficient-entropy"
const writeCredential = "cobuild-write-credential-with-sufficient-entropy"
const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex")
const readTokenHash = sha256(readCredential)
const writeTokenHash = sha256(writeCredential)
const cobuildId = sha256("repo:smithers|attempt:1|key:target-a")
const secondCobuildId = sha256("repo:smithers|attempt:2|key:target-a")
const ownerA = "0123456789abcdef0123456789abcdef"
const ownerB = "fedcba9876543210fedcba9876543210"
const ownerC = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

interface StoredLeaseRow {
  readonly cobuild_id: string
  readonly status: string
  readonly owner: string
  readonly expires_at_ms: number
  readonly updated_at_ms: number
}

interface ParkedQuery {
  readonly query: string
  readonly release: () => void
}

const makeQueryGate = () => {
  const held: Array<string> = []
  const parked: Array<ParkedQuery> = []
  const ran: Array<string> = []
  let arrived: (() => void) | undefined
  return {
    ran,
    beforeQuery: (query: string): Promise<void> | void => {
      ran.push(query)
      if (!held.some((needle) => query.includes(needle))) return
      return new Promise<void>((resolve) => {
        parked.push({ query, release: resolve })
        arrived?.()
      })
    },
    hold: (needle: string): void => {
      held.push(needle)
    },
    waitFor: async (needle: string): Promise<ParkedQuery> => {
      let expiry: ReturnType<typeof setTimeout> | undefined
      const abandoned = new Promise<never>((_, reject) => {
        expiry = setTimeout(() => reject(new Error(`no statement holding \`${needle}\` was parked`)), 2_000)
      })
      try {
        for (;;) {
          const index = parked.findIndex((entry) => entry.query.includes(needle))
          if (index >= 0) {
            const heldAt = held.indexOf(needle)
            if (heldAt >= 0) held.splice(heldAt, 1)
            return parked.splice(index, 1)[0]!
          }
          await Promise.race([
            new Promise<void>((resolve) => {
              arrived = resolve
            }),
            abandoned
          ])
        }
      } finally {
        clearTimeout(expiry)
      }
    }
  }
}

const cobuildRequest = (
  path: string,
  body: unknown,
  options: {
    readonly token?: string | null
    readonly method?: string
    readonly contentType?: string | null
  } = {}
): Request => {
  const headers = new Headers()
  const token = options.token === undefined ? writeCredential : options.token
  if (token !== null) headers.set("authorization", `Bearer ${token}`)
  const contentType = options.contentType === undefined ? "application/json" : options.contentType
  if (contentType !== null) headers.set("content-type", contentType)
  return new Request(`https://cache.test${path}`, {
    method: options.method ?? "POST",
    headers,
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) })
  })
}

describe("cobuild HTTP protocol and authorization", () => {
  it("enforces write-only bearer authorization before reading the body or charging budget", async () => {
    const charges: Array<string> = []
    const credentialBudget: CredentialBudget = {
      async charge(digest, route) {
        charges.push(`${digest}:${route}`)
        return true
      }
    }
    const cobuildStore = new MemoryCobuildStore()
    const handler = createHandler({
      actionCache: new MemoryActionCache(),
      contentStore: new MemoryContentStore(),
      cobuildStore,
      credentialBudget,
      readTokenHash,
      writeTokenHash
    })

    // Unauthenticated
    const unauth = await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerA }, { token: null }))
    expect(unauth.status).toBe(401)
    expect(charges).toEqual([])

    // Read token refused with 403 before reading body and without charging budget
    const log: Array<string> = []
    const rawBody = {
      async cancel(): Promise<void> {
        log.push("body-cancel")
      },
      getReader(): never {
        log.push("read")
        throw new Error("refused cobuild body must not be read")
      }
    }
    const readRefused = await handler({
      url: `https://cache.test/cobuild/${cobuildId}`,
      method: "POST",
      headers: new Headers({
        authorization: `Bearer ${readCredential}`,
        "content-type": "application/json"
      }),
      body: rawBody
    } as unknown as Request)
    expect(readRefused.status).toBe(403)
    expect(log).toEqual(["body-cancel"])
    expect(charges).toEqual([])
    expect(cobuildStore.leases.size).toBe(0)

    // Read token with GET also gets 403
    const readGet = await handler(cobuildRequest(`/cobuild/${cobuildId}`, undefined, { token: readCredential, method: "GET" }))
    expect(readGet.status).toBe(403)
    expect(charges).toEqual([])

    // Write token succeeds and charges the request budget
    const writeOk = await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerA }))
    expect(writeOk.status).toBe(200)
    await expect(writeOk.json()).resolves.toEqual({ state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds })
    expect(charges).toEqual([`${writeTokenHash}:request`])
  })

  it("answers 404 when cobuildStore is omitted and rejects malformed cobuildStore dependencies", async () => {
    const withoutCobuild = createHandler({
      actionCache: new MemoryActionCache(),
      contentStore: new MemoryContentStore(),
      readTokenHash,
      writeTokenHash
    })
    expect((await withoutCobuild(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerA }))).status).toBe(404)
    expect(
      (await withoutCobuild(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerA }, { token: readCredential }))).status
    ).toBe(403)

    expect(() =>
      createHandler({
        actionCache: new MemoryActionCache(),
        contentStore: new MemoryContentStore(),
        cobuildStore: { transition: "not-a-function" } as unknown as CobuildStore,
        readTokenHash,
        writeTokenHash
      })
    ).toThrow("cobuildStore.transition must be a data method")
  })

  it("validates path, method, content-type, body size, and strict JSON payload", async () => {
    const handler = createHandler({
      actionCache: new MemoryActionCache(),
      contentStore: new MemoryContentStore(),
      cobuildStore: new MemoryCobuildStore(),
      readTokenHash,
      writeTokenHash
    })

    expect((await handler(cobuildRequest("/cobuild/%zz", { op: "acquire", owner: ownerA }))).status).toBe(400)
    expect((await handler(cobuildRequest(`/cobuild/${"A".repeat(64)}`, { op: "acquire", owner: ownerA }))).status).toBe(400)
    expect((await handler(cobuildRequest("/cobuild/too-short", { op: "acquire", owner: ownerA }))).status).toBe(400)
    expect((await handler(cobuildRequest(`/cobuild/${cobuildId}/extra`, { op: "acquire", owner: ownerA }))).status).toBe(404)

    const wrongMethod = await handler(cobuildRequest(`/cobuild/${cobuildId}`, undefined, { method: "GET", contentType: null }))
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.get("allow")).toBe("POST")

    expect(
      (await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerA }, { contentType: "text/plain" }))).status
    ).toBe(415)

    const oversized = JSON.stringify({ op: "acquire", owner: ownerA }) + " ".repeat(maxCobuildBodyBytes)
    expect((await handler(cobuildRequest(`/cobuild/${cobuildId}`, oversized))).status).toBe(413)

    const invalidPayloads = [
      "{not json",
      "[]",
      JSON.stringify({ op: "acquire" }),
      JSON.stringify({ op: "acquire", owner: ownerA, extra: 1 }),
      `{"op":"acquire","op":"renew","owner":"${ownerA}"}`,
      JSON.stringify({ op: "delete", owner: ownerA }),
      JSON.stringify({ op: "acquire", owner: "A".repeat(32) }),
      JSON.stringify({ op: "acquire", owner: "a".repeat(31) }),
      JSON.stringify({ op: "acquire", owner: 123 })
    ]
    for (const body of invalidPayloads) {
      expect((await handler(cobuildRequest(`/cobuild/${cobuildId}`, body))).status).toBe(400)
    }
  })

  it("bounds simultaneous cobuild requests and rejects malformed store outcomes", async () => {
    let entered = 0
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const blockingStore: CobuildStore = {
      async transition() {
        entered += 1
        await gate
        return { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
      }
    }
    const handler = createHandler({
      actionCache: new MemoryActionCache(),
      contentStore: new MemoryContentStore(),
      cobuildStore: blockingStore,
      readTokenHash,
      writeTokenHash
    })
    const admitted = Array.from({ length: maxConcurrentCobuildRequests }, () =>
      handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerA }))
    )
    await vi.waitFor(() => expect(entered).toBe(maxConcurrentCobuildRequests))

    const overflow = await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerA }))
    expect(overflow.status).toBe(429)
    expect(overflow.headers.get("retry-after")).toBe("1")
    await expect(overflow.json()).resolves.toEqual({ error: "too many simultaneous cobuild requests" })
    release()
    expect((await Promise.all(admitted)).every((response) => response.status === 200)).toBe(true)

    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const badOutcomes: ReadonlyArray<unknown> = [
        null,
        { state: "owned" },
        Object.defineProperty({ retryAfterMs: 0 }, "state", {
          enumerable: true,
          get() {
            throw new Error("getter trap")
          }
        }),
        { state: "unknown", retryAfterMs: 0 },
        { state: "owned", retryAfterMs: -1 },
        { state: "owned", retryAfterMs: cobuildLeaseMilliseconds + 1 },
        { state: "owned", retryAfterMs: 1.5 }
      ]
      for (const bad of badOutcomes) {
        const broken = createHandler({
          actionCache: new MemoryActionCache(),
          contentStore: new MemoryContentStore(),
          cobuildStore: { transition: async () => bad as CobuildOutcome },
          readTokenHash,
          writeTokenHash
        })
        const response = await broken(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerA }))
        expect(response.status).toBe(503)
      }
      expect(String(errors.mock.calls[0]?.[0])).toContain("code=COBUILD_OUTCOME_INVALID")
      expect(String(errors.mock.calls[0]?.[0])).toContain("operation=cobuildStore.transition")
    } finally {
      errors.mockRestore()
    }
  })
})

describe("D1 cobuild store concurrency, server-clock expiry, stale generations, and cleanup", () => {
  let d1: TestDatabase
  let gate: ReturnType<typeof makeQueryGate>
  let store: CobuildStore

  beforeEach(async () => {
    gate = makeQueryGate()
    d1 = await makeTestDatabase({ beforeQuery: gate.beforeQuery })
    store = makeCobuildStore(d1.database)
  })

  afterEach(() => {
    d1.close()
  })

  const readRow = (id: string): StoredLeaseRow | undefined =>
    d1.sqlite
      .prepare("SELECT cobuild_id, status, owner, expires_at_ms, updated_at_ms FROM smithers_build_cobuild_lease WHERE cobuild_id = ?")
      .all(id)[0] as unknown as StoredLeaseRow | undefined

  const backdateExpiry = (id: string, expiresAtMs: number): void => {
    d1.sqlite
      .prepare("UPDATE smithers_build_cobuild_lease SET expires_at_ms = ? WHERE cobuild_id = ?")
      .run(expiresAtMs, id)
  }

  it("grants exactly one owner under concurrent acquisition and supports renewal and idempotent retries", async () => {
    gate.hold("INSERT INTO smithers_build_cobuild_lease")
    const first = store.transition(cobuildId, "acquire", ownerA)
    const second = store.transition(cobuildId, "acquire", ownerB)
    const third = store.transition(cobuildId, "acquire", ownerC)

    ;(await gate.waitFor("INSERT INTO smithers_build_cobuild_lease")).release()
    const firstOutcome = await first
    ;(await gate.waitFor("INSERT INTO smithers_build_cobuild_lease")).release()
    const secondOutcome = await second
    ;(await gate.waitFor("INSERT INTO smithers_build_cobuild_lease")).release()
    const thirdOutcome = await third

    expect(firstOutcome).toEqual({ state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds })
    expect(secondOutcome.state).toBe("busy")
    expect(secondOutcome.retryAfterMs).toBeGreaterThanOrEqual(1)
    expect(secondOutcome.retryAfterMs).toBeLessThanOrEqual(cobuildBusyRetryMaxMilliseconds)
    expect(thirdOutcome.state).toBe("busy")

    const initialRow = readRow(cobuildId)!
    expect(initialRow.status).toBe("leased")
    expect(initialRow.owner).toBe(ownerA)
    expect(initialRow.expires_at_ms - initialRow.updated_at_ms).toBe(cobuildLeaseMilliseconds)

    // Idempotent acquire retry by active owner succeeds
    expect(await store.transition(cobuildId, "acquire", ownerA)).toEqual({
      state: "owned",
      retryAfterMs: cobuildRenewIntervalMilliseconds
    })

    // Non-owner renew/finish/fail all return lost without altering active lease
    expect(await store.transition(cobuildId, "renew", ownerB)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "finish", ownerB)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "fail", ownerB)).toEqual({ state: "lost", retryAfterMs: 0 })

    // Active owner renews cleanly and extends lease
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(await store.transition(cobuildId, "renew", ownerA)).toEqual({
      state: "owned",
      retryAfterMs: cobuildRenewIntervalMilliseconds
    })
    const renewedRow = readRow(cobuildId)!
    expect(renewedRow.expires_at_ms).toBeGreaterThanOrEqual(initialRow.expires_at_ms)

    // Active owner finishes; retry is idempotent; waiters observe finished; renew/fail return lost
    expect(await store.transition(cobuildId, "finish", ownerA)).toEqual({ state: "finished", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "finish", ownerA)).toEqual({ state: "finished", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "acquire", ownerB)).toEqual({ state: "finished", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "renew", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "fail", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "finish", ownerB)).toEqual({ state: "lost", retryAfterMs: 0 })

    const finishedRow = readRow(cobuildId)!
    expect(finishedRow.status).toBe("finished")
    expect(finishedRow.expires_at_ms - finishedRow.updated_at_ms).toBe(cobuildTerminalTtlMilliseconds)
  })

  it("rejects stale generations after expiry and after takeover so stale owners never finish or fail", async () => {
    expect(await store.transition(cobuildId, "acquire", ownerA)).toEqual({
      state: "owned",
      retryAfterMs: cobuildRenewIntervalMilliseconds
    })

    // Expire ownerA's lease on the server clock
    backdateExpiry(cobuildId, Date.now() - 1_000)

    // Before anyone else takes over, stale ownerA cannot renew, finish, fail, or re-acquire with same owner
    expect(await store.transition(cobuildId, "renew", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "finish", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "fail", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "acquire", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(readRow(cobuildId)?.status).toBe("leased")

    // Two fresh owners race to take over the expired lease: exactly one wins
    gate.hold("INSERT INTO smithers_build_cobuild_lease")
    const takeoverB = store.transition(cobuildId, "acquire", ownerB)
    const takeoverC = store.transition(cobuildId, "acquire", ownerC)
    ;(await gate.waitFor("INSERT INTO smithers_build_cobuild_lease")).release()
    const outcomeB = await takeoverB
    ;(await gate.waitFor("INSERT INTO smithers_build_cobuild_lease")).release()
    const outcomeC = await takeoverC

    expect(outcomeB).toEqual({ state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds })
    expect(outcomeC.state).toBe("busy")

    // Stale ownerA still cannot finish, fail, or renew ownerB's lease
    expect(await store.transition(cobuildId, "finish", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "fail", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "renew", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(readRow(cobuildId)?.owner).toBe(ownerB)
    expect(readRow(cobuildId)?.status).toBe("leased")

    // ownerB finishes; stale ownerA attempting finish or fail still gets lost
    expect(await store.transition(cobuildId, "finish", ownerB)).toEqual({ state: "finished", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "finish", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "fail", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(readRow(cobuildId)?.status).toBe("finished")
    expect(readRow(cobuildId)?.owner).toBe(ownerB)
  })

  it("shares attempt-specific failed state without touching /ac and allows fresh attempt and expired terminal reclaim", async () => {
    const actionCache = makeActionCache(d1.database)
    const handler = createHandler({
      actionCache,
      contentStore: new MemoryContentStore(),
      cobuildStore: store,
      readTokenHash,
      writeTokenHash
    })

    expect(
      await (await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerA }))).json()
    ).toEqual({ state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds })
    expect(
      await (await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "fail", owner: ownerA }))).json()
    ).toEqual({ state: "failed", retryAfterMs: 0 })
    // Idempotent fail retry
    expect(
      await (await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "fail", owner: ownerA }))).json()
    ).toEqual({ state: "failed", retryAfterMs: 0 })
    // Waiter in same attempt sees failed
    expect(
      await (await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerB }))).json()
    ).toEqual({ state: "failed", retryAfterMs: 0 })
    // Failed cobuild never writes to /ac
    expect(await actionCache.get("target-a")).toBeNull()

    // Fresh attempt context gets a distinct cobuild id and acquires cleanly
    expect(
      await (await handler(cobuildRequest(`/cobuild/${secondCobuildId}`, { op: "acquire", owner: ownerB }))).json()
    ).toEqual({ state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds })

    // Once terminal row expires, a fresh owner can reclaim it; stale owner gets lost
    backdateExpiry(cobuildId, Date.now() - 1_000)
    expect(await store.transition(cobuildId, "acquire", ownerA)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await store.transition(cobuildId, "acquire", ownerC)).toEqual({
      state: "owned",
      retryAfterMs: cobuildRenewIntervalMilliseconds
    })
  })

  it("keeps immutable /ac first-valid-result-wins when a stale owner finishes late", async () => {
    const actionCache = makeActionCache(d1.database)
    const handler = createHandler({
      actionCache,
      contentStore: new MemoryContentStore(),
      cobuildStore: store,
      readTokenHash,
      writeTokenHash
    })
    const key = "target-immutable-key"

    // ownerA acquires, expires, ownerB takes over and publishes valid result + finishes
    expect((await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerA }))).status).toBe(200)
    backdateExpiry(cobuildId, Date.now() - 1_000)
    expect(
      await (await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "acquire", owner: ownerB }))).json()
    ).toEqual({ state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds })

    const publishB = await handler(new Request(`https://cache.test/ac/${key}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${writeCredential}`, "content-type": "application/json" },
      body: JSON.stringify({ keyDigest: key, result: { winner: "ownerB" } })
    }))
    expect(publishB.status).toBe(201)
    expect(
      await (await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "finish", owner: ownerB }))).json()
    ).toEqual({ state: "finished", retryAfterMs: 0 })

    // Stale ownerA arrives late with a divergent result: /ac refuses with 409 and cobuild finish returns lost
    const publishStale = await handler(new Request(`https://cache.test/ac/${key}`, {
      method: "PUT",
      headers: { authorization: `Bearer ${writeCredential}`, "content-type": "application/json" },
      body: JSON.stringify({ keyDigest: key, result: { winner: "staleOwnerA" } })
    }))
    expect(publishStale.status).toBe(409)
    expect(
      await (await handler(cobuildRequest(`/cobuild/${cobuildId}`, { op: "finish", owner: ownerA }))).json()
    ).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(await actionCache.get(key)).toBe(JSON.stringify({ keyDigest: key, result: { winner: "ownerB" } }))
  })

  it("runs bounded inline cleanup on acquire without deleting active, recent-expired, or target rows", async () => {
    const now = Date.now()
    const insert = d1.sqlite.prepare(
      `INSERT INTO smithers_build_cobuild_lease (cobuild_id, status, owner, expires_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?)`
    )
    const oldCount = cobuildCleanupBatchRows + 5
    for (let index = 0; index < oldCount; index += 1) {
      insert.run(
        index.toString(16).padStart(64, "0"),
        "finished",
        ownerA,
        now - cobuildCleanupGraceMilliseconds - 5_000 - index,
        now - 4_000_000
      )
    }
    const recentExpiredId = `e${"0".repeat(63)}`
    const activeId = `f${"0".repeat(63)}`
    insert.run(recentExpiredId, "leased", ownerA, now - 1_000, now - 31_000)
    insert.run(activeId, "leased", ownerA, now + 25_000, now - 5_000)

    expect(await store.transition(cobuildId, "acquire", ownerB)).toEqual({
      state: "owned",
      retryAfterMs: cobuildRenewIntervalMilliseconds
    })

    const totalRows = (d1.sqlite.prepare("SELECT count(*) AS count FROM smithers_build_cobuild_lease").get() as {
      readonly count: number
    }).count
    // Removed exactly one bounded batch (`cobuildCleanupBatchRows`) of old rows,
    // kept remaining 5 old rows + recentExpiredId + activeId + newly acquired cobuildId.
    expect(totalRows).toBe(oldCount - cobuildCleanupBatchRows + 3)
    expect(readRow(recentExpiredId)).toBeDefined()
    expect(readRow(activeId)).toBeDefined()
    expect(readRow(cobuildId)?.owner).toBe(ownerB)

    // Waiter polls (busy, finished, failed) and expired same-owner retries run
    // one read-only SELECT with zero writes and zero cleanup statements.
    gate.ran.length = 0
    expect((await store.transition(cobuildId, "acquire", ownerA)).state).toBe("busy")
    expect(gate.ran).toHaveLength(1)
    expect(gate.ran[0]).toContain("SELECT")
    expect(gate.ran[0]).not.toContain("INSERT")
    expect(gate.ran[0]).not.toContain("DELETE")

    // Active same-owner acquire retry renews without running inline cleanup.
    gate.ran.length = 0
    expect(await store.transition(cobuildId, "acquire", ownerB)).toEqual({
      state: "owned",
      retryAfterMs: cobuildRenewIntervalMilliseconds
    })
    expect(gate.ran.some((query) => query.includes("DELETE"))).toBe(false)

    // Terminal observations and expired same-owner retries are also 1-query reads.
    expect(await store.transition(cobuildId, "finish", ownerB)).toEqual({ state: "finished", retryAfterMs: 0 })
    gate.ran.length = 0
    expect(await store.transition(cobuildId, "acquire", ownerA)).toEqual({ state: "finished", retryAfterMs: 0 })
    expect(gate.ran).toHaveLength(1)
    expect(gate.ran[0]).not.toContain("INSERT")
    expect(gate.ran[0]).not.toContain("DELETE")

    backdateExpiry(cobuildId, Date.now() - 1_000)
    gate.ran.length = 0
    expect(await store.transition(cobuildId, "acquire", ownerB)).toEqual({ state: "lost", retryAfterMs: 0 })
    expect(gate.ran).toHaveLength(1)
    expect(gate.ran[0]).not.toContain("INSERT")
    expect(gate.ran[0]).not.toContain("DELETE")
  })

  it("retries when a row vanishes or expires between upsert and classification, and refuses corrupt or repeatedly lost rows", async () => {
    // 1. Row disappears between conflicting upsert and read -> retries and acquires
    await store.transition(cobuildId, "acquire", ownerA)
    gate.hold("AS now_ms\n      FROM smithers_build_cobuild_lease")
    const racing = store.transition(cobuildId, "acquire", ownerB)
    const parkedRead = await gate.waitFor("AS now_ms\n      FROM smithers_build_cobuild_lease")
    d1.sqlite.prepare("DELETE FROM smithers_build_cobuild_lease WHERE cobuild_id = ?").run(cobuildId)
    parkedRead.release()
    await expect(racing).resolves.toEqual({ state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds })

    // 2. Row expires between conflicting upsert and read -> retries and acquires
    gate.hold("AS now_ms\n      FROM smithers_build_cobuild_lease")
    const racingExpire = store.transition(cobuildId, "acquire", ownerC)
    const parkedExpire = await gate.waitFor("AS now_ms\n      FROM smithers_build_cobuild_lease")
    backdateExpiry(cobuildId, Date.now() - 1_000)
    parkedExpire.release()
    await expect(racingExpire).resolves.toEqual({ state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds })

    // 3. Same-owner active row appears between failed upsert and read -> retries and acquires
    let upsertCalls = 0
    const reappearing = makeCobuildStore({
      prepare: (query: string) => ({
        bind: () => ({
          all: async () => ({ results: [] }),
          first: async () => {
            if (query.includes("INSERT INTO")) {
              upsertCalls += 1
              return upsertCalls === 1 ? null : { status: "leased" }
            }
            return { status: "leased", owner: ownerA, expires_at_ms: 20_000, now_ms: 10_000 }
          }
        })
      })
    } as unknown as D1Database)
    await expect(reappearing.transition(cobuildId, "acquire", ownerA)).resolves.toEqual({
      state: "owned",
      retryAfterMs: cobuildRenewIntervalMilliseconds
    })
    expect(upsertCalls).toBe(2)

    // 4. Corrupt D1 row raises D1_COBUILD_ROW_INVALID
    const corruptRows: ReadonlyArray<Record<string, unknown>> = [
      { status: "bogus", owner: ownerA, expires_at_ms: 20_000, now_ms: 10_000 },
      { status: "leased", owner: "bad", expires_at_ms: 20_000, now_ms: 10_000 },
      { status: "leased", owner: ownerA, expires_at_ms: -1, now_ms: 10_000 },
      { status: "leased", owner: ownerA, expires_at_ms: 20_000, now_ms: "bad" }
    ]
    for (const bad of corruptRows) {
      const corrupt = makeCobuildStore({
        prepare: (query: string) => ({
          bind: () => ({
            all: async () => ({ results: [] }),
            first: async () => (query.includes("INSERT INTO") ? null : bad)
          })
        })
      } as unknown as D1Database)
      await expect(corrupt.transition(cobuildId, "acquire", ownerB)).rejects.toThrow("invalid cobuild row")
    }

    // 5. Repeatedly disappearing row exhausts retry budget and raises D1_COBUILD_TRANSITION_LOST
    let lostAttempts = 0
    const disappearing = makeCobuildStore({
      prepare: (query: string) => ({
        bind: () => ({
          all: async () => ({ results: [] }),
          first: async () => {
            if (query.includes("INSERT INTO")) lostAttempts += 1
            return null
          }
        })
      })
    } as unknown as D1Database)
    await expect(disappearing.transition(cobuildId, "acquire", ownerA)).rejects.toThrow("lost its row repeatedly")
    expect(lostAttempts).toBe(3)
  })
})

describe("stale-owner fencing of participating PUT /ac publications", () => {
  let d1: TestDatabase
  let gate: ReturnType<typeof makeQueryGate>
  let store: CobuildStore
  let handler: ReturnType<typeof createHandler>

  const key = "fenced-target-key"
  const fencedInsert = "SELECT ?, ?, ?, ?, ?, ?"
  const owned = { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
  const leaseLost = {
    code: "COBUILD_LEASE_LOST",
    error: "this cobuild owner does not hold the lease, so its result was not published"
  }

  beforeEach(async () => {
    gate = makeQueryGate()
    d1 = await makeTestDatabase({ beforeQuery: gate.beforeQuery })
    store = makeCobuildStore(d1.database)
    handler = createHandler({
      actionCache: makeActionCache(d1.database),
      contentStore: new MemoryContentStore(),
      cobuildStore: store,
      readTokenHash,
      writeTokenHash
    })
  })

  afterEach(() => {
    d1.close()
  })

  const publish = (
    winner: string,
    fence: { readonly id?: string; readonly owner?: string } = {},
    target: string = key
  ): Request => {
    const headers = new Headers({ authorization: `Bearer ${writeCredential}`, "content-type": "application/json" })
    if (fence.id !== undefined) headers.set("smithers-cobuild-id", fence.id)
    if (fence.owner !== undefined) headers.set("smithers-cobuild-owner", fence.owner)
    return new Request(`https://cache.test/ac/${target}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ keyDigest: target, result: { winner } })
    })
  }

  const acquire = async (id: string, owner: string): Promise<unknown> =>
    (await handler(cobuildRequest(`/cobuild/${id}`, { op: "acquire", owner }))).json()

  const expire = (id: string): void => {
    d1.sqlite
      .prepare("UPDATE smithers_build_cobuild_lease SET expires_at_ms = ? WHERE cobuild_id = ?")
      .run(Date.now() - 1_000, id)
  }

  const storedWinner = (target: string = key): string | undefined => {
    const row = d1.sqlite
      .prepare("SELECT entry_json FROM smithers_build_cache_entry WHERE key_digest = ?")
      .all(target)[0] as { readonly entry_json: string } | undefined
    return row === undefined
      ? undefined
      : (JSON.parse(row.entry_json) as { readonly result: { readonly winner: string } }).result.winner
  }

  const accessCount = (): number =>
    (d1.sqlite
      .prepare("SELECT access_count FROM smithers_build_cache_entry WHERE key_digest = ?")
      .all(key)[0] as { readonly access_count: number }).access_count

  const fencedPublication = {
    body: "{}",
    resultJson: "{}",
    createdAtMs: null,
    recordedRunId: null,
    recordedEventSeq: null,
    cobuildFence: { cobuildId, owner: ownerA }
  }

  it("publishes for the current owner in one statement and leaves unfenced publication unchanged", async () => {
    expect(await acquire(cobuildId, ownerA)).toEqual(owned)
    gate.ran.length = 0
    const published = await handler(publish("ownerA", { id: cobuildId, owner: ownerA }))
    expect(published.status).toBe(201)
    await expect(published.json()).resolves.toEqual({ keyDigest: key })
    // One D1 statement: the ownership check is the insert's own predicate.
    expect(gate.ran).toHaveLength(1)
    expect(gate.ran[0]).toContain(fencedInsert)
    expect(gate.ran[0]).toContain("smithers_build_cobuild_lease")
    expect(storedWinner()).toBe("ownerA")
    // A publication without the headers needs no lease and never reads the lease table.
    gate.ran.length = 0
    expect((await handler(publish("anyone", {}, "unfenced-key"))).status).toBe(201)
    expect(gate.ran).toHaveLength(1)
    expect(gate.ran[0]).not.toContain("smithers_build_cobuild_lease")
    expect(storedWinner("unfenced-key")).toBe("anyone")
  })

  it("refuses partial or malformed fence headers with 400 before reading the body or touching D1", async () => {
    expect(await acquire(cobuildId, ownerA)).toEqual(owned)
    gate.ran.length = 0
    const together = { error: "Smithers-Cobuild-Id and Smithers-Cobuild-Owner must be supplied together" }
    const badId = { error: "Smithers-Cobuild-Id must be 64 lowercase hex characters" }
    const badOwner = { error: "Smithers-Cobuild-Owner must be 32 lowercase hex characters" }
    const cases: ReadonlyArray<readonly [{ readonly id?: string; readonly owner?: string }, unknown]> = [
      [{ id: cobuildId }, together],
      [{ owner: ownerA }, together],
      [{ id: cobuildId.toUpperCase(), owner: ownerA }, badId],
      [{ id: cobuildId.slice(1), owner: ownerA }, badId],
      [{ id: "", owner: ownerA }, badId],
      [{ id: `${cobuildId}, ${cobuildId}`, owner: ownerA }, badId],
      [{ id: cobuildId, owner: ownerA.toUpperCase() }, badOwner],
      [{ id: cobuildId, owner: cobuildId }, badOwner],
      [{ id: cobuildId, owner: "" }, badOwner]
    ]
    for (const [fence, expected] of cases) {
      const response = await handler(publish("ownerA", fence))
      expect(response.status).toBe(400)
      await expect(response.json()).resolves.toEqual(expected)
    }
    expect(gate.ran).toEqual([])
    expect(storedWinner()).toBeUndefined()
  })

  it("answers 412 and stores nothing for an owner that never acquired, expired, or went terminal", async () => {
    const refused = async (owner: string, id: string = cobuildId): Promise<void> => {
      const response = await handler(publish("stale", { id, owner }))
      expect(response.status).toBe(412)
      await expect(response.json()).resolves.toEqual(leaseLost)
      expect(storedWinner()).toBeUndefined()
    }
    // No lease row at all.
    await refused(ownerA)
    // Held by another generation.
    expect(await acquire(cobuildId, ownerA)).toEqual(owned)
    await refused(ownerB)
    // The right owner under a different cobuild id.
    await refused(ownerA, secondCobuildId)
    // Expired on the server clock, with no takeover.
    expire(cobuildId)
    await refused(ownerA)
    // Terminal: finished and failed owners no longer hold a lease.
    expect(await acquire(cobuildId, ownerB)).toEqual(owned)
    expect(await store.transition(cobuildId, "finish", ownerB)).toEqual({ state: "finished", retryAfterMs: 0 })
    await refused(ownerB)
    expect(await acquire(secondCobuildId, ownerC)).toEqual(owned)
    expect(await store.transition(secondCobuildId, "fail", ownerC)).toEqual({ state: "failed", retryAfterMs: 0 })
    await refused(ownerC, secondCobuildId)
  })

  it("fences the stale owner after takeover so only the new generation publishes", async () => {
    expect(await acquire(cobuildId, ownerA)).toEqual(owned)
    expire(cobuildId)
    expect(await acquire(cobuildId, ownerB)).toEqual(owned)

    // The paused owner finishes computing first: it must not win the key.
    const early = await handler(publish("staleOwnerA", { id: cobuildId, owner: ownerA }))
    expect(early.status).toBe(412)
    expect(storedWinner()).toBeUndefined()

    expect((await handler(publish("ownerB", { id: cobuildId, owner: ownerB }))).status).toBe(201)
    // Late and divergent: still a lost lease, not a hermeticity conflict.
    const late = await handler(publish("staleOwnerA", { id: cobuildId, owner: ownerA }))
    expect(late.status).toBe(412)
    await expect(late.json()).resolves.toEqual(leaseLost)
    expect(storedWinner()).toBe("ownerB")
  })

  it("checks ownership in the statement that writes, so a takeover during the request is not a TOCTOU", async () => {
    expect(await acquire(cobuildId, ownerA)).toEqual(owned)
    gate.hold(fencedInsert)
    const racing = handler(publish("staleOwnerA", { id: cobuildId, owner: ownerA }))
    const parked = await gate.waitFor(fencedInsert)
    // The request validated and bound its values while ownerA held the lease.
    // The lease then expires and ownerB takes over before the insert runs.
    expire(cobuildId)
    expect(await acquire(cobuildId, ownerB)).toEqual(owned)
    parked.release()
    expect((await racing).status).toBe(412)
    expect(storedWinner()).toBeUndefined()
    expect((await handler(publish("ownerB", { id: cobuildId, owner: ownerB }))).status).toBe(201)
    expect(storedWinner()).toBe("ownerB")
  })

  it("classifies an existing entry only for the current owner", async () => {
    expect((await handler(publish("first"))).status).toBe(201)
    expect(await acquire(cobuildId, ownerA)).toEqual(owned)
    const before = accessCount()

    expect((await handler(publish("first", { id: cobuildId, owner: ownerA }))).status).toBe(200)
    expect((await handler(publish("different", { id: cobuildId, owner: ownerA }))).status).toBe(409)
    expect(accessCount()).toBe(before + 2)

    // A stale owner learns nothing about the stored row and does not refresh it.
    expire(cobuildId)
    expect((await handler(publish("first", { id: cobuildId, owner: ownerA }))).status).toBe(412)
    expect((await handler(publish("different", { id: cobuildId, owner: ownerA }))).status).toBe(412)
    expect(accessCount()).toBe(before + 2)
    expect(storedWinner()).toBe("first")
  })

  it("answers 412 when the lease is lost between the conflicting insert and classification", async () => {
    expect((await handler(publish("first"))).status).toBe(201)
    expect(await acquire(cobuildId, ownerA)).toEqual(owned)
    gate.hold("UPDATE smithers_build_cache_entry")
    const racing = handler(publish("first", { id: cobuildId, owner: ownerA }))
    const parked = await gate.waitFor("UPDATE smithers_build_cache_entry")
    expire(cobuildId)
    parked.release()
    expect((await racing).status).toBe(412)
    expect(storedWinner()).toBe("first")
  })

  it("retries a fenced publication whose conflicting entry is evicted, and gives up after three losses", async () => {
    expect((await handler(publish("first"))).status).toBe(201)
    expect(await acquire(cobuildId, ownerA)).toEqual(owned)
    gate.hold("UPDATE smithers_build_cache_entry")
    const racing = handler(publish("ownerA", { id: cobuildId, owner: ownerA }))
    const parked = await gate.waitFor("UPDATE smithers_build_cache_entry")
    d1.sqlite.prepare("DELETE FROM smithers_build_cache_entry WHERE key_digest = ?").run(key)
    parked.release()
    expect((await racing).status).toBe(201)
    expect(storedWinner()).toBe("ownerA")

    // A store that keeps reporting a held lease but neither inserts nor finds
    // the row is the only way the fenced retry loop can exhaust.
    let inserts = 0
    const disappearing = makeActionCache({
      prepare: (query: string) => ({
        bind: () => ({
          first: async () => {
            if (query.includes("INSERT INTO")) inserts += 1
            return query.includes("AS held") ? { held: 1 } : null
          }
        })
      })
    } as unknown as D1Database)
    await expect(disappearing.put(key, fencedPublication)).rejects.toThrow(
      "action-cache publication lost its row repeatedly"
    )
    expect(inserts).toBe(3)

    // D1 answering nothing for the ownership probe is a lost lease, not a hold.
    const silent = makeActionCache({
      prepare: () => ({ bind: () => ({ first: async () => null }) })
    } as unknown as D1Database)
    await expect(silent.put(key, fencedPublication)).resolves.toBe("fenced")
  })

  it("answers 412 without a coordinator and refuses a fenced outcome for an unfenced publication", async () => {
    const leases = new MemoryCobuildStore()
    const actionCache = new MemoryActionCache(leases)
    const uncoordinated = createHandler({
      actionCache,
      contentStore: new MemoryContentStore(),
      readTokenHash,
      writeTokenHash
    })
    const response = await uncoordinated(publish("ownerA", { id: cobuildId, owner: ownerA }))
    expect(response.status).toBe(412)
    await expect(response.json()).resolves.toEqual(leaseLost)
    expect(actionCache.entries.size).toBe(0)

    // The fence travels to the store only on a participating publication.
    const coordinated = createHandler({
      actionCache,
      contentStore: new MemoryContentStore(),
      cobuildStore: leases,
      readTokenHash,
      writeTokenHash
    })
    expect((await coordinated(publish("ownerA", { id: cobuildId, owner: ownerA }))).status).toBe(412)
    await leases.transition(cobuildId, "acquire", ownerA)
    expect((await coordinated(publish("ownerA", { id: cobuildId, owner: ownerA }))).status).toBe(201)
    expect(actionCache.entries.get(key)?.cobuildFence).toEqual({ cobuildId, owner: ownerA })
    expect((await coordinated(publish("other", {}, "plain-key"))).status).toBe(201)
    expect(Object.hasOwn(actionCache.entries.get("plain-key")!, "cobuildFence")).toBe(false)

    // The read credential still cannot publish, fenced or not.
    const readerPublish = publish("reader", { id: cobuildId, owner: ownerA }, "reader-key")
    readerPublish.headers.set("authorization", `Bearer ${readCredential}`)
    expect((await coordinated(readerPublish)).status).toBe(403)
    expect(actionCache.entries.has("reader-key")).toBe(false)

    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
    try {
      const lying = createHandler({
        actionCache: { get: async () => null, put: async () => "fenced", delete: async () => false },
        contentStore: new MemoryContentStore(),
        cobuildStore: leases,
        readTokenHash,
        writeTokenHash
      })
      // An invalid store outcome is a storage failure, never a lost lease.
      expect((await lying(publish("anyone", {}, "lying-key"))).status).toBe(503)
    } finally {
      errors.mockRestore()
    }
  })
})
