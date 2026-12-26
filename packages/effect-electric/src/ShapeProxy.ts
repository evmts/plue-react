/**
 * A server-side proxy for Electric shape requests, as an `effect/http`
 * handler.
 *
 * A browser that syncs with Electric should reach it through your own server,
 * so Electric's URL and secret stay there and the server, not the browser,
 * decides what a request may read. `make` returns a handler for one shape.
 * Mount it on a route such as `GET /api/shapes/items`. It:
 *
 * - forwards only the Electric client's protocol parameters, so a browser
 *   can follow the shape but not change it;
 * - sets the table, and optionally a `where`, its `params` and the `columns`
 *   a browser receives, from the host, fixed or decided per request; a host
 *   that can't decide refuses the request (`Refused`) rather than serve
 *   another shape under the same URL;
 * - drops every other parameter, subset requests' (`subset__*`) included, so
 *   a browser reads the whole shape or nothing;
 * - refuses SSE on no-store shapes or with a row-access guard, so one authorization cannot admit an
 *   unbounded stream; long polls authorize again on their next request;
 * - adds Electric's `secret`, as a parameter or a bearer token, and Electric
 *   Cloud's `source_id`;
 * - sends one canonical URL per request (parameters sorted by name, each
 *   encoded once), so the same shape at the same point of its log is the same
 *   URL whatever order the browser sent, for a cache between the proxy and
 *   Electric to key on;
 * - calls Electric with the host's `Upstream` client when it provides one,
 *   for example a platform's private binding to Electric's gateway;
 * - tells browsers and CDNs not to keep a response (`cache-control: private,
 *   no-store`), unless the host opts a public shape in with `cache`; a shape
 *   with a row-access guard is never kept, whatever `cache` says;
 * - records one span, one log line and one count per request with plain
 *   Effect, so the host's own logger, tracer and metric exporters pick them up.
 *
 * @since 0.1.0
 */

import * as Clock from "effect/Clock"
import * as Config from "effect/Config"
import * as Context from "effect/Context"
import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Metric from "effect/Metric"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { type Outcome, proxyResponse, type Reason } from "./internal/Response.ts"

/**
 * Where Electric is, and the credentials the proxy adds to every request.
 * `url` is Electric's origin; the proxy calls its `/v1/shape`.
 *
 * @category models
 * @since 0.1.0
 */
export interface Connection {
  readonly url: string
  /** Electric's secret, sent as `secretAs` says. */
  readonly secret?: Redacted.Redacted<string> | undefined
  /**
   * How `secret` is sent: `"parameter"` (the default) or `"bearer"`.
   *
   * @since 0.2.0
   */
  readonly secretAs?: SecretAs | undefined
  /** Electric Cloud's source id, sent as `source_id`. */
  readonly sourceId?: string | undefined
}

/**
 * How the proxy sends Electric's secret.
 *
 * - `"parameter"`, the default: as Electric's `secret` query parameter, the
 *   only way Electric itself takes it.
 * - `"bearer"`: as `authorization: Bearer <secret>`, for an Electric behind
 *   your own gateway that checks the header and doesn't pass it on. A URL is
 *   what platforms log and trace (Cloudflare's invocation logs and its
 *   subrequest spans' `url.full` and `url.query`); an `authorization` header
 *   is not.
 *
 * @category models
 * @since 0.2.0
 */
export type SecretAs = "parameter" | "bearer"

/**
 * The shape every request reads, chosen by the host. `where` and `params`
 * narrow it for every request, for example to one account's rows, and
 * `columns` to the columns a browser may see.
 *
 * @category models
 * @since 0.1.0
 */
export interface Shape {
  readonly table: string
  readonly where?: string | undefined
  /** The values of `where`'s `$1`, `$2`, ... placeholders, keyed `"1"`, `"2"`, ... */
  readonly params?: Readonly<Record<string, string>> | undefined
  /**
   * The only columns Electric sends, sent as `columns`; every column when
   * omitted. Name each as Electric quotes it, and include the primary key.
   * A column added to the table later stays on the server until the host
   * lists it.
   *
   * @since 0.2.0
   */
  readonly columns?: ReadonlyArray<string> | undefined
}

/**
 * Whether a browser or CDN may keep a shape's responses.
 *
 * - `"no-store"`, the default: every response carries `cache-control:
 *   private, no-store`, and Electric's `cache-control`, `etag`,
 *   `last-modified`, `age`, `surrogate-control`, `cdn-cache-control` and
 *   `expires` are dropped. Use it
 *   for every shape whose rows depend on who asks: a `where` built from the
 *   session, or a shape served only after a session check. The browser's URL
 *   doesn't name the person, so a cached response would answer the next
 *   person in that browser, or anyone after sign-out.
 *   SSE requests are refused with 400 (503 with `rowAccess`): a session check authorizes one finite
 *   response, never an unbounded stream. Use long polling instead.
 * - `"public"`: Electric's caching headers pass through, for a shape that is
 *   the same for everyone and served without a session check. A shape with
 *   `rowAccess` is served as `"no-store"` even so: its rows depend on who
 *   asks, and a cache would answer the next person without asking the guard.
 *
 * @category models
 * @since 0.2.0
 */
export type Cache = "no-store" | "public"

/**
 * A host's refusal to serve a shape for one request, from a `shape` Effect:
 * `401` signed out, `403` not allowed, `503` when the host can't tell right
 * now, for example because its session store is down. The proxy answers it
 * without calling Electric, with `retry-after: retryAfter` (seconds) when
 * set.
 *
 * Refuse rather than serve a narrower shape under the same URL. A device
 * holds the shape's `handle` and `offset`, and a definition that changes
 * under them makes Electric answer `409 must-refetch`, which empties the
 * device's copy. On a refusal the device keeps its rows: an Electric
 * collection retries a `503` under its sync policy and stops on a `401` or
 * `403`.
 *
 * @category errors
 * @since 0.2.0
 */
export class Refused extends Data.TaggedError("Refused")<{
  readonly status: 401 | 403 | 503
  readonly retryAfter?: number | undefined
  /** The failed dependency when the host cannot decide access; defaults to `access`. */
  readonly upstream?: "database" | "access" | undefined
}> {}

/**
 * Everything `make` needs: Electric's connection, the shape, whether its
 * responses may be kept (`cache`, default `"no-store"`), and optionally the
 * name of its span and log line (default `electric.shape`) and the counter it
 * updates (default `electric_shape_requests`).
 *
 * `shape` is fixed, or an Effect that decides it for each request, after the
 * method check and before Electric is called, and may fail with `Refused`.
 * Its requirements `R` become the handler's.
 *
 * @category models
 * @since 0.1.0
 */
export interface Options<R = never> extends Connection {
  readonly shape: Shape | Effect.Effect<Shape, Refused, R>
  /**
   * Guard cached JSON log values against current authorization. Pair with a stable database projection so changes
   * withheld during uncertainty are emitted again on recovery. Deletes carry only the named primary keys, and no
   * message carries `old_value`: a row's earlier values were never shown to `allows`.
   * SSE is refused with this guard; finite long polls retain their handle, offset and control messages.
   * Every response is `private, no-store` without Electric's validators, whatever `cache` says. A successful answer
   * other than a 200 JSON log or a bodyless 204, 205 or 304 is a bodyless 502: the guard never saw its rows.
   * So is a 200 whose body is larger than `maxGuardedBodyBytes`.
   */
  readonly rowAccess?: {
    readonly keyColumns: ReadonlyArray<string>
    readonly allows: (value: Readonly<Record<string, unknown>>) => boolean
    /** A denied value with no guaranteed replay transition requires retrying the original cursor. */
    readonly retryIfDenied?: (value: Readonly<Record<string, unknown>>) => boolean
    /** After buffering, including bodyless polls, prepare one current snapshot before allows runs. False/failure retries without a cursor. */
    readonly validate?: Effect.Effect<boolean, Refused, R> | undefined
  } | undefined
  /**
   * Whether a browser or CDN may keep the shape's responses; `"no-store"`
   * unless the host opts a public shape in.
   *
   * @since 0.2.0
   */
  readonly cache?: Cache | undefined
  /**
   * The most bytes of Electric's 200 body a `rowAccess` guard buffers, counted as they arrive and before any JSON is
   * decoded; 16 MiB (`defaultMaxGuardedBodyBytes`) when omitted. A larger body is cancelled and answered with a
   * bodyless, no-store 502 without a cursor, and `allows` is never called. Ignored without `rowAccess`, whose
   * responses stream and are never buffered.
   *
   * @since 0.2.0
   */
  readonly maxGuardedBodyBytes?: number | undefined
  readonly name?: string | undefined
  readonly metric?: Metric.Counter<number> | undefined
}

/**
 * The guarded body limit `make` applies when `Options.maxGuardedBodyBytes` is omitted: 16 MiB.
 *
 * @category models
 * @since 0.2.0
 */
export const defaultMaxGuardedBodyBytes: number = 16 * 1024 * 1024

// The Electric client's protocol parameters: the only browser parameters the proxy forwards. Every other one is
// dropped, a subset request's `subset__*` included.
const protocolParameters: ReadonlyArray<string> = [
  "offset",
  "handle",
  "live",
  "live_sse",
  "experimental_live_sse",
  "cursor",
  "expired_handle",
  "log",
  "cache-buster"
]

/**
 * The `HttpClient` the proxy calls Electric with, when the host provides one;
 * otherwise the proxy uses the request's own `HttpClient`.
 *
 * Provide it when Electric is reached another way than the rest of the
 * host's requests, for example through a platform's private binding to a
 * gateway in front of Electric, while every other call keeps the host's
 * `HttpClient`.
 *
 * @category services
 * @since 0.2.0
 */
export class Upstream extends Context.Service<Upstream, HttpClient.HttpClient>()(
  "@smthrs/effect-electric/ShapeProxy/Upstream"
) {}

/**
 * The counter `make` updates when `Options.metric` is omitted:
 * `electric_shape_requests`, by `status` and `live`.
 *
 * @category observability
 * @since 0.1.0
 */
export const defaultMetric: Metric.Counter<number> = Metric.counter("electric_shape_requests", {
  description: "Electric shape requests the proxy answered, by status and live",
  incremental: true
})

/**
 * Responses across all shapes, by the host's fixed name and HTTP status class.
 *
 * @category observability
 * @since 0.1.0
 */
export const responses = Metric.counter("electric_shape_responses", { incremental: true })

/**
 * Reads Electric's connection from `ELECTRIC_URL`, `ELECTRIC_SECRET` (as a
 * redacted value), `ELECTRIC_SECRET_AS` (`parameter` or `bearer`) and
 * `ELECTRIC_SOURCE_ID`. `url` is the default for `ELECTRIC_URL`; without one,
 * `ELECTRIC_URL` is required.
 *
 * @category configuration
 * @since 0.1.0
 */
export const config = (options: { readonly url?: string } = {}): Config.Config<Connection> =>
  Config.all({
    url: options.url === undefined
      ? Config.String("ELECTRIC_URL")
      : Config.String("ELECTRIC_URL").pipe(Config.withDefault(options.url)),
    secret: Config.option(Config.Redacted("ELECTRIC_SECRET")),
    secretAs: Config.option(Config.Literals(["parameter", "bearer"], "ELECTRIC_SECRET_AS")),
    sourceId: Config.option(Config.String("ELECTRIC_SOURCE_ID"))
  }).pipe(Config.map(({ url, secret, secretAs, sourceId }) => ({
    url,
    secret: Option.getOrUndefined(secret),
    secretAs: Option.getOrUndefined(secretAs),
    sourceId: Option.getOrUndefined(sourceId)
  })))

/** What a `"no-store"` shape's every response says instead. */
const noStore = { "cache-control": "private, no-store" } as const

/**
 * The handler for one shape. Requires the `HttpServerRequest` it answers and
 * the `HttpClient` it calls Electric with, unless the context holds an
 * `Upstream`, which the proxy calls instead.
 *
 * - `GET` only; another method is 405.
 * - The browser's parameters outside the Electric client's protocol are
 *   dropped, never forwarded: the shape's own (`table`, `where`, `params`,
 *   `columns`, `replica`), the credentials, and a subset request's
 *   `subset__*`.
 * - Electric's URL is canonical: the first value of each protocol parameter
 *   and the host's shape and credentials, sorted by name and each encoded
 *   once, so two requests for the same shape at the same `handle`, `offset`
 *   and `cursor` send the same URL, and two different shapes never do.
 * - A `shape` Effect that fails with `Refused` is answered with its status,
 *   and Electric is never called.
 * - An SSE opt-in (`live_sse` or `experimental_live_sse`, present with a
 *   first value other than `"false"`) is 503 with `rowAccess`, otherwise 400
 *   unless `cache` is `"public"`, without calling Electric. Long polling
 *   checks access per request.
 * - A request URL that does not parse is 400, without calling Electric.
 * - Electric unreachable is 502, and Electric's own 401 or 403, or a redirect,
 *   is a no-store 503 with its body cancelled, so an outward 401 or 403 is only
 *   ever the host's. A fetch transport is told not to follow a redirect
 *   (`redirect: "manual"`), so Electric's secret never reaches its target. Otherwise Electric's status, headers and body stream back.
 * - With `rowAccess`, Electric's 200 is filtered by the guard and stripped of
 *   every `old_value`; any other successful answer with a body, a 206
 *   included, is a bodyless 502 with its body cancelled, and so is a 200 body
 *   larger than `maxGuardedBodyBytes` (16 MiB unless set), before it is
 *   decoded and without calling the guard.
 * - A refusal, and unless `cache` is `"public"` without `rowAccess` every
 *   other response, a 405 and a 502 included, carries `cache-control: private,
 *   no-store` in place of Electric's caching headers. Electric's `cursor` and
 *   `cache-buster` already keep its protocol correct without a cache.
 *
 * Each request records one span, `name`, and once its body has ended one log
 * line, `name`, and one count on `metric`. None of them carries the secret, a
 * where clause or a parameter value, and neither does the HTTP client's span
 * for the call to Electric: its `url.full` and `url.query` show each as
 * `REDACTED`.
 *
 * @category handlers
 * @since 0.1.0
 */
export const make = <R = never>(
  options: Options<R>
): Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  never,
  HttpServerRequest.HttpServerRequest | HttpClient.HttpClient | R
> => {
  const name = options.name ?? "electric.shape"
  const metric = options.metric ?? defaultMetric
  const shapeUrl = new URL("/v1/shape", options.url).toString()
  // A row-filtered body depends on who asks, and the URL does not name them: a cache would answer the next person
  // without running `validate` or `allows`, so a guarded shape is never kept, whatever `cache` says.
  const keeps = options.cache === "public" && options.rowAccess === undefined
  const own = keeps ? {} : noStore

  /** Records a request once it has ended: its count and one log line. */
  const record = (request: {
    readonly status: number
    readonly live: boolean
    readonly phase: "first" | "catch-up" | "live"
    readonly startedAt: number
    readonly bytes: number
    readonly outcome: Outcome
    readonly correlationId: string
    readonly upstream: string
    readonly reason?: Reason | undefined
  }) =>
    Effect.gen(function*() {
      const { status, live, phase, bytes, outcome } = request
      const { correlationId, upstream, reason } = request
      const refusal: Readonly<Record<string, string>> = reason === undefined ? {} : { reason }
      const statusClass = `${Math.floor(status / 100)}xx`
      yield* Metric.update(Metric.withAttributes(responses, { name, statusClass, ...refusal }), 1)
      const durationMs = (yield* Clock.currentTimeMillis) - request.startedAt
      yield* Metric.update(Metric.withAttributes(metric, { status: String(status), live: String(live), ...refusal }), 1)
      const level = status >= 500 || outcome === "failed"
        ? "Error"
        : status >= 400 && outcome !== "aborted"
        ? "Warn"
        : "Info"
      yield* Effect.logWithLevel(level)(name).pipe(
        Effect.annotateLogs({
          ...refusal,
          route: name,
          correlationId,
          upstream,
          status,
          statusClass,
          live,
          phase,
          durationMs,
          bytes,
          outcome
        })
      )
    })

  return Effect.gen(function*() {
    const span = yield* Effect.orDie(Effect.currentSpan)
    const correlationId = span.spanId
    const ownHeaders = { ...own, "x-request-id": correlationId }
    const request = yield* HttpServerRequest.HttpServerRequest
    const startedAt = yield* Clock.currentTimeMillis
    // A request target that is no URL has no parameters to read; it is refused below, once it can be recorded.
    const parsed = URL.canParse(request.url, "http://localhost")
    const incoming = parsed ? new URL(request.url, "http://localhost").searchParams : new URLSearchParams()
    const live = incoming.get("live") === "true"
    const sse = ["live_sse", "experimental_live_sse"].some((key) => incoming.has(key) && incoming.get(key) !== "false")
    const phase = live ? "live" : incoming.get("offset") === "-1" ? "first" : "catch-up"
    const answered = (status: number, upstream: string) =>
      Effect.annotateCurrentSpan({
        "http.response.status_code": status,
        "electric.shape.live": live,
        "electric.shape.phase": phase,
        route: name,
        correlationId,
        upstream
      })
    const ended = (status: number, upstream: string, outcome: Outcome = "complete", reason?: Reason) =>
      Effect.andThen(
        answered(status, upstream),
        record({ status, live, phase, startedAt, bytes: 0, outcome, correlationId, upstream, reason })
      )

    if (!parsed) {
      yield* ended(400, "proxy")
      return HttpServerResponse.empty({ status: 400, headers: { ...ownHeaders, ...noStore } })
    }

    if (request.method !== "GET") {
      yield* ended(405, "proxy")
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET", ...ownHeaders } })
    }

    if (options.rowAccess !== undefined && sse) {
      yield* ended(503, "access", "complete", "sse_refused")
      return HttpServerResponse.empty({ status: 503, headers: { ...ownHeaders, "retry-after": "5" } })
    }

    const decided = yield* Effect.result(Effect.isEffect(options.shape) ? options.shape : Effect.succeed(options.shape))
      .pipe(
        Effect.catchDefect(() => Effect.succeed(undefined)),
        Effect.onInterrupt(() => ended(499, "access", "aborted"))
      )
    if (decided === undefined) {
      yield* ended(500, "access")
      return HttpServerResponse.empty({ status: 500, headers: ownHeaders })
    }
    if (Result.isFailure(decided)) {
      const { status, retryAfter } = decided.failure
      yield* ended(
        status,
        decided.failure.upstream ?? "access",
        "complete",
        status === 503 ? "shape_refused" : undefined
      )
      return HttpServerResponse.empty({
        status,
        headers: {
          ...noStore,
          "x-request-id": correlationId,
          ...(retryAfter === undefined ? {} : { "retry-after": String(retryAfter) })
        }
      })
    }
    const shape = decided.success

    // A protected shape's access decision admits one finite response. SSE can keep sending new rows forever
    // after that decision expires or access is removed. Only explicitly public shapes may opt into SSE.
    // Match the first-value rule below, and fail closed on malformed opt-ins as well as `true`.
    if (!keeps && sse) {
      yield* ended(400, "proxy")
      return HttpServerResponse.empty({ status: 400, headers: ownHeaders })
    }

    // The first value of each protocol parameter, then the host's shape and credentials. The two sets of names never
    // overlap, so every name appears once and sorting them gives one URL per request whatever the browser's order.
    const parameters: Array<readonly [string, string | Redacted.Redacted<string>]> = []
    for (const [key, value] of incoming) {
      if (protocolParameters.includes(key) && !parameters.some(([name]) => name === key)) parameters.push([key, value])
    }
    parameters.push(
      ["table", shape.table],
      // Redacted, so the client span's `url.full` and `url.query`, and a failed request's error, show
      // `where=REDACTED` and `params[1]=REDACTED`: a predicate and its values can name a person or carry their
      // content. The request carries the values.
      ...(shape.where === undefined ? [] : [["where", Redacted.make(shape.where)] as const]),
      ...Object.entries(shape.params ?? {}).map(([key, value]) => [`params[${key}]`, Redacted.make(value)] as const),
      ...(shape.columns === undefined ? [] : [["columns", shape.columns.join(",")] as const]),
      // Redacted likewise: the span shows `secret=REDACTED`; the request carries the value.
      ...(options.secret === undefined || options.secretAs === "bearer" ? [] : [["secret", options.secret] as const]),
      ...(options.sourceId === undefined ? [] : [["source_id", options.sourceId] as const])
    )
    parameters.sort(([a], [b]) => (a < b ? -1 : 1))
    // Keep the gateway's record joinable to this proxy's response, including a gateway refusal before Electric runs.
    // Generated here, never copied from a browser header or added to a cache-key URL.
    let upstream = HttpClientRequest.get(shapeUrl).pipe(HttpClientRequest.setHeader("x-request-id", correlationId))
    for (const [key, value] of parameters) upstream = HttpClientRequest.appendUrlParam(upstream, key, value)
    // The client span records an `authorization` header redacted.
    if (options.secret !== undefined && options.secretAs === "bearer") {
      upstream = HttpClientRequest.bearerToken(upstream, options.secret)
    }

    const injected = yield* Effect.serviceOption(Upstream)
    const client = Option.isSome(injected) ? injected.value : yield* HttpClient.HttpClient
    // The request carries Electric's secret. A fetch that followed a redirect would send it on to an origin the host
    // never named, and hand back that origin's answer as Electric's, so the transport is told not to follow one,
    // keeping every other fetch option the host set. The redirect itself is refused below.
    const hostInit = yield* Effect.serviceOption(FetchHttpClient.RequestInit)
    const response = yield* client.execute(upstream).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { ...Option.getOrUndefined(hostInit), redirect: "manual" }),
      Effect.option,
      // The browser went away before Electric answered, as it does with a live request it no longer needs.
      Effect.onInterrupt(() => ended(499, "electric", "aborted"))
    )
    if (Option.isNone(response)) {
      yield* ended(502, "electric")
      return HttpServerResponse.empty({ status: 502, headers: ownHeaders })
    }
    // Electric refusing this proxy is a bad deploy (its secret, its gateway), and says nothing of the person asking: a
    // browser reads an outward 401 or 403 as the host's own decision (`Refused`). A redirect is no answer either: the
    // browser's fetch follows it by default, to a target whose 403 would skip this. A redirect the transport did not
    // follow arrives as its 3xx, or as the status 0 a browser gives an opaque redirect. Each stays a retryable
    // failure, never cached, and its body is cancelled, so a bad deploy's retries hold no upstream connection open.
    const upstreamStatus = response.value.status
    if (
      upstreamStatus === 401 || upstreamStatus === 403 || upstreamStatus === 0 ||
      (upstreamStatus >= 300 && upstreamStatus < 400 && upstreamStatus !== 304)
    ) {
      yield* Stream.runDrain(response.value.stream).pipe(Effect.timeout("10 millis"), Effect.ignore)
      yield* ended(503, "electric", "complete", "electric_unavailable")
      return HttpServerResponse.empty({ status: 503, headers: { "retry-after": "5", ...ownHeaders, ...noStore } })
    }
    yield* answered(upstreamStatus, "electric")
    return yield* proxyResponse<R>({
      response: response.value,
      rowAccess: options.rowAccess,
      limit: options.maxGuardedBodyBytes ?? defaultMaxGuardedBodyBytes,
      keeps,
      ownHeaders,
      correlationId,
      ended,
      record: (bytes, outcome, reason) =>
        record({
          status: upstreamStatus,
          live,
          phase,
          startedAt,
          bytes,
          outcome,
          correlationId,
          upstream: "electric",
          reason
        })
    })
  }).pipe(Effect.withSpan(name, { kind: "server" }))
}
