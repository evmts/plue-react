/**
 * The sync policy: how long an Electric collection waits before it sends a
 * shape request again after one failed on the network, or with a 5xx or 429.
 *
 * A policy is an Effect `Schedule`. Each failure steps it with a
 * `RequestFailed` and the collection waits the delay it returns, then sends
 * the request again. `reconnect` ends every wait at once. A schedule that
 * ends gives the failure to Electric, which stops the shape until
 * `reconnect`; the default never ends, so a device that went offline syncs
 * again by itself when it comes back. A response's `retry-after` is the least
 * the collection waits (`respectingRetryAfter`), whatever the policy says.
 *
 * @since 0.1.0
 */

import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Schedule from "effect/Schedule"
import type { RequestFailed } from "./ShapeSource.ts"

/**
 * An exponential backoff: `initial`, doubling to `max`.
 *
 * @category models
 * @since 0.1.0
 */
export interface Backoff {
  readonly initial: Duration.Input
  readonly max: Duration.Input
}

/**
 * Waits `initial`, doubling after each failure in a row up to `max`, forever.
 * Each wait is jittered to between 80% and 120% of its delay
 * (`Schedule.jittered`), so devices that lost the same server don't all come
 * back at the same moment.
 *
 * @category constructors
 * @since 0.1.0
 */
export const backoff = (options: Backoff): Schedule.Schedule<Duration.Duration> => {
  const max = Duration.fromInputUnsafe(options.max)
  return Schedule.exponential(options.initial).pipe(
    Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, max))),
    Schedule.jittered
  )
}

/**
 * The policy an Electric collection uses when given none: 1 second, doubling
 * to 10 seconds, jittered, forever.
 *
 * @category constructors
 * @since 0.1.0
 */
export const defaultPolicy: Schedule.Schedule<Duration.Duration> = backoff({ initial: "1 second", max: "10 seconds" })

/**
 * The longest `retry-after` a collection honors, in milliseconds: 1 minute. A longer one, a server's mistake or
 * another origin's, would leave a device's rows stale for as long; `reconnect` still ends any wait at once.
 *
 * @category constants
 * @since 0.2.0
 */
export const MAX_RETRY_AFTER_MS = 60_000

// Normalize the two obsolete HTTP-date formats to IMF-fixdate. Round-tripping also rejects
// calendar overflows, incorrect weekdays and JavaScript-only formats accepted by Date.parse.
const httpDate = (value: string, nowMs: number) => {
  const obsolete = /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d\d)-(\w{3})-(\d\d) (.{8}) GMT$/
    .exec(value)
  const asctime = /^(\w{3}) (\w{3}) ([ \d]\d) (\d\d:\d\d:\d\d) (\d{4})$/.exec(value)
  let canonical = value
  if (obsolete) {
    const limit = new Date(nowMs).getUTCFullYear() + 50
    const year = limit - ((limit - Number(obsolete[4])) % 100)
    canonical = `${value.slice(0, 3)}, ${obsolete[2]} ${obsolete[3]} ${year} ${obsolete[5]} GMT`
  } else if (asctime) {
    canonical = `${asctime[1]}, ${asctime[3]!.replace(" ", "0")} ${asctime[2]} ${asctime[5]} ${asctime[4]} GMT`
  }
  if (!/^\w{3}, \d\d \w{3} \d{4} \d\d:\d\d:\d\d GMT$/.test(canonical)) return undefined
  const date = new Date(canonical)
  return date.toUTCString() === canonical ? Math.max(0, date.getTime() - nowMs) : undefined
}

/**
 * A `retry-after` header's delay in milliseconds at `nowMs`, from its delay seconds or its HTTP date (RFC 9110
 * §10.2.3), at most `MAX_RETRY_AFTER_MS`; a date already past is 0. Undefined when the header is absent or malformed.
 *
 * @category constructors
 * @since 0.2.0
 */
export const retryAfterMs = (header: string | null | undefined, nowMs: number): number | undefined => {
  const value = header?.trim()
  if (value === undefined || value === "") return undefined
  const ms = /^\d+$/.test(value) ? Number(value) * 1_000 : httpDate(value, nowMs)
  return ms === undefined ? undefined : Math.min(ms, MAX_RETRY_AFTER_MS)
}

/**
 * `policy`, waiting at least each failure's `retryAfterMs` before the next attempt. A 503 from Electric's gateway
 * says how long its object needs (`retry-after: 5`); a policy that retries sooner sends requests that fail again.
 * A failure without one waits the policy's own delay.
 *
 * @category combinators
 * @since 0.2.0
 */
export const respectingRetryAfter = <Out, E, R>(
  policy: Schedule.Schedule<Out, RequestFailed, E, R>
): Schedule.Schedule<Out, RequestFailed, E, R> =>
  Schedule.modifyDelay(policy, ({ duration, input }) =>
    Effect.succeed(
      input.retryAfterMs === undefined ? duration : Duration.max(duration, Duration.millis(input.retryAfterMs))
    ))
