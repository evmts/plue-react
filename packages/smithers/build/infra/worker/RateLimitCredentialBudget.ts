/**
 * Rate Limiting adapter for the per-credential budget contract.
 *
 * @since 0.1.0
 */

import { CacheFailure } from "./cache-failure.ts"
import { type CredentialBudget, describeFailure } from "./protocol.ts"

const isBooleanOutcome = (outcome: unknown): outcome is { readonly success: boolean } =>
  typeof outcome === "object" &&
  outcome !== null &&
  typeof (outcome as { readonly success?: unknown }).success === "boolean"

/**
 * Adapts the two Rate Limiting bindings to the per-credential budget contract.
 *
 * Both are keyed by the stage's `scope`, the SHA-256 the handler already
 * computed to classify the credential, and an optional `partitionKey` (derived
 * from `cf-connecting-ip`) so one noisy client IP on a shared credential does
 * not saturate every other client in the same POP. `findMissing` draws on the
 * tighter binding because one probe fans out to up to
 * `maxFindMissingDigests` metered R2 calls. Explicit `{ success: false }`
 * throttling returns `429`, while binding errors or malformed platform
 * outcomes log safely and fail open so binding hiccups never take down the
 * cache.
 *
 * @category constructors
 * @since 0.1.0
 */
export const makeCredentialBudget = (
  requests: RateLimit,
  findMissing: RateLimit,
  scope: string
): CredentialBudget => ({
  async charge(credentialDigest, route, _signal, partitionKey) {
    const binding = route === "findMissing" ? findMissing : requests
    // The digest is fixed-width hex, so separators are unambiguous.
    const key = partitionKey === undefined
      ? `${scope}/${credentialDigest}`
      : `${scope}/${credentialDigest}/${partitionKey}`
    try {
      const outcome = await binding.limit({ key })
      if (isBooleanOutcome(outcome)) return outcome.success
      console.warn(
        describeFailure(
          new CacheFailure("RATE_LIMIT_INVALID", "credentialBudget.charge", "rate limit returned non-boolean outcome")
        )
      )
      return true
    } catch (cause) {
      console.warn(
        describeFailure(
          new CacheFailure("RATE_LIMIT_FAILED", "credentialBudget.charge", "rate limit binding failed", { cause })
        )
      )
      return true
    }
  }
})
