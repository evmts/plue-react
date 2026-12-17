import {
  type ActionCache,
  type ActionCachePublication,
  cobuildBusyRetryMaxMilliseconds,
  cobuildLeaseMilliseconds,
  type CobuildOperation,
  type CobuildOutcome,
  cobuildRenewIntervalMilliseconds,
  type CobuildStore,
  cobuildTerminalTtlMilliseconds,
  type ContentStore,
  type DeleteFence
} from "../protocol.ts"

export class MemoryActionCache implements ActionCache {
  readonly entries = new Map<string, ActionCachePublication>()
  private readonly cobuild: MemoryCobuildStore | undefined

  /** `cobuild` is the lease table a fenced publication is checked against. */
  constructor(cobuild?: MemoryCobuildStore) {
    this.cobuild = cobuild
  }

  async get(key: string): Promise<string | null> {
    return this.entries.get(key)?.body ?? null
  }

  async put(
    key: string,
    publication: ActionCachePublication
  ): Promise<"conflict" | "fenced" | "identical" | "inserted"> {
    const fence = publication.cobuildFence
    if (fence !== undefined && this.cobuild?.holds(fence.cobuildId, fence.owner) !== true) return "fenced"
    const stored = this.entries.get(key)
    if (stored === undefined) {
      this.entries.set(key, publication)
      return "inserted"
    }
    return stored.resultJson === publication.resultJson ? "identical" : "conflict"
  }

  async delete(key: string, fence: DeleteFence | null): Promise<boolean> {
    const stored = this.entries.get(key)
    if (stored === undefined) return false
    if (
      fence !== null &&
      (stored.recordedRunId !== fence.runId || stored.recordedEventSeq !== fence.eventSeq)
    ) {
      return false
    }
    return this.entries.delete(key)
  }
}

export class MemoryContentStore implements ContentStore {
  readonly objects = new Map<string, Uint8Array<ArrayBuffer>>()
  presentCalls = 0

  async get(digest: string): Promise<{ readonly body: BodyInit } | null> {
    const bytes = this.objects.get(digest)
    return bytes === undefined ? null : { body: bytes }
  }

  async has(digest: string): Promise<boolean> {
    return this.objects.has(digest)
  }

  async put(
    digest: string,
    bytes: Uint8Array<ArrayBuffer>
  ): Promise<"inserted" | "present"> {
    if (this.objects.has(digest)) return "present"
    this.objects.set(digest, new Uint8Array(bytes))
    return "inserted"
  }

  async presentDigests(digests: ReadonlyArray<string>): Promise<ReadonlySet<string>> {
    this.presentCalls += 1
    return new Set(digests.filter((digest) => this.objects.has(digest)))
  }
}

export interface MemoryCobuildRow {
  readonly status: "leased" | "finished" | "failed"
  readonly owner: string
  readonly expiresAtMs: number
  readonly updatedAtMs: number
}

export class MemoryCobuildStore implements CobuildStore {
  readonly leases = new Map<string, MemoryCobuildRow>()
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  /** Whether `owner` holds an unexpired `leased` row, as a fenced publication requires. */
  holds(cobuildId: string, owner: string): boolean {
    const lease = this.leases.get(cobuildId)
    return lease !== undefined && lease.status === "leased" && lease.owner === owner && lease.expiresAtMs > this.now()
  }

  async transition(cobuildId: string, op: CobuildOperation, owner: string): Promise<CobuildOutcome> {
    const currentMs = this.now()
    const existing = this.leases.get(cobuildId)
    if (op === "acquire") {
      if (existing === undefined) {
        this.leases.set(cobuildId, {
          status: "leased",
          owner,
          expiresAtMs: currentMs + cobuildLeaseMilliseconds,
          updatedAtMs: currentMs
        })
        return { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
      }
      if (existing.expiresAtMs <= currentMs) {
        if (existing.owner === owner) return { state: "lost", retryAfterMs: 0 }
        this.leases.set(cobuildId, {
          status: "leased",
          owner,
          expiresAtMs: currentMs + cobuildLeaseMilliseconds,
          updatedAtMs: currentMs
        })
        return { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
      }
      if (existing.status === "finished") return { state: "finished", retryAfterMs: 0 }
      if (existing.status === "failed") return { state: "failed", retryAfterMs: 0 }
      if (existing.owner === owner) {
        this.leases.set(cobuildId, {
          status: "leased",
          owner,
          expiresAtMs: currentMs + cobuildLeaseMilliseconds,
          updatedAtMs: currentMs
        })
        return { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
      }
      return {
        state: "busy",
        retryAfterMs: Math.max(1, Math.min(existing.expiresAtMs - currentMs, cobuildBusyRetryMaxMilliseconds))
      }
    }
    if (op === "renew") {
      if (existing !== undefined && existing.status === "leased" && existing.owner === owner && existing.expiresAtMs > currentMs) {
        this.leases.set(cobuildId, {
          status: "leased",
          owner,
          expiresAtMs: currentMs + cobuildLeaseMilliseconds,
          updatedAtMs: currentMs
        })
        return { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
      }
      return { state: "lost", retryAfterMs: 0 }
    }
    const terminalStatus = op === "finish" ? "finished" : "failed"
    if (existing !== undefined && existing.status === "leased" && existing.owner === owner && existing.expiresAtMs > currentMs) {
      this.leases.set(cobuildId, {
        status: terminalStatus,
        owner,
        expiresAtMs: currentMs + cobuildTerminalTtlMilliseconds,
        updatedAtMs: currentMs
      })
      return { state: terminalStatus, retryAfterMs: 0 }
    }
    if (existing !== undefined && existing.status === terminalStatus && existing.owner === owner && existing.expiresAtMs > currentMs) {
      return { state: terminalStatus, retryAfterMs: 0 }
    }
    return { state: "lost", retryAfterMs: 0 }
  }
}
