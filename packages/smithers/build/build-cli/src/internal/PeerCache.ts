/**
 * A local check shares only with peers using its deployment and repository.
 * Trust comes from that deployment's split credentials. A prefix partitions
 * honest clients, it does not authorize a writer.
 * @since 1.0.0
 */

import { createHash, createHmac } from "node:crypto"
import type { CachedResult, CacheStore } from "../Cache.ts"
import type { CacheHost } from "../Environment.ts"
import { normalizeOverrideEndpoint, type RemoteCacheAccess } from "../Workspace.ts"

const loginOrigin = "https://smithers.sh"

/** An implicit login must never alter a declared cache or provide a token to it.
 * @category discovery
 * @since 1.0.0
 */
export const hostBinding = (declared: boolean, host: CacheHost | undefined, url: string | undefined) =>
  declared && host?.loginRepo !== undefined ? { host: undefined, url: undefined } : { host, url }

/** Resolve an authenticated, host-bound connection without consulting a repository URL for routing.
 * @category discovery
 * @since 1.0.0
 */
export const connection = (
  host: CacheHost | undefined,
  url: string | undefined,
  repository: string,
  env: Readonly<Record<string, string | undefined>>
): RemoteCacheAccess | undefined => {
  if (
    !host ||
    [
      "CI",
      "GITHUB_ACTIONS",
      "GITHUB_EVENT_NAME",
      "GITHUB_REF",
      "SMITHERS_AGENT",
      "SMTHRS_AGENT_FAKE",
      "SMITHERS_DELEGATE_ACT"
    ].some((key) => env[key] !== undefined) ||
    env["SMITHERS_CACHE_DISCOVERY"] === "0" || env["SMITHERS_CACHE_NAMESPACE"]?.trim()
  ) return undefined
  const endpoint = url?.trim() || (env["SMITHERS_CACHE_DISCOVERY"] === "1" ? "https://build.smithers.sh" : undefined)
  const reader = host.read()?.trim() || host.write()?.trim()
  if (!endpoint || !reader) return undefined
  if (host.loginRepo !== undefined) {
    const declared = repository.toLowerCase().replace(/^git\+/, "").replace(/\.git$/, "")
    if (
      ![
        `https://github.com/${host.loginRepo}`,
        `ssh://git@github.com/${host.loginRepo}`,
        `git@github.com:${host.loginRepo}`
      ].includes(declared)
    ) return undefined
    if (endpoint !== `${loginOrigin}/api/repos/${host.loginRepo}/peer-cache`) return undefined
  }
  const normalized = normalizeOverrideEndpoint(endpoint)
  const digest = createHash("sha256").update(JSON.stringify([normalized, repository])).digest("hex")
  return {
    endpoint: normalized,
    credentials: {
      _tag: "split",
      readTokenEnv: "SMITHERS_CACHE_READ_TOKEN",
      writeTokenEnv: "SMITHERS_CACHE_WRITE_TOKEN"
    },
    readToken: () => host.read()?.trim() ? host.read() : host.write(),
    writeToken: host.write,
    peerScope: `peer-${digest.slice(0, 48)}`,
    // A login has no stable account id on disk. Partition more strictly by
    // bearer so even offline reads after an account switch cannot cross it.
    // A rotated token has a cold local index but can hydrate the same remote key.
    peerLocalPartition: createHmac("sha256", reader).update("smithers-peer-local-v1:" + digest).digest("hex"),
    publishNamespace: undefined,
    enabled: true
  }
}

/** Keep the complete action identity intact and isolate both tiers, including
 * any locally hydrated metadata a subsequent protected run might encounter.
 * Raw blobs remain verified by SHA-256. No peer result can answer a bare key.
 * @category constructors
 * @since 1.0.0
 */
export const scoped = (store: CacheStore, scope: string | undefined): CacheStore => {
  if (scope === undefined) return store
  const scopedKey = (key: string) => `${scope}/${key}`
  return {
    ...store,
    async get(key, options) {
      // Preserve object identity when the caller verified surviving products.
      let seen: CachedResult | undefined
      let restored: CachedResult | undefined
      const restore = (entry: CachedResult) => {
        if (entry !== seen) {
          seen = entry
          restored = Object.freeze({ ...entry, key })
        }
        return restored!
      }
      const present = options?.outputsPresent
      const entry = await store.get(
        scopedKey(key),
        present === undefined ? options : {
          ...options,
          outputsPresent: (value) => present(restore(value))
        }
      )
      return entry === null ? null : restore(entry)
    },
    put: (key, result, options) => store.put(scopedKey(key), { ...result, key: scopedKey(result.key) }, options),
    recordExecutionCost: (observation) =>
      store.recordExecutionCost?.({ ...observation, key: scopedKey(observation.key) })
  }
}
