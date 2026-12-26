/**
 * Electric's fetch adapter. Validate before the client takes a cursor from the headers.
 *
 * @since 0.2.0
 */

import * as Clock from "effect/Clock"
import * as Data from "effect/Data"
import * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Latch from "effect/Latch"
import * as Schedule from "effect/Schedule"
import type { SyncEvent } from "../ElectricCollection.ts"
import { RequestFailed, type Source } from "../ShapeSource.ts"
import * as SyncPolicy from "../SyncPolicy.ts"
import { rowsIn } from "./Batch.ts"

// The headers Electric 1.5.28 requires of a 2xx of the shape's log (`createFetchWithResponseHeadersCheck`). Its client
// sends `live=true` on a live request and no `live` otherwise.
const requiredHeaders = (url: URL): ReadonlyArray<string> => [
  "electric-handle",
  "electric-offset",
  url.searchParams.get("live") === "true" ? "electric-cursor" : "electric-schema"
]

// A 2xx whose body isn't a whole batch (cut short, empty, or not Electric's), or that lacks Electric's headers.
class Unreadable extends Data.TaggedError("Unreadable")<{ readonly status: number; readonly bytes: number }> {}

const cursor = (response: Response) => ({
  handle: response.headers.get("electric-handle"),
  offset: response.headers.get("electric-offset")
})

/**
 * Keep retry and wire validation independent of the collection's installation receipts.
 *
 * @private
 * @since 0.2.0
 */
export const requests = (
  options: {
    readonly id: string
    readonly retry?: Schedule.Schedule<unknown, RequestFailed>
    readonly onValidatedResponse?: (response: Response) => Effect.Effect<void>
  },
  source: Source,
  publish: (event: SyncEvent) => Effect.Effect<unknown>,
  accept: (batch: ReturnType<typeof cursor> | undefined) => void
) =>
  Effect.gen(function*() {
    const woken = yield* Latch.make(false)
    // The policy's wait, ended early by `reconnect`.
    const policy = SyncPolicy.respectingRetryAfter(options.retry ?? SyncPolicy.defaultPolicy).pipe(
      Schedule.modifyDelay(({ duration }) =>
        Effect.raceFirst(Effect.sleep(duration), woken.await).pipe(Effect.as(Duration.zero))
      )
    )
    const succeeded = (response: Response) =>
      publish({ _tag: "Succeeded" }).pipe(
        Effect.andThen(() => options.onValidatedResponse?.(response) ?? Effect.void)
      )

    // One request: Electric's response, with a 2xx body read in full and checked first. Electric 1.5.28 takes a
    // response's handle and offset from its headers before it parses the body, so a batch it then can't read would be
    // skipped when the shape restarts (electric-client-offset-bug.md). Such a batch is answered `Unreadable`.
    const attempt = (url: URL, init: RequestInit | undefined) =>
      Effect.gen(function*() {
        const subset = [...url.searchParams.keys()].some((key) => key.startsWith("subset__"))
        const failed = (status?: number) => {
          if (!subset) accept(undefined)
          return publish(status === undefined ? { _tag: "Failed" } : { _tag: "Failed", status })
        }
        yield* publish({ _tag: "Sent" })
        const response = yield* source.request(url.href, { ...init }).pipe(
          Effect.tapError(() => failed())
        )
        yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status })
        if (response.status >= 500 || response.status === 429) {
          // The headers decide the retry. Even cancellation can wait on a stalled producer.
          void response.body?.cancel().catch(() => undefined)
          yield* failed(response.status)
          // Its `retry-after` is the least the policy waits before the next attempt.
          const retryAfterMs = SyncPolicy.retryAfterMs(
            response.headers.get("retry-after"),
            yield* Clock.currentTimeMillis
          )
          return yield* new RequestFailed({ status: response.status, retryAfterMs })
        }
        // Electric reads a 4xx itself.
        if (!response.ok) {
          if (!subset) accept(undefined)
          return response
        }
        // Electric refuses a 2xx of the shape's log without its headers (`MissingHeadersError`): such a response is
        // answered `Unreadable` before Electric sees it, so it is never reported `Succeeded`.
        const headless = !subset && requiredHeaders(url).some((name) => !response.headers.has(name))
        // Older Electric servers answered 204, with no body, when nothing was new.
        if (response.status === 204 && !subset) {
          if (headless) return new Unreadable({ status: response.status, bytes: 0 })
          accept(cursor(response))
          yield* succeeded(response)
          return response
        }
        // A body that breaks off failed on the network.
        const body = yield* Effect.tryPromise({ try: () => response.arrayBuffer(), catch: () => new RequestFailed({}) })
          .pipe(Effect.tapError(() => failed()))
        const rows = rowsIn(body, subset)
        // Content-free: Electric's handle and offset, and counts.
        yield* Effect.annotateCurrentSpan({
          "electric.shape.handle": response.headers.get("electric-handle"),
          "electric.shape.offset": response.headers.get("electric-offset"),
          "electric.shape.bytes": body.byteLength,
          "electric.shape.complete": rows !== undefined,
          ...(rows === undefined ? {} : { "electric.shape.rows": rows })
        })
        if (rows === undefined || headless) return new Unreadable({ status: response.status, bytes: body.byteLength })
        // A subset can finish between network acceptance and installation of a log transaction.
        if (!subset) accept(cursor(response))
        yield* succeeded(response)
        return new Response(body, response)
      }).pipe(Effect.withSpan("electric.shape.request", {
        kind: "client",
        attributes: {
          "electric.collection": options.id,
          "electric.shape.live": url.searchParams.get("live") === "true",
          "electric.shape.request_offset": url.searchParams.get("offset")
        }
      }))

    // A request the policy gave up on goes back to Electric as it failed, so Electric stops the shape. So does an
    // unreadable batch, before Electric takes its offset: `reconnect` sends the same request again.
    const request = (input: RequestInfo | URL, init: RequestInit | undefined) => {
      const url = new URL(String(input))
      if (source.cacheNamespace !== undefined) url.searchParams.delete("smithers-cache-namespace")
      return attempt(url, init).pipe(
        Effect.retry(policy),
        Effect.catch((failure) =>
          failure.status === undefined
            ? Effect.fail(failure)
            : Effect.succeed(new Response(null, { status: failure.status }))
        ),
        Effect.flatMap((answer) => answer instanceof Unreadable ? Effect.fail(answer) : Effect.succeed(answer))
      )
    }
    return { request, woken }
  })
