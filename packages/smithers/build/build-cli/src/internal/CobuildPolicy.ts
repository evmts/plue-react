/**
 * Trust-boundary enforcement, scope resolution, and target eligibility for
 * attempt-scoped and cross-commit cooperative builds.
 *
 * @since 1.0.0
 */

import type * as Workspace from "../Workspace.ts"
import {
  cacheNamespaceEnvName,
  type CobuildScope,
  contextEnvName,
  domainEnvName,
  normalizeContext,
  normalizeDomain,
  normalizePublishNamespace
} from "./CobuildProtocol.ts"
import type { PackageNode } from "./PackageOptions.ts"
import * as RulePolicy from "./RulePolicy.ts"

/**
 * Reports whether the resolved remote cache has trusted write authority for
 * remote cobuild coordination. Pull-request / namespaced jobs and read-only
 * credentials stay strictly read-only on the remote tier.
 *
 * @category guards
 * @since 1.0.0
 */
export const canUseRemoteCobuild = (
  remoteCache: Workspace.RemoteCacheAccess | undefined,
  environment?: Readonly<Record<string, string | undefined>> | undefined
): boolean => {
  if (remoteCache === undefined || remoteCache.enabled === false) return false
  if (remoteCache.peerScope !== undefined) return false
  if (normalizePublishNamespace(remoteCache.publishNamespace) !== undefined) return false
  if (environment !== undefined && normalizePublishNamespace(environment[cacheNamespaceEnvName]) !== undefined) {
    return false
  }
  if (remoteCache.endpoint.trim() === "") return false
  try {
    const token = remoteCache.writeToken()
    return typeof token === "string" && token.trim() !== ""
  } catch {
    return false
  }
}

/**
 * Validated coordination policy resolved for one invocation.
 *
 * @category models
 * @since 1.0.0
 */
export interface ResolvedSessionPolicy {
  readonly scope: CobuildScope
  readonly context: string
  readonly domain: string | undefined
  readonly attemptContext: string | undefined
  readonly publishNamespace: string | undefined
  readonly remoteEligible: boolean
}

/**
 * Inputs evaluated by {@link resolveSessionPolicy}.
 *
 * @category models
 * @since 1.0.0
 */
export interface ResolvePolicyOptions {
  readonly environment: Readonly<Record<string, string | undefined>>
  readonly remoteCache: Workspace.RemoteCacheAccess | undefined
  readonly warn: (line: string) => void
}

/**
 * Resolves whether an invocation coordinates within a cross-commit trusted
 * domain (`SMITHERS_COBUILD_DOMAIN`), within a single attempt
 * (`SMITHERS_COBUILD_CONTEXT`), or runs without cobuild coordination.
 *
 * Enforces trust isolation fail-closed:
 * - Any active publish namespace (`remoteCache.publishNamespace` or
 *   `SMITHERS_CACHE_NAMESPACE`) refuses cross-commit domain coordination and
 *   keeps remote cobuild disabled; an explicit attempt context may still
 *   coordinate locally under a namespace-isolated key.
 * - A remote-enabled run lacking trusted write credentials (read-only PR/fork
 *   credentials) refuses cross-commit domain coordination and keeps remote
 *   cobuild disabled.
 *
 * @category guards
 * @since 1.0.0
 */
export const resolveSessionPolicy = (options: ResolvePolicyOptions): ResolvedSessionPolicy | undefined => {
  const publishNamespace = normalizePublishNamespace(options.remoteCache?.publishNamespace) ??
    normalizePublishNamespace(options.environment[cacheNamespaceEnvName])
  const remoteEligible = canUseRemoteCobuild(options.remoteCache, options.environment)
  const readOnlyRemote = options.remoteCache !== undefined && options.remoteCache.enabled !== false && !remoteEligible

  const rawDomain = normalizeDomain(options.environment[domainEnvName])
  const rawContext = normalizeContext(options.environment[contextEnvName])

  if (rawDomain.kind === "invalid") {
    options.warn(`smthrs: invalid ${domainEnvName} (${rawDomain.reason}); cross-commit cobuild disabled`)
  } else if (rawDomain.kind === "valid") {
    if (publishNamespace !== undefined) {
      options.warn("smthrs: cross-commit cobuild disabled under publish namespace; isolated from shared domain")
    } else if (readOnlyRemote) {
      options.warn("smthrs: cross-commit cobuild disabled: trusted write credentials required")
    } else {
      if (rawContext.kind === "invalid") {
        options.warn(`smthrs: invalid ${contextEnvName} (${rawContext.reason}); ignoring attempt context`)
      }
      return {
        scope: "domain",
        context: rawDomain.value,
        domain: rawDomain.value,
        attemptContext: rawContext.kind === "valid" ? rawContext.value : undefined,
        publishNamespace: undefined,
        remoteEligible
      }
    }
  }

  if (rawContext.kind === "unset") return undefined
  if (rawContext.kind === "invalid") {
    options.warn(`smthrs: invalid ${contextEnvName} (${rawContext.reason}); cobuild disabled`)
    return undefined
  }
  return {
    scope: "attempt",
    context: rawContext.value,
    domain: undefined,
    attemptContext: rawContext.value,
    publishNamespace,
    remoteEligible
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
  if (node.uncachedBecause !== undefined) return false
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
