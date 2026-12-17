/**
 * Cobuild eligibility, remote publication fencing, and invocation session
 * coordination.
 *
 * @since 1.0.0
 */

import { formatDuration } from "../Reporter.ts"
import type * as Workspace from "../Workspace.ts"
import { type Lease, type Settings, startLease } from "./CobuildLease.ts"
import { openLocalStore } from "./CobuildLocalStore.ts"
import { resolveSessionPolicy } from "./CobuildPolicy.ts"
import { cobuildKeyFor, type CobuildScope, type CobuildStore } from "./CobuildProtocol.ts"
import { makeRemoteStore } from "./CobuildRemoteStore.ts"

export { defaultSettings, type Lease, Services, type Settings } from "./CobuildLease.ts"
export { type LocalStoreOptions, openLocalStore } from "./CobuildLocalStore.ts"
export {
  canUseRemoteCobuild,
  type EligibilityContext,
  isEligibleNode,
  type ResolvedSessionPolicy,
  type ResolvePolicyOptions,
  resolveSessionPolicy
} from "./CobuildPolicy.ts"
export {
  cacheNamespaceEnvName,
  type CobuildAnswer,
  cobuildDomainKey,
  cobuildKey,
  cobuildKeyFor,
  cobuildNamespacedKey,
  type CobuildOp,
  type CobuildScope,
  type CobuildState,
  type CobuildStore,
  contextEnvName,
  decodeAnswer,
  defaultBusyRetryMs,
  defaultConsecutiveFailureLimit,
  defaultLeaseTtlMs,
  defaultMaxRetryAfterMs,
  defaultRenewIntervalMs,
  defaultRequestTimeoutMs,
  defaultStaleLockMs,
  defaultTerminalTtlMs,
  domainEnvName,
  isCobuildId,
  isOwnerNonce,
  newOwnerNonce,
  normalizeContext,
  normalizeDomain,
  normalizePublishNamespace,
  type NormalizedContext,
  type StoreResult
} from "./CobuildProtocol.ts"
export { makeRemoteStore, type RemoteStoreOptions } from "./CobuildRemoteStore.ts"

const combineSignals = (
  first: AbortSignal | undefined,
  second: AbortSignal | undefined
): AbortSignal | undefined => {
  if (first === undefined) return second
  if (second === undefined) return first
  return AbortSignal.any([first, second])
}

/**
 * Outcome of entering cobuild coordination for one target miss.
 *
 * @category models
 * @since 1.0.0
 */
export type EnterDecision =
  | { readonly _tag: "defer"; readonly retryAfterMs: number }
  | { readonly _tag: "finished"; readonly mode: "local" | "remote"; readonly waitedMs: number }
  | { readonly _tag: "failed"; readonly mode: "local" | "remote"; readonly waitedMs: number }
  | {
    readonly _tag: "run"
    readonly lease: Lease | undefined
    readonly allowRemotePublish: boolean
    readonly mode: "local" | "remote" | "fail-open"
    readonly waitedMs: number
  }
  | { readonly _tag: "aborted" }

/**
 * Invocation-scoped cobuild coordinator shared across scheduled targets.
 *
 * @category models
 * @since 1.0.0
 */
export interface Session {
  readonly scope: CobuildScope
  readonly context: string
  readonly domain: string | undefined
  readonly attemptContext: string | undefined
  readonly remoteEnabled: boolean
  readonly phase: (
    label: string,
    key: string
  ) => "fresh" | "waiting" | { readonly _tag: "finished"; readonly mode: "local" | "remote" }
  readonly enter: (request: {
    readonly label: string
    readonly key: string
    readonly timeoutMs: number
    readonly remotePublishable: boolean
    readonly signal?: AbortSignal | undefined
  }) => Promise<EnterDecision>
  readonly onFinishedWithoutHit: (request: {
    readonly label: string
    readonly mode: "local" | "remote"
    readonly timeoutMs: number
  }) => EnterDecision
  readonly noteWaitedHit: (label: string) => number | undefined
  readonly clearWait: (label: string) => void
  readonly noteLeaseLost: (label: string) => void
  readonly summaryLine: () => string | undefined
}

interface WaitState {
  readonly key: string
  readonly cobuildId: string
  waitStartedAt: number | undefined
  attempts: number
  busyLogged: boolean
  finishedMisses: number
  sawFinished: boolean
  finishedMode: "local" | "remote" | undefined
  /** Whether a run no remote lease covers may still publish to the remote cache. */
  unfencedPublish: boolean
}

/**
 * Options for {@link openSession}.
 *
 * @category models
 * @since 1.0.0
 */
export interface OpenSessionOptions {
  readonly workspaceRoot: string
  readonly cacheDirectory: string
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly remoteCache: Workspace.RemoteCacheAccess | undefined
  readonly log: (line: string) => void
  readonly warn: (line: string) => void
  readonly settings: Settings
  readonly signal?: AbortSignal | undefined
}

/**
 * Opens a cobuild session when `SMITHERS_COBUILD_DOMAIN` (cross-commit trusted
 * domain) or `SMITHERS_COBUILD_CONTEXT` (single attempt) is explicitly set to
 * a valid identifier and passes trust-boundary checks; returns `undefined`
 * when unset so runs without it have zero behavior changes.
 *
 * @category constructors
 * @since 1.0.0
 */
export const openSession = (options: OpenSessionOptions): Session | undefined => {
  const policy = resolveSessionPolicy({
    environment: options.environment,
    remoteCache: options.remoteCache,
    warn: options.warn
  })
  if (policy === undefined) return undefined
  const settings = options.settings
  const sessionSignal = options.signal

  let remoteStore: CobuildStore | undefined
  if (policy.remoteEligible && options.remoteCache !== undefined) {
    try {
      remoteStore = makeRemoteStore({
        endpoint: options.remoteCache.endpoint,
        writeToken: options.remoteCache.writeToken,
        readToken: options.remoteCache.readToken,
        fetch: settings.fetch,
        warn: options.warn,
        requestTimeoutMs: settings.requestTimeoutMs,
        maxRetryAfterMs: settings.maxPollIntervalMs,
        consecutiveFailureLimit: settings.consecutiveFailureLimit
      })
    } catch (cause) {
      options.warn(
        `smthrs: remote cobuild unavailable (${
          cause instanceof Error ? cause.message : String(cause)
        }); using local cobuild`
      )
    }
  }

  let localStorePromise: Promise<CobuildStore> | undefined
  let localStoreWarned = false
  const getLocalStore = (): Promise<CobuildStore> =>
    localStorePromise ??= openLocalStore({
      workspaceRoot: options.workspaceRoot,
      cacheDirectory: options.cacheDirectory,
      leaseTtlMs: settings.leaseTtlMs,
      terminalTtlMs: settings.terminalTtlMs,
      busyRetryMs: settings.busyRetryMs,
      staleLockMs: settings.staleLockMs,
      now: settings.wallNow
    })

  const waitStates = new Map<string, WaitState>()
  const leaseLostLogged = new Set<string>()
  const counts = {
    owned: 0,
    takeovers: 0,
    waitedHits: 0,
    sharedFailures: 0,
    failOpens: 0,
    leaseLosses: 0,
    dropped: 0
  }

  const getWaitState = (label: string, key: string): WaitState | undefined => {
    const existing = waitStates.get(label)
    if (existing !== undefined && existing.key === key) return existing
    if (existing !== undefined) waitStates.delete(label)
    return undefined
  }

  const ensureWaitState = (
    label: string,
    key: string,
    cobuildId: string,
    unfencedPublish: boolean
  ): WaitState => {
    const existing = getWaitState(label, key)
    if (existing !== undefined) {
      existing.unfencedPublish = unfencedPublish
      return existing
    }
    const fresh: WaitState = {
      key,
      cobuildId,
      waitStartedAt: undefined,
      attempts: 0,
      busyLogged: false,
      finishedMisses: 0,
      sawFinished: false,
      finishedMode: undefined,
      unfencedPublish
    }
    waitStates.set(label, fresh)
    return fresh
  }

  // A target with no usable timeout waits no longer than the session's own budget; a budget
  // that is not a number would never be exceeded.
  const budgetOf = (timeoutMs: number): number =>
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(settings.waitBudgetMs, timeoutMs) : settings.waitBudgetMs

  const waitedMsOf = (state: WaitState | undefined): number =>
    state === undefined || state.waitStartedAt === undefined ? 0 : Math.max(0, settings.now() - state.waitStartedAt)

  const noteLeaseLost = (label: string): void => {
    if (leaseLostLogged.has(label)) return
    leaseLostLogged.add(label)
    counts.leaseLosses += 1
    options.log(`${label}  cobuild lease lost; remote publication skipped`)
  }

  const clampDelay = (requestedMs: number, remainingBudgetMs: number): number => {
    // A backend that names no interval is polled at the session's own, not as fast as it answers.
    const requested = Number.isFinite(requestedMs) && requestedMs > 0 ? requestedMs : settings.busyRetryMs
    const floor = Math.min(10, Math.max(1, remainingBudgetMs))
    const bounded = Math.min(settings.maxPollIntervalMs, Math.max(floor, requested))
    return Math.max(1, Math.min(bounded, remainingBudgetMs))
  }

  return {
    scope: policy.scope,
    context: policy.context,
    domain: policy.domain,
    attemptContext: policy.attemptContext,
    remoteEnabled: remoteStore !== undefined,
    phase(label, key) {
      const state = getWaitState(label, key)
      if (state === undefined) return "fresh"
      if (state.sawFinished && state.finishedMode !== undefined) {
        return { _tag: "finished", mode: state.finishedMode }
      }
      return state.attempts > 0 ? "waiting" : "fresh"
    },
    async enter({ label, key, timeoutMs, remotePublishable, signal }): Promise<EnterDecision> {
      const activeSignal = combineSignals(signal, sessionSignal)
      if (activeSignal?.aborted) {
        if (waitStates.delete(label)) counts.dropped += 1
        return { _tag: "aborted" }
      }
      const existing = getWaitState(label, key)
      const cobuildId = existing?.cobuildId ??
        cobuildKeyFor(policy.scope, policy.context, key, policy.publishNamespace)
      const owner = settings.newOwner()
      const remoteDisabled = remotePublishable && remoteStore !== undefined
        ? remoteStore.disabledReason?.()
        : undefined
      if (policy.scope === "domain" && remoteDisabled === "unauthorized") {
        // Server rejected our credential as read-only or revoked: do not join
        // shared local domain leases either; execute independently locally.
        counts.failOpens += 1
        return {
          _tag: "run",
          lease: undefined,
          allowRemotePublish: false,
          mode: "fail-open",
          waitedMs: waitedMsOf(existing)
        }
      }
      const useRemote = remotePublishable && remoteStore !== undefined && remoteDisabled === undefined
      // A coordinator that stopped answering, or refused this credential, may still hold another
      // runner's lease on this target. Only a service with no cobuild at all leaves a run that
      // no remote lease covers free to publish; the local lease still spares this machine the
      // duplicate work.
      const unfencedPublish = remoteDisabled === undefined || remoteDisabled === "unsupported"
      if (existing !== undefined) existing.unfencedPublish = unfencedPublish

      let store: CobuildStore
      if (useRemote) {
        store = remoteStore!
      } else {
        try {
          store = await getLocalStore()
        } catch (cause) {
          counts.failOpens += 1
          if (!localStoreWarned) {
            localStoreWarned = true
            options.warn(
              `smthrs: local cobuild unavailable (${
                cause instanceof Error ? cause.message : String(cause)
              }); failing open`
            )
          }
          return {
            _tag: "run",
            lease: undefined,
            allowRemotePublish: unfencedPublish,
            mode: "fail-open",
            waitedMs: waitedMsOf(existing)
          }
        }
      }
      const publishUnleased = store.kind !== "remote" && unfencedPublish

      const sentMono = settings.now()
      const sentWall = settings.wallNow()
      const reply = await store.send(cobuildId, "acquire", owner, activeSignal)
      if (!reply.ok) {
        if (reply.kind === "aborted") {
          if (waitStates.delete(label)) counts.dropped += 1
          return { _tag: "aborted" }
        }
        if (reply.kind === "throttled") {
          const state = ensureWaitState(label, key, cobuildId, unfencedPublish)
          state.waitStartedAt ??= sentMono
          state.attempts += 1
          const elapsed = waitedMsOf(state)
          const budget = budgetOf(timeoutMs)
          if (elapsed >= budget) {
            counts.failOpens += 1
            options.log(`${label}  cobuild wait budget exceeded (${formatDuration(elapsed)}); running locally`)
            return {
              _tag: "run",
              lease: undefined,
              allowRemotePublish: publishUnleased,
              mode: "fail-open",
              waitedMs: elapsed
            }
          }
          return {
            _tag: "defer",
            retryAfterMs: clampDelay(reply.retryAfterMs ?? settings.busyRetryMs, budget - elapsed)
          }
        }
        counts.failOpens += 1
        const allowRemotePublish = reply.kind === "unsupported" || publishUnleased
        return { _tag: "run", lease: undefined, allowRemotePublish, mode: "fail-open", waitedMs: waitedMsOf(existing) }
      }

      if (reply.state === "owned") {
        if (activeSignal?.aborted) {
          // The caller stopped listening while the grant was on its way, so nothing would ever
          // settle this lease. A local one is given back now; a remote one lapses on its TTL.
          if (store.kind === "local" && store.release !== undefined) {
            await store.release(cobuildId, owner).catch(() => undefined)
          }
          if (waitStates.delete(label)) counts.dropped += 1
          return { _tag: "aborted" }
        }
        counts.owned += 1
        const waitedMs = waitedMsOf(existing)
        if (existing !== undefined && existing.attempts > 0) {
          counts.takeovers += 1
          options.log(`${label}  cobuild lease acquired after ${formatDuration(waitedMs)}`)
        }
        const lease = startLease({
          store,
          cobuildId,
          owner,
          settings,
          acquiredAtMono: sentMono,
          acquiredAtWall: sentWall,
          scope: policy.scope,
          shareFailure: policy.scope === "attempt",
          signal: sessionSignal,
          onLost: () => noteLeaseLost(label)
        })
        return {
          _tag: "run",
          lease,
          allowRemotePublish: store.kind === "remote" || unfencedPublish,
          mode: store.kind,
          waitedMs
        }
      }

      if (reply.state === "busy") {
        const state = ensureWaitState(label, key, cobuildId, unfencedPublish)
        state.waitStartedAt ??= sentMono
        state.attempts += 1
        const elapsed = waitedMsOf(state)
        const budget = budgetOf(timeoutMs)
        if (elapsed >= budget) {
          counts.failOpens += 1
          options.log(`${label}  cobuild wait budget exceeded (${formatDuration(elapsed)}); running locally`)
          return {
            _tag: "run",
            lease: undefined,
            allowRemotePublish: publishUnleased,
            mode: "fail-open",
            waitedMs: elapsed
          }
        }
        if (!state.busyLogged) {
          state.busyLogged = true
          options.log(`${label}  cobuild busy; waiting (${store.kind})`)
        }
        return { _tag: "defer", retryAfterMs: clampDelay(reply.retryAfterMs, budget - elapsed) }
      }

      if (reply.state === "finished") {
        const state = ensureWaitState(label, key, cobuildId, unfencedPublish)
        state.sawFinished = true
        state.finishedMode = store.kind
        return { _tag: "finished", mode: store.kind, waitedMs: waitedMsOf(state) }
      }

      if (reply.state === "failed") {
        const waitedMs = waitedMsOf(existing)
        if (policy.scope === "domain") {
          // Cross-commit domains never short-circuit on another commit's failure:
          // run independently so transient or foreign failures never poison later SHAs.
          counts.failOpens += 1
          options.log(`${label}  cobuild domain reported prior failure; running independently`)
          return {
            _tag: "run",
            lease: undefined,
            allowRemotePublish: publishUnleased,
            mode: "fail-open",
            waitedMs
          }
        }
        waitStates.delete(label)
        counts.sharedFailures += 1
        return { _tag: "failed", mode: store.kind, waitedMs }
      }

      counts.failOpens += 1
      return {
        _tag: "run",
        lease: undefined,
        allowRemotePublish: publishUnleased,
        mode: "fail-open",
        waitedMs: waitedMsOf(existing)
      }
    },
    onFinishedWithoutHit({ label, mode, timeoutMs }): EnterDecision {
      const state = waitStates.get(label)
      if (state === undefined) {
        counts.failOpens += 1
        options.log(`${label}  cobuild finished with no verified cache hit; running locally`)
        return { _tag: "run", lease: undefined, allowRemotePublish: mode !== "remote", mode: "fail-open", waitedMs: 0 }
      }
      state.waitStartedAt ??= settings.now()
      state.finishedMisses += 1
      const elapsed = waitedMsOf(state)
      const budget = budgetOf(timeoutMs)
      if (state.finishedMisses <= settings.finishedMissRetries && elapsed < budget) {
        return { _tag: "defer", retryAfterMs: clampDelay(settings.finishedMissDelayMs, budget - elapsed) }
      }
      waitStates.delete(label)
      counts.failOpens += 1
      options.log(`${label}  cobuild finished with no verified cache hit; running locally`)
      return {
        _tag: "run",
        lease: undefined,
        allowRemotePublish: mode !== "remote" && state.unfencedPublish,
        mode: "fail-open",
        waitedMs: elapsed
      }
    },
    noteWaitedHit(label): number | undefined {
      const state = waitStates.get(label)
      if (state === undefined || (state.attempts === 0 && state.finishedMisses === 0 && !state.sawFinished)) {
        return undefined
      }
      const waitedMs = waitedMsOf(state)
      waitStates.delete(label)
      counts.waitedHits += 1
      options.log(`${label}  cobuild hit after ${formatDuration(waitedMs)}`)
      return waitedMs
    },
    clearWait(label): void {
      waitStates.delete(label)
    },
    noteLeaseLost,
    summaryLine(): string | undefined {
      const parts: Array<string> = []
      if (counts.owned > 0) parts.push(`${counts.owned} owned`)
      if (counts.takeovers > 0) parts.push(`${counts.takeovers} takeover`)
      if (counts.waitedHits > 0) parts.push(`${counts.waitedHits} waited-hit`)
      if (counts.sharedFailures > 0) parts.push(`${counts.sharedFailures} shared-fail`)
      if (counts.failOpens > 0) parts.push(`${counts.failOpens} fail-open`)
      if (counts.leaseLosses > 0) parts.push(`${counts.leaseLosses} lease-lost`)
      if (counts.dropped > 0) parts.push(`${counts.dropped} dropped`)
      return parts.length === 0 ? undefined : `smthrs: cobuild: ${parts.join(", ")}`
    }
  }
}
