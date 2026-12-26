/**
 * Renewable cobuild lease lifecycle and Effect service policy.
 *
 * Maintains a fixed 30s lease renewed every 10s (configurable via DI for
 * tests), tracks conservative monotonic and wall-clock expiry, performs
 * pre-publish renewal checks, and guarantees runners that lose their lease
 * never publish remote results or send `finish`.
 *
 * @since 1.0.0
 */

import * as Context from "effect/Context"
import { performance } from "node:perf_hooks"
import {
  type CobuildScope,
  type CobuildStore,
  defaultBusyRetryMs,
  defaultConsecutiveFailureLimit,
  defaultLeaseTtlMs,
  defaultRenewIntervalMs,
  defaultRequestTimeoutMs,
  defaultStaleLockMs,
  defaultTerminalTtlMs,
  newOwnerNonce,
  type StoreResult
} from "./CobuildProtocol.ts"

/**
 * Default maximum time a runner waits for another runner's cobuild before
 * failing open to independent local execution.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultWaitBudgetMs = 120_000

/**
 * Maximum single defer interval while polling a busy cobuild lease.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultMaxPollIntervalMs = 5_000

/**
 * Default number of brief re-read retries when a cobuild reports `finished`
 * before the published cache entry becomes visible.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultFinishedMissRetries = 2

/**
 * Delay between brief re-read retries after `finished`.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultFinishedMissDelayMs = 250

/**
 * Runtime timing, transport, and clock policy for cobuild coordination.
 * Production uses the fixed 30s lease / 10s renewal defaults; tests inject
 * shorter intervals and deterministic clocks through {@link Services}.
 *
 * @category models
 * @since 1.0.0
 */
export interface Settings {
  readonly leaseTtlMs: number
  readonly renewIntervalMs: number
  readonly busyRetryMs: number
  readonly maxPollIntervalMs: number
  readonly waitBudgetMs: number
  readonly requestTimeoutMs: number
  readonly finishedMissRetries: number
  readonly finishedMissDelayMs: number
  readonly consecutiveFailureLimit: number
  readonly staleLockMs: number
  readonly terminalTtlMs?: number | undefined
  readonly fetch?: typeof globalThis.fetch | undefined
  readonly now: () => number
  readonly wallNow: () => number
  readonly newOwner: () => string
}

/**
 * Default production cobuild settings: 30s fixed lease renewable every 10s.
 *
 * @category constants
 * @since 1.0.0
 */
export const defaultSettings: Settings = {
  leaseTtlMs: defaultLeaseTtlMs,
  renewIntervalMs: defaultRenewIntervalMs,
  busyRetryMs: defaultBusyRetryMs,
  maxPollIntervalMs: defaultMaxPollIntervalMs,
  waitBudgetMs: defaultWaitBudgetMs,
  requestTimeoutMs: defaultRequestTimeoutMs,
  finishedMissRetries: defaultFinishedMissRetries,
  finishedMissDelayMs: defaultFinishedMissDelayMs,
  consecutiveFailureLimit: defaultConsecutiveFailureLimit,
  staleLockMs: defaultStaleLockMs,
  terminalTtlMs: defaultTerminalTtlMs,
  now: () => performance.now(),
  wallNow: () => Date.now(),
  newOwner: newOwnerNonce
}

/**
 * Effect service reference for cobuild timing and transport injection.
 *
 * @category services
 * @since 1.0.0
 */
export const Services = Context.Reference<Settings>("@smthrs/build-cli/Cobuild/Services", {
  defaultValue: () => defaultSettings
})

/**
 * An owned renewable cobuild lease for one target execution.
 *
 * @category models
 * @since 1.0.0
 */
export interface Lease {
  readonly kind: "local" | "remote"
  readonly scope: CobuildScope
  readonly cobuildId: string
  readonly owner: string
  readonly isOwned: () => boolean
  readonly verifyForRemotePublish: (signal?: AbortSignal | undefined) => Promise<boolean>
  readonly finish: () => Promise<void>
  readonly fail: () => Promise<void>
  readonly abandon: () => Promise<void>
}

const combineSignals = (
  first: AbortSignal | undefined,
  second: AbortSignal | undefined
): AbortSignal | undefined => {
  if (first === undefined) return second
  if (second === undefined) return first
  return AbortSignal.any([first, second])
}

/**
 * Starts background renewal and expiry tracking for an acquired cobuild lease.
 *
 * @category constructors
 * @since 1.0.0
 */
export const startLease = (options: {
  readonly store: CobuildStore
  readonly cobuildId: string
  readonly owner: string
  readonly settings: Settings
  readonly acquiredAtMono: number
  readonly acquiredAtWall: number
  readonly onLost: () => void
  readonly scope?: CobuildScope | undefined
  readonly shareFailure?: boolean | undefined
  readonly signal?: AbortSignal | undefined
}): Lease => {
  const { cobuildId, owner, settings, store } = options
  const scope: CobuildScope = options.scope ?? "attempt"
  const shareFailure = options.shareFailure ?? (scope === "attempt")
  const leaseSignal = options.signal
  let state: "owned" | "lost" | "closed" = "owned"
  let expiresAtMono = options.acquiredAtMono + settings.leaseTtlMs
  let expiresAtWall = options.acquiredAtWall + settings.leaseTtlMs
  let timer: ReturnType<typeof setTimeout> | undefined
  let inFlightRenew: Promise<void> | undefined
  let backgroundAbort: AbortController | undefined
  let lostNotified = false

  const isClockValid = (): boolean =>
    state === "owned" && settings.now() < expiresAtMono && settings.wallNow() < expiresAtWall

  const isOwned = (): boolean => isClockValid() && leaseSignal?.aborted !== true

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
  }

  const onSignalAbort = (): void => {
    // Halt renewals immediately so a cancelling leader stops extending its
    // lease while its subprocesses tear down, without reporting lease loss.
    clearTimer()
    backgroundAbort?.abort()
  }

  const cleanupSignal = (): void => {
    if (leaseSignal !== undefined) {
      leaseSignal.removeEventListener("abort", onSignalAbort)
    }
  }

  if (leaseSignal !== undefined && !leaseSignal.aborted) {
    leaseSignal.addEventListener("abort", onSignalAbort, { once: true })
  }

  const markLost = (): void => {
    if (state === "closed") return
    state = "lost"
    cleanupSignal()
    clearTimer()
    if (!lostNotified) {
      lostNotified = true
      options.onLost()
    }
  }

  const remainingMs = (): number => Math.min(expiresAtMono - settings.now(), expiresAtWall - settings.wallNow())

  const scheduleRenew = (delayMs: number): void => {
    clearTimer()
    if (state !== "owned" || leaseSignal?.aborted) return
    const wait = Math.max(1, Math.floor(delayMs))
    timer = setTimeout(() => {
      timer = undefined
      const abort = new AbortController()
      backgroundAbort = abort
      // Only this timer starts background work. A successor runs on a
      // later turn, after this promise and its cleanup have settled.
      inFlightRenew = runBackgroundRenew(abort.signal).finally(() => {
        inFlightRenew = undefined
        backgroundAbort = undefined
      })
    }, wait)
    timer.unref?.()
  }

  const renewOnce = async (signal?: AbortSignal | undefined): Promise<"owned" | "lost" | "retry"> => {
    if (signal?.aborted || leaseSignal?.aborted) return "lost"
    if (!isClockValid()) {
      markLost()
      return "lost"
    }
    const sentMono = settings.now()
    const sentWall = settings.wallNow()
    let reply: StoreResult
    try {
      reply = await store.send(cobuildId, "renew", owner, combineSignals(signal, leaseSignal))
    } catch {
      // A rejected transport promise cannot establish ownership. Treat
      // cancellation separately from an unexpected transport failure.
      if (!signal?.aborted && !leaseSignal?.aborted) markLost()
      return "lost"
    }
    if (state !== "owned" || signal?.aborted || leaseSignal?.aborted) return "lost"
    if (reply.ok) {
      if (reply.state === "owned") {
        expiresAtMono = sentMono + settings.leaseTtlMs
        expiresAtWall = sentWall + settings.leaseTtlMs
        // A delayed reply can arrive after its own grant has expired.
        // Both deadlines start at send time, including the retry.
        if (isClockValid()) return "owned"
      }
      markLost()
      return "lost"
    }
    if (reply.kind === "unauthorized" || reply.kind === "unsupported") {
      markLost()
      return "lost"
    }
    if (reply.kind === "aborted") return "lost"
    if (!isClockValid()) {
      markLost()
      return "lost"
    }
    return "retry"
  }

  const runBackgroundRenew = async (signal: AbortSignal): Promise<void> => {
    const outcome = await renewOnce(signal)
    if (outcome === "lost" || state !== "owned" || leaseSignal?.aborted) return
    if (outcome === "owned") {
      scheduleRenew(settings.renewIntervalMs)
      return
    }
    const left = remainingMs()
    if (left <= 1) {
      markLost()
      return
    }
    scheduleRenew(Math.min(Math.max(10, Math.floor(settings.renewIntervalMs / 3)), Math.max(1, left / 2)))
  }

  const stopRenewing = async (abortInFlight = false): Promise<void> => {
    clearTimer()
    if (abortInFlight) backgroundAbort?.abort()
    if (inFlightRenew !== undefined) await inFlightRenew
    // A renewal that was in flight scheduled its successor before it resolved.
    clearTimer()
  }

  const abandon = async (): Promise<void> => {
    // Release an active local lease even when cancellation aborted the run so
    // waiting peers can take over immediately instead of waiting for TTL.
    const stillActive = isClockValid()
    state = "closed"
    cleanupSignal()
    await stopRenewing(true)
    if (stillActive && store.kind === "local" && store.release !== undefined) {
      await store.release(cobuildId, owner).catch(() => undefined)
    }
  }

  scheduleRenew(settings.renewIntervalMs)

  return {
    kind: store.kind,
    scope,
    cobuildId,
    owner,
    isOwned,
    async verifyForRemotePublish(signal): Promise<boolean> {
      if (signal?.aborted || leaseSignal?.aborted) return false
      if (store.kind === "local") return true
      await stopRenewing()
      // renewOnce rechecks cancellation and both clocks after the wait.
      const attempt = await renewOnce(signal)
      if (attempt === "owned") {
        scheduleRenew(settings.renewIntervalMs)
        return true
      }
      if (attempt === "retry" && isOwned()) {
        const second = await renewOnce(signal)
        if (second === "owned") {
          scheduleRenew(settings.renewIntervalMs)
          return true
        }
      }
      if (signal?.aborted || leaseSignal?.aborted) return false
      markLost()
      return false
    },
    async finish(): Promise<void> {
      cleanupSignal()
      await stopRenewing()
      const stillOwned = isOwned()
      state = "closed"
      if (stillOwned) await store.send(cobuildId, "finish", owner).catch(() => undefined)
    },
    async fail(): Promise<void> {
      if (!shareFailure) {
        await abandon()
        return
      }
      cleanupSignal()
      await stopRenewing(true)
      const stillOwned = isOwned()
      state = "closed"
      if (stillOwned) await store.send(cobuildId, "fail", owner).catch(() => undefined)
    },
    abandon
  }
}
