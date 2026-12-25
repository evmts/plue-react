import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { CODE_ALPHABET, CODE_LENGTH } from "../src/bridge/Wire.ts"

export interface Rules {
  readonly lifetimeMs: number
  /** Wrong codes in a row, across every code issued since the last page paired, before the bridge stops. */
  readonly attempts: number
}

export const RULES: Rules = { lifetimeMs: 5 * 60_000, attempts: 5 }

export type Claim = "paired" | "refused" | "exhausted"

/** The one live pairing code: random, single use, short-lived, and closed to guessing. */
export interface Pairing {
  /** A new code. The one before it is dead. */
  readonly issue: Effect.Effect<string>
  /** Spends the live code when `attempt` is it. Anything else counts as a wrong one. */
  readonly claim: (attempt: string) => Effect.Effect<Claim>
}

const digest = (text: string) => createHash("sha256").update(text).digest()

/** 256 is a multiple of the alphabet's 32, so every character is equally likely. */
const random = () => Array.from(randomBytes(CODE_LENGTH), (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("")

export const make = (rules: Rules): Pairing => {
  let live: { readonly digest: Buffer; readonly expiresAt: number } | undefined
  let wrong = 0
  return {
    issue: Effect.map(Clock.currentTimeMillis, (now) => {
      const code = random()
      live = { digest: digest(code), expiresAt: now + rules.lifetimeMs }
      return code
    }),
    claim: (attempt) =>
      Effect.map(Clock.currentTimeMillis, (now) => {
        if (live !== undefined && now < live.expiresAt && timingSafeEqual(live.digest, digest(attempt))) {
          live = undefined
          wrong = 0
          return "paired"
        }
        wrong += 1
        return wrong >= rules.attempts ? "exhausted" : "refused"
      })
  }
}
