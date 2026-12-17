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
import { cobuildKey, type CobuildStore, contextEnvName, normalizeContext } from "./CobuildProtocol.ts"
import { makeRemoteStore } from "./CobuildRemoteStore.ts"
import type { PackageNode } from "./PackageOptions.ts"
import * as RulePolicy from "./RulePolicy.ts"

export { defaultSettings, type Lease, Services, type Settings } from "./CobuildLease.ts"
export { type LocalStoreOptions, openLocalStore } from "./CobuildLocalStore.ts"
export {
  type CobuildAnswer,
  cobuildKey,
  type CobuildOp,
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
  isCobuildId,
  isOwnerNonce,
  newOwnerNonce,
  normalizeContext,
  type NormalizedContext,
  type StoreResult
} from "./CobuildProtocol.ts"
export { makeRemoteStore, type RemoteStoreOptions } from "./CobuildRemoteStore.ts"

/**
 * Reports whether the resolved remote cache has trusted write authority for
 * remote cobuild coordination. Pull-request / namespaced jobs and read-only
 * credentials stay strictly read-only on the remote tier.
 *
 * @category guards
 * @since 1.0.0
 */
export const canUseRemoteCobuild = (remoteCache: Workspace.RemoteCacheAccess | undefined): boolean => {
  if (remoteCache === undefined || remoteCache.enabled === false) return false
  if (remoteCache.publishNamespace !== undefined) return false
  if (remoteCache.endpoint.trim() === "") return false
  try {
    const token = remoteCache.writeToken()
    return typeof token === "string" && token.trim() !== ""
  } catch {
    return false
  }
}

/**
 * Inputs evaluated by {@link isEligibleNode}.
 *
 * @category models
 * @since 1.0.0
 */
export interface EligibilityContext {
  readonly readCache: boolean
  readonly heldBack: boolean
  readonly remotelyPublishable: boolean
}

const excludedFamilies: ReadonlySet<PackageNode["family"]> = new Set([
  "outward",
  "service",
  "agent",
  "repository",
  "refused",
  "value",
  "fetch",
  "container",
  "bundler"
])

const excludedRules: ReadonlySet<string> = new Set([
  "Go.ModDownload",
  "Owners.Codeowners",
  "Owners.Tree",
  "Github.CiGen",
  "Github.Setup",
  "Github.Workflow",
  "Git.Commit",
  "Git.Submodules",
  "Git.Submodule",
  "ImportClosure",
  "Overlay",
  "Cargo.Fetch",
  "Install",
  "Memory.Retain",
  "Materialize",
  "Clean",
  "Shell.Run",
  "Shell.Diff",
  "Changesets.Version",
  "Go.Lint",
  "Go.Generate",
  "Go.Packages",
  "Npm.Published",
  "Npm.Downstream",
  "Cron"
])

/**
 * Reports whether `node` is a deterministic, declared-input, side-effect-free
 * target whose full cache key is known before execution and therefore eligible
 * for cobuild coordination.
 *
 * @category guards
 * @since 1.0.0
 */
export const isEligibleNode = (node: PackageNode, context: EligibilityContext): boolean => {
  if (!context.readCache || !node.cacheable || context.heldBack) return false
  if (node.refusal !== undefined) return false
  if (node.observed !== undefined) return false
  if (node.machine !== undefined) return false
  if (node.mode === "write") return false
  if (node.approval !== undefined) return false
  if (node.secrets.length > 0) return false
  if (node.serviceDeps.length > 0) return false
  if (node.shards > 1) return false
  if (typeof node.sandbox === "object" && node.sandbox.network !== undefined && node.sandbox.network !== false) {
    return false
  }
  const policy = RulePolicy.of(node.rule)
  if (policy.outward === true || policy.service === true || policy.attended === true) return false
  if (excludedFamilies.has(node.family) || excludedRules.has(node.rule)) return false
  if (node.rule === "Generate" && (node.emit !== undefined || node.mode !== "check")) return false
  if (node.rule === "Foundry.Fmt" && node.mode !== "check") return false
  if (node.lane?.kind === "cargo" && node.lane.commands.length === 0) return false
  // An attempt can fall back to an unconfined run. Its failure cannot answer
  // for a peer, even on a host capable of enforcing the initial attempt.
  if (node.evidence !== undefined && (node.evidence.mode !== "declared" || !context.remotelyPublishable)) return false
  return true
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
  readonly context: string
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
}

/**
 * Opens a cobuild session when `SMITHERS_COBUILD_CONTEXT` is explicitly set to
 * a valid non-empty attempt identifier; returns `undefined` when unset so runs
 * without it have zero behavior changes.
 *
 * @category constructors
 * @since 1.0.0
 */
export const openSession = (options: OpenSessionOptions): Session | undefined => {
  const normalized = normalizeContext(options.environment[contextEnvName])
  if (normalized.kind === "unset") return undefined
  if (normalized.kind === "invalid") {
    options.warn(`smthrs: invalid ${contextEnvName} (${normalized.reason}); cobuild disabled`)
    return undefined
  }
  const context = normalized.value
  const settings = options.settings
  const remoteEligible = canUseRemoteCobuild(options.remoteCache)

  let remoteStore: CobuildStore | undefined
  if (remoteEligible && options.remoteCache !== undefined) {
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
      busyRetryMs: settings.busyRetryMs,
      staleLockMs: settings.staleLockMs,
      now: settings.wallNow
    })

  const waitStates = new Map<string, WaitState>()
  const leaseLostLogged = new Set<string>()
  const counts = {
    owned: 0,
    waitedHits: 0,
    sharedFailures: 0,
    failOpens: 0,
    leaseLosses: 0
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
    context,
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
      if (signal?.aborted) return { _tag: "aborted" }
      const existing = getWaitState(label, key)
      const cobuildId = existing?.cobuildId ?? cobuildKey(context, key)
      const owner = settings.newOwner()
      const remoteDisabled = remotePublishable && remoteStore !== undefined
        ? remoteStore.disabledReason?.()
        : undefined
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
      const reply = await store.send(cobuildId, "acquire", owner, signal)
      if (!reply.ok) {
        if (reply.kind === "aborted") return { _tag: "aborted" }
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
        if (signal?.aborted) {
          // The caller stopped listening while the grant was on its way, so nothing would ever
          // settle this lease. A local one is given back now; a remote one lapses on its TTL.
          if (store.kind === "local" && store.release !== undefined) {
            await store.release(cobuildId, owner).catch(() => undefined)
          }
          return { _tag: "aborted" }
        }
        counts.owned += 1
        const waitedMs = waitedMsOf(existing)
        if (existing !== undefined && existing.attempts > 0) {
          options.log(`${label}  cobuild lease acquired after ${formatDuration(waitedMs)}`)
        }
        const lease = startLease({
          store,
          cobuildId,
          owner,
          settings,
          acquiredAtMono: sentMono,
          acquiredAtWall: sentWall,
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
      if (counts.waitedHits > 0) parts.push(`${counts.waitedHits} waited-hit`)
      if (counts.sharedFailures > 0) parts.push(`${counts.sharedFailures} shared-fail`)
      if (counts.failOpens > 0) parts.push(`${counts.failOpens} fail-open`)
      if (counts.leaseLosses > 0) parts.push(`${counts.leaseLosses} lease-lost`)
      return parts.length === 0 ? undefined : `smthrs: cobuild: ${parts.join(", ")}`
    }
  }
}
