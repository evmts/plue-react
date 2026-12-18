/**
 * Local-first cross-process filesystem cobuild store.
 *
 * Coordinates offline builds across OS processes sharing `<cacheDirectory>`
 * without any daemon using atomic `O_CREAT | O_EXCL` per-key lockfiles and
 * atomic temp-file renames.
 *
 * @since 1.0.0
 */

import * as Config from "@smthrs/targets/Config"
import * as Data from "effect/Data"
import * as NodeFs from "node:fs"
import * as Fs from "node:fs/promises"
import * as NodePath from "node:path"
import { ensureCacheDirectory } from "../Cache.ts"
import {
  type CobuildStore,
  defaultBusyRetryMs,
  defaultLeaseTtlMs,
  defaultStaleLockMs,
  defaultTerminalTtlMs,
  isCobuildId,
  isOwnerNonce,
  newOwnerNonce,
  type StoreResult
} from "./CobuildProtocol.ts"
import { errorCode, failureMessage, optionalOpenFlag } from "./Fs.ts"

class LocalCobuildError extends Data.TaggedError("smithers-build/LocalCobuildError")<{ readonly message: string }> {}

const maximumLocalRecordBytes = 4 * 1024
const maximumMutexWaitMs = 1_500
const utf8Decoder = new TextDecoder("utf-8", { fatal: true })

const inside = (root: string, candidate: string): boolean => {
  const relative = NodePath.relative(root, candidate)
  return relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${NodePath.sep}`) && !NodePath.isAbsolute(relative))
}

const confineDirectory = async (boundary: string, directory: string, what: string): Promise<void> => {
  const resolved = await Fs.realpath(directory).catch((cause: unknown) => {
    if (errorCode(cause) === "ENOENT") return undefined
    throw cause
  })
  if (resolved !== undefined && !inside(boundary, resolved)) {
    throw new LocalCobuildError({ message: `${what} leaves its allowed root: ${directory} resolves to ${resolved}` })
  }
}

interface LocalRecord {
  readonly v: 1
  readonly status: "active" | "finished" | "failed"
  readonly owner: string
  readonly expiresAtMs: number
  readonly updatedAtMs: number
}

const decodeLocalRecord = (value: unknown): LocalRecord | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record["v"] !== 1) return undefined
  const status = record["status"]
  const owner = record["owner"]
  const expiresAtMs = record["expiresAtMs"]
  const updatedAtMs = record["updatedAtMs"]
  if (status !== "active" && status !== "finished" && status !== "failed") return undefined
  if (typeof owner !== "string" || !isOwnerNonce(owner)) return undefined
  if (typeof expiresAtMs !== "number" || !Number.isFinite(expiresAtMs)) return undefined
  if (typeof updatedAtMs !== "number" || !Number.isFinite(updatedAtMs)) return undefined
  return { v: 1, status, owner, expiresAtMs, updatedAtMs }
}

const readLocalRecord = async (path: string): Promise<LocalRecord | undefined> => {
  let stats: NodeFs.BigIntStats
  try {
    stats = await Fs.lstat(path, { bigint: true })
  } catch {
    return undefined
  }
  if (!stats.isFile() || stats.nlink !== 1n || stats.size > BigInt(maximumLocalRecordBytes)) return undefined
  let handle: Fs.FileHandle
  try {
    handle = await Fs.open(
      path,
      NodeFs.constants.O_RDONLY | optionalOpenFlag("O_NOFOLLOW") | optionalOpenFlag("O_NONBLOCK")
    )
  } catch {
    return undefined
  }
  try {
    const opened = await handle.stat({ bigint: true })
    if (
      !opened.isFile() || opened.dev !== stats.dev || opened.ino !== stats.ino ||
      opened.size > BigInt(maximumLocalRecordBytes)
    ) return undefined
    const buffer = Buffer.allocUnsafe(Number(opened.size))
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    const text = utf8Decoder.decode(buffer.subarray(0, total))
    return decodeLocalRecord(JSON.parse(text) as unknown)
  } catch {
    return undefined
  } finally {
    await handle.close().catch(() => undefined)
  }
}

const writeLocalRecord = async (path: string, record: LocalRecord): Promise<void> => {
  const directory = NodePath.dirname(path)
  const base = NodePath.basename(path)
  const payload = JSON.stringify(record)
  const temp = NodePath.join(directory, `.${base}.${process.pid.toString(36)}.${newOwnerNonce()}.tmp`)
  let handle: Fs.FileHandle | undefined
  let renamed = false
  try {
    handle = await Fs.open(temp, "wx")
    await handle.writeFile(payload, "utf8")
    await handle.close()
    handle = undefined
    await Fs.rename(temp, path)
    renamed = true
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined)
    if (!renamed) await Fs.rm(temp, { force: true }).catch(() => undefined)
  }
}

const sleepMs = (ms: number, signal?: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve()
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    signal?.addEventListener("abort", onAbort, { once: true })
  })

const reclaimStaleLock = async (
  lockPath: string,
  stats: NodeFs.BigIntStats,
  staleLockMs: number
): Promise<boolean> => {
  // Only one contender may reclaim this inode. A second contender acting on
  // the same stale stat must never unlink the first one's fresh lock.
  const guard = `${lockPath}.${stats.ino}.reclaim`
  const claimed = await Fs.open(guard, "wx").catch(() => undefined)
  if (claimed !== undefined) {
    try {
      const current = await Fs.lstat(lockPath, { bigint: true }).catch(() => undefined)
      if (current?.ino === stats.ino && current.mtimeNs === stats.mtimeNs) {
        await Fs.unlink(lockPath).catch(() => undefined)
      }
    } finally {
      await claimed.close().catch(() => undefined)
      await Fs.unlink(guard).catch(() => undefined)
    }
    return true
  }
  // If a prior reclaimer died while holding `guard`, recover it once `guard`
  // itself is older than `staleLockMs`, serialized by `guard`'s inode so two
  // contenders cannot race to unlink each other's fresh guard.
  const guardStats = await Fs.lstat(guard, { bigint: true }).catch(() => undefined)
  if (
    guardStats === undefined || !guardStats.isFile() ||
    Date.now() - Number(guardStats.mtimeMs) <= staleLockMs
  ) {
    return false
  }
  const recovery = `${guard}.${guardStats.ino}.reclaim`
  const recoveryClaim = await Fs.open(recovery, "wx").catch(() => undefined)
  if (recoveryClaim !== undefined) {
    try {
      const currentGuard = await Fs.lstat(guard, { bigint: true }).catch(() => undefined)
      if (currentGuard?.ino === guardStats.ino && currentGuard.mtimeNs === guardStats.mtimeNs) {
        // Unlink the stale lock before the dead guard so no contender can grab
        // `guard` and race on `lockPath` in between.
        const currentLock = await Fs.lstat(lockPath, { bigint: true }).catch(() => undefined)
        if (currentLock?.ino === stats.ino && currentLock.mtimeNs === stats.mtimeNs) {
          await Fs.unlink(lockPath).catch(() => undefined)
        }
        await Fs.unlink(guard).catch(() => undefined)
      }
    } finally {
      await recoveryClaim.close().catch(() => undefined)
      await Fs.unlink(recovery).catch(() => undefined)
    }
    return true
  }
  // Last resort: a second crash abandoned `recovery` too; remove it once stale
  // so the next attempt can reclaim cleanly.
  const recoveryStats = await Fs.lstat(recovery, { bigint: true }).catch(() => undefined)
  if (
    recoveryStats !== undefined && recoveryStats.isFile() &&
    Date.now() - Number(recoveryStats.mtimeMs) > staleLockMs
  ) {
    const currentRecovery = await Fs.lstat(recovery, { bigint: true }).catch(() => undefined)
    if (
      currentRecovery?.ino === recoveryStats.ino &&
      currentRecovery.mtimeNs === recoveryStats.mtimeNs
    ) {
      await Fs.unlink(recovery).catch(() => undefined)
    }
  }
  return false
}

const withFileMutex = async <A>(
  lockPath: string,
  staleLockMs: number,
  body: () => Promise<A>,
  onContention?: () => A,
  signal?: AbortSignal | undefined,
  onAbort?: () => A
): Promise<A> => {
  const deadline = Date.now() + maximumMutexWaitMs
  let acquired = false
  let ownedLock: NodeFs.BigIntStats | undefined
  for (let attempt = 0; !acquired; attempt += 1) {
    if (signal?.aborted && onAbort !== undefined) return onAbort()
    try {
      const handle = await Fs.open(lockPath, "wx")
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8")
        ownedLock = await handle.stat({ bigint: true })
      } catch (writeError) {
        await handle.close().catch(() => undefined)
        await Fs.unlink(lockPath).catch(() => undefined)
        throw writeError
      }
      await handle.close().catch(() => undefined)
      acquired = true
    } catch (cause) {
      if (errorCode(cause) !== "EEXIST") throw cause
      const stats = await Fs.lstat(lockPath, { bigint: true }).catch(() => undefined)
      if (
        stats !== undefined && stats.isFile() &&
        Date.now() - Number(stats.mtimeMs) > staleLockMs &&
        await reclaimStaleLock(lockPath, stats, staleLockMs)
      ) {
        continue
      }
      // An acquiring worker can release its job slot. Renewals and terminal
      // writes already own a lease, so they briefly wait for the mutex.
      if (onContention !== undefined) return onContention()
      if (signal?.aborted && onAbort !== undefined) return onAbort()
      if (Date.now() >= deadline) {
        throw new LocalCobuildError({
          message: `timed out waiting for local cobuild lock ${NodePath.basename(lockPath)}`
        })
      }
      await sleepMs(Math.min(25, 5 + attempt * 2), signal)
    }
  }
  try {
    return await body()
  } finally {
    if (ownedLock !== undefined) {
      const current = await Fs.lstat(lockPath, { bigint: true }).catch(() => undefined)
      if (current?.ino === ownedLock.ino && current.mtimeNs === ownedLock.mtimeNs) {
        await Fs.unlink(lockPath).catch(() => undefined)
      }
    } else {
      await Fs.unlink(lockPath).catch(() => undefined)
    }
  }
}

/**
 * Options for {@link openLocalStore}.
 *
 * @category models
 * @since 1.0.0
 */
export interface LocalStoreOptions {
  readonly workspaceRoot: string
  readonly cacheDirectory: string
  readonly leaseTtlMs?: number | undefined
  readonly terminalTtlMs?: number | undefined
  readonly busyRetryMs?: number | undefined
  readonly staleLockMs?: number | undefined
  readonly now?: (() => number) | undefined
}

/**
 * Opens the local-first cross-process cobuild store beside the workspace cache.
 *
 * @category constructors
 * @since 1.0.0
 */
export const openLocalStore = async (options: LocalStoreOptions): Promise<CobuildStore> => {
  const workspaceRoot = await Fs.realpath(NodePath.resolve(options.workspaceRoot))
  const normalizedCache = Config.normalizeCacheDirectory(options.cacheDirectory)
  const cacheRoot = await ensureCacheDirectory(workspaceRoot, normalizedCache)
  const cacheParent = NodePath.dirname(cacheRoot)
  const boundary = Config.isOutsideCacheDirectory(normalizedCache) ? cacheParent : workspaceRoot
  const cobuildRoot = NodePath.join(cacheParent, "cobuild")
  await confineDirectory(boundary, cobuildRoot, "cobuild store")
  await Fs.mkdir(cobuildRoot, { recursive: true })
  await confineDirectory(boundary, cobuildRoot, "cobuild store")
  const realCobuildRoot = await Fs.realpath(cobuildRoot)

  const leaseTtlMs = options.leaseTtlMs ?? defaultLeaseTtlMs
  const terminalTtlMs = options.terminalTtlMs ?? defaultTerminalTtlMs
  const busyRetryMs = options.busyRetryMs ?? defaultBusyRetryMs
  const staleLockMs = options.staleLockMs ?? defaultStaleLockMs
  const now = options.now ?? (() => Date.now())

  const pathsFor = async (cobuildId: string): Promise<{ readonly record: string; readonly lock: string }> => {
    const shard = NodePath.join(realCobuildRoot, cobuildId.slice(0, 2))
    const resolved = await Fs.realpath(shard).catch((cause: unknown) => {
      if (errorCode(cause) === "ENOENT") return undefined
      throw cause
    })
    if (resolved === undefined) {
      await Fs.mkdir(shard, { recursive: true })
      await confineDirectory(realCobuildRoot, shard, "cobuild shard directory")
    } else if (!inside(realCobuildRoot, resolved)) {
      throw new LocalCobuildError({
        message: `cobuild shard directory leaves its allowed root: ${shard} resolves to ${resolved}`
      })
    }
    return {
      record: NodePath.join(shard, `${cobuildId}.json`),
      lock: NodePath.join(shard, `${cobuildId}.lock`)
    }
  }

  return {
    kind: "local",
    async send(cobuildId, op, owner, signal): Promise<StoreResult> {
      if (signal?.aborted) return { ok: false, kind: "aborted", reason: "aborted" }
      if (!isCobuildId(cobuildId) || !isOwnerNonce(owner)) {
        return { ok: false, kind: "unavailable", reason: "invalid cobuild id or owner nonce" }
      }
      try {
        const paths = await pathsFor(cobuildId)
        // Record writes are atomic renames, so unexpired terminal states, live
        // foreign leases, and expired same-owner retries can answer lock-free
        // without contending on `.lock`.
        if (op === "acquire") {
          const observed = await readLocalRecord(paths.record)
          if (observed !== undefined) {
            const currentTime = now()
            if (observed.expiresAtMs <= currentTime) {
              if (observed.owner === owner) return { ok: true, state: "lost", retryAfterMs: 0 }
            } else {
              if (observed.status === "finished") return { ok: true, state: "finished", retryAfterMs: 0 }
              if (observed.status === "failed") return { ok: true, state: "failed", retryAfterMs: 0 }
              if (observed.owner !== owner) {
                const remaining = Math.max(10, observed.expiresAtMs - currentTime)
                return { ok: true, state: "busy", retryAfterMs: Math.min(busyRetryMs, remaining) }
              }
            }
          }
        }
        return await withFileMutex<StoreResult>(
          paths.lock,
          staleLockMs,
          async (): Promise<StoreResult> => {
            const currentTime = now()
            const existing = await readLocalRecord(paths.record)
            switch (op) {
              case "acquire": {
                if (existing !== undefined) {
                  if (existing.expiresAtMs <= currentTime) {
                    if (existing.owner === owner) return { ok: true, state: "lost", retryAfterMs: 0 }
                  } else {
                    if (existing.status === "finished") return { ok: true, state: "finished", retryAfterMs: 0 }
                    if (existing.status === "failed") return { ok: true, state: "failed", retryAfterMs: 0 }
                    if (existing.owner !== owner) {
                      const remaining = Math.max(10, existing.expiresAtMs - currentTime)
                      return { ok: true, state: "busy", retryAfterMs: Math.min(busyRetryMs, remaining) }
                    }
                  }
                }
                await writeLocalRecord(paths.record, {
                  v: 1,
                  status: "active",
                  owner,
                  expiresAtMs: currentTime + leaseTtlMs,
                  updatedAtMs: currentTime
                })
                return { ok: true, state: "owned", retryAfterMs: 0 }
              }
              case "renew": {
                if (
                  existing === undefined || existing.status !== "active" ||
                  existing.owner !== owner || existing.expiresAtMs <= currentTime
                ) {
                  return { ok: true, state: "lost", retryAfterMs: 0 }
                }
                await writeLocalRecord(paths.record, {
                  v: 1,
                  status: "active",
                  owner,
                  expiresAtMs: currentTime + leaseTtlMs,
                  updatedAtMs: currentTime
                })
                return { ok: true, state: "owned", retryAfterMs: 0 }
              }
              case "finish": {
                if (
                  existing !== undefined && existing.status === "finished" &&
                  existing.owner === owner && existing.expiresAtMs > currentTime
                ) {
                  return { ok: true, state: "finished", retryAfterMs: 0 }
                }
                if (
                  existing === undefined || existing.status !== "active" ||
                  existing.owner !== owner || existing.expiresAtMs <= currentTime
                ) {
                  return { ok: true, state: "lost", retryAfterMs: 0 }
                }
                await writeLocalRecord(paths.record, {
                  v: 1,
                  status: "finished",
                  owner,
                  expiresAtMs: currentTime + terminalTtlMs,
                  updatedAtMs: currentTime
                })
                return { ok: true, state: "finished", retryAfterMs: 0 }
              }
              case "fail": {
                if (
                  existing !== undefined && existing.status === "failed" &&
                  existing.owner === owner && existing.expiresAtMs > currentTime
                ) {
                  return { ok: true, state: "failed", retryAfterMs: 0 }
                }
                if (
                  existing === undefined || existing.status !== "active" ||
                  existing.owner !== owner || existing.expiresAtMs <= currentTime
                ) {
                  return { ok: true, state: "lost", retryAfterMs: 0 }
                }
                await writeLocalRecord(paths.record, {
                  v: 1,
                  status: "failed",
                  owner,
                  expiresAtMs: currentTime + terminalTtlMs,
                  updatedAtMs: currentTime
                })
                return { ok: true, state: "failed", retryAfterMs: 0 }
              }
            }
          },
          op === "acquire" ? () => ({ ok: true, state: "busy", retryAfterMs: Math.min(25, busyRetryMs) }) : undefined,
          signal,
          () => ({ ok: false, kind: "aborted", reason: "aborted" })
        )
      } catch (cause) {
        return { ok: false, kind: "unavailable", reason: failureMessage(cause) }
      }
    },
    async release(cobuildId, owner): Promise<void> {
      if (!isCobuildId(cobuildId) || !isOwnerNonce(owner)) return
      try {
        const paths = await pathsFor(cobuildId)
        await withFileMutex(paths.lock, staleLockMs, async () => {
          const existing = await readLocalRecord(paths.record)
          if (existing !== undefined && existing.status === "active" && existing.owner === owner) {
            await Fs.rm(paths.record, { force: true })
          }
        })
      } catch {
        // Best-effort cleanup on cancellation; remaining active leases expire on TTL.
      }
    }
  }
}
