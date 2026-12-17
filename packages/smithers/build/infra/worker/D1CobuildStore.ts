/**
 * D1 adapter for distributed cobuild leases.
 *
 * @since 0.1.0
 */

import type { D1Database } from "@cloudflare/workers-types"
import { CacheFailure } from "./cache-failure.ts"
import {
  cobuildBusyRetryMaxMilliseconds,
  cobuildCleanupBatchRows,
  cobuildCleanupGraceMilliseconds,
  cobuildLeaseMilliseconds,
  type CobuildOperation,
  type CobuildOutcome,
  cobuildRenewIntervalMilliseconds,
  type CobuildStore,
  cobuildTerminalTtlMilliseconds
} from "./protocol.ts"

interface StatusRow {
  readonly status: string
}

interface LeaseRow {
  readonly status: unknown
  readonly owner: unknown
  readonly expires_at_ms: unknown
  readonly now_ms: unknown
}

type StoredStatus = "leased" | "finished" | "failed"

interface ValidLeaseRow {
  readonly status: StoredStatus
  readonly owner: string
  readonly expires_at_ms: number
  readonly now_ms: number
}

const maxTransitionAttempts = 3
const ownerHex = /^[0-9a-f]{32}$/
const serverNowMs = "CAST(round(unixepoch('now', 'subsec') * 1000) AS INTEGER)"

/**
 * SQL predicate that holds while one owner generation holds an unexpired
 * `leased` row on SQLite's server clock. Binds `cobuild_id`, then `owner`.
 *
 * The action cache embeds it in its conditional insert, so a participating
 * publication and the ownership check are one atomic statement: an owner that
 * expired, was taken over, or already went terminal writes nothing.
 *
 * @category storage
 * @since 0.1.0
 */
export const heldCobuildLeaseSql = `EXISTS (
        SELECT 1 FROM smithers_build_cobuild_lease
        WHERE cobuild_id = ?
          AND status = 'leased'
          AND owner = ?
          AND expires_at_ms > ${serverNowMs}
      )`

const clampBusyRetry = (remainingMs: number): number =>
  Math.max(1, Math.min(remainingMs, cobuildBusyRetryMaxMilliseconds))

const isSafeTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0

const validateLeaseRow = (row: LeaseRow): ValidLeaseRow => {
  if (
    (row.status !== "leased" && row.status !== "finished" && row.status !== "failed") ||
    typeof row.owner !== "string" ||
    !ownerHex.test(row.owner) ||
    !isSafeTimestamp(row.expires_at_ms) ||
    !isSafeTimestamp(row.now_ms)
  ) {
    throw new CacheFailure("D1_COBUILD_ROW_INVALID", "cobuildStore.transition", "D1 returned an invalid cobuild row")
  }
  return {
    status: row.status,
    owner: row.owner,
    expires_at_ms: row.expires_at_ms,
    now_ms: row.now_ms
  }
}

/**
 * Removes at most one bounded batch of rows expired past the cleanup grace
 * window, excluding the key currently being acquired.
 *
 * Uses the covering `(expires_at_ms, cobuild_id)` index to pick integer rowids
 * directly and omits `RETURNING` because callers discard deleted keys.
 */
const pruneExpiredBatch = async (database: D1Database, cobuildId: string): Promise<void> => {
  await database
    .prepare(
      `DELETE FROM smithers_build_cobuild_lease
      WHERE rowid IN (
        SELECT rowid FROM smithers_build_cobuild_lease
        WHERE expires_at_ms <= ${serverNowMs} - ?
          AND cobuild_id <> ?
        ORDER BY expires_at_ms
        LIMIT ?
      )`
    )
    .bind(cobuildCleanupGraceMilliseconds, cobuildId, cobuildCleanupBatchRows)
    .all()
}

const tryAcquire = (database: D1Database, cobuildId: string, owner: string): Promise<StatusRow | null> =>
  database
    .prepare(
      `WITH clock AS (
        SELECT ${serverNowMs} AS now_ms
      )
      INSERT INTO smithers_build_cobuild_lease (
        cobuild_id,
        status,
        owner,
        expires_at_ms,
        updated_at_ms
      )
      SELECT ?, 'leased', ?, clock.now_ms + ?, clock.now_ms
      FROM clock
      WHERE true
      ON CONFLICT (cobuild_id) DO UPDATE SET
        status = 'leased',
        owner = excluded.owner,
        expires_at_ms = excluded.expires_at_ms,
        updated_at_ms = excluded.updated_at_ms
      WHERE (
        smithers_build_cobuild_lease.status = 'leased'
        AND smithers_build_cobuild_lease.owner = excluded.owner
        AND smithers_build_cobuild_lease.expires_at_ms > excluded.updated_at_ms
      ) OR (
        smithers_build_cobuild_lease.expires_at_ms <= excluded.updated_at_ms
        AND smithers_build_cobuild_lease.owner <> excluded.owner
      )
      RETURNING status`
    )
    .bind(cobuildId, owner, cobuildLeaseMilliseconds)
    .first<StatusRow>()

const readLease = (database: D1Database, cobuildId: string): Promise<LeaseRow | null> =>
  database
    .prepare(
      `SELECT
        status,
        owner,
        expires_at_ms,
        ${serverNowMs} AS now_ms
      FROM smithers_build_cobuild_lease
      WHERE cobuild_id = ?`
    )
    .bind(cobuildId)
    .first<LeaseRow>()

const classifyLeaseRow = (row: ValidLeaseRow, owner: string): CobuildOutcome | null => {
  if (row.expires_at_ms <= row.now_ms) {
    return row.owner === owner ? { state: "lost", retryAfterMs: 0 } : null
  }
  if (row.status === "finished") return { state: "finished", retryAfterMs: 0 }
  if (row.status === "failed") return { state: "failed", retryAfterMs: 0 }
  if (row.owner === owner) return null
  return { state: "busy", retryAfterMs: clampBusyRetry(row.expires_at_ms - row.now_ms) }
}

const acquireLease = async (database: D1Database, cobuildId: string, owner: string): Promise<CobuildOutcome> => {
  // Fast read-only path: waiter polls (`busy`, `finished`, `failed`) and
  // expired same-owner retries settle in one PK read with zero D1 writes.
  const fast = await readLease(database, cobuildId)
  let sameOwnerRetry = false
  if (fast !== null) {
    const row = validateLeaseRow(fast)
    const observed = classifyLeaseRow(row, owner)
    if (observed !== null) return observed
    sameOwnerRetry = row.expires_at_ms > row.now_ms
  }
  for (let attempt = 0; attempt < maxTransitionAttempts; attempt += 1) {
    if ((await tryAcquire(database, cobuildId, owner)) !== null) {
      if (!sameOwnerRetry) await pruneExpiredBatch(database, cobuildId)
      return { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
    }
    const raw = await readLease(database, cobuildId)
    if (raw === null) continue
    const observed = classifyLeaseRow(validateLeaseRow(raw), owner)
    if (observed !== null) return observed
  }
  throw new CacheFailure(
    "D1_COBUILD_TRANSITION_LOST",
    "cobuildStore.transition",
    "cobuild lease transition lost its row repeatedly"
  )
}

const renewLease = async (database: D1Database, cobuildId: string, owner: string): Promise<CobuildOutcome> => {
  const updated = await database
    .prepare(
      `WITH clock AS (
        SELECT ${serverNowMs} AS now_ms
      )
      UPDATE smithers_build_cobuild_lease
      SET expires_at_ms = (SELECT now_ms FROM clock) + ?,
          updated_at_ms = (SELECT now_ms FROM clock)
      WHERE cobuild_id = ?
        AND status = 'leased'
        AND owner = ?
        AND expires_at_ms > (SELECT now_ms FROM clock)
      RETURNING status`
    )
    .bind(cobuildLeaseMilliseconds, cobuildId, owner)
    .first<StatusRow>()
  return updated !== null
    ? { state: "owned", retryAfterMs: cobuildRenewIntervalMilliseconds }
    : { state: "lost", retryAfterMs: 0 }
}

const finalizeLease = async (
  database: D1Database,
  cobuildId: string,
  owner: string,
  terminalStatus: "finished" | "failed"
): Promise<CobuildOutcome> => {
  const updated = await database
    .prepare(
      `WITH clock AS (
        SELECT ${serverNowMs} AS now_ms
      )
      UPDATE smithers_build_cobuild_lease
      SET status = ?,
          expires_at_ms = (SELECT now_ms FROM clock) + ?,
          updated_at_ms = (SELECT now_ms FROM clock)
      WHERE cobuild_id = ?
        AND status = 'leased'
        AND owner = ?
        AND expires_at_ms > (SELECT now_ms FROM clock)
      RETURNING status`
    )
    .bind(terminalStatus, cobuildTerminalTtlMilliseconds, cobuildId, owner)
    .first<StatusRow>()
  if (updated !== null) return { state: terminalStatus, retryAfterMs: 0 }
  const sameOwnerTerminal = await database
    .prepare(
      `SELECT status
      FROM smithers_build_cobuild_lease
      WHERE cobuild_id = ?
        AND status = ?
        AND owner = ?
        AND expires_at_ms > ${serverNowMs}`
    )
    .bind(cobuildId, terminalStatus, owner)
    .first<StatusRow>()
  return sameOwnerTerminal !== null ? { state: terminalStatus, retryAfterMs: 0 } : { state: "lost", retryAfterMs: 0 }
}

/**
 * Adapts D1 to atomic server-clock distributed cobuild lease transitions.
 *
 * Every transition checks status, owner generation, and SQLite's server clock
 * atomically. Expired leases and attempt-specific terminal markers are never
 * deleted unconditionally; bounded cleanup removes only rows expired past the
 * grace window.
 *
 * @category constructors
 * @since 0.1.0
 */
export const makeCobuildStore = (database: D1Database): CobuildStore => ({
  async transition(cobuildId: string, op: CobuildOperation, owner: string): Promise<CobuildOutcome> {
    if (op === "acquire") return acquireLease(database, cobuildId, owner)
    if (op === "renew") return renewLease(database, cobuildId, owner)
    return finalizeLease(database, cobuildId, owner, op === "finish" ? "finished" : "failed")
  }
})
