/**
 * A read-only git smart HTTP proxy: the forge a sandbox clones and fetches
 * through, with the credential added outside the sandbox.
 *
 * A sandbox's guest holds no credential. Its remote is the proxy's own URL,
 * such as `http://forge.smithers.internal/<owner>/<name>`, and every request
 * it sends there reaches {@link uploadPack}, which:
 *
 * - admits only the two requests a clone or fetch makes:
 *   `GET …/info/refs?service=git-upload-pack` and `POST …/git-upload-pack`,
 *   protocol v0 or v2. Everything else, a push (`git-receive-pack`)
 *   included, is refused with 403 before anything is sent;
 * - sends it to the {@link GitRemote.Upstream} the host chose, which fixes
 *   the repository: the repository named in the guest's path is ignored;
 * - forwards only the headers git needs (`Content-Type`, `Content-Encoding` of
 *   the guest's own body, `Accept`, `Git-Protocol`), never the guest's own
 *   `Authorization`, and adds the upstream's credential;
 * - asks the upstream for an uncompressed answer (`Accept-Encoding:
 *   identity`) and streams it back with only its `Content-Type` and
 *   `Cache-Control`: the host's `fetch` decodes a compressed answer anyway
 *   (GitHub gzips `info/refs`), so a `Content-Encoding` passed on would name
 *   an encoding the bytes no longer have;
 * - never follows a redirect, which would carry the credential to an origin
 *   the host never chose: an upstream that answers 3xx is a 502 to the guest.
 *
 * Code Storage's guide to proxying git with your own auth has the same shape
 * (code.storage/docs/guides/proxy-git-with-your-own-auth, read 2026-10-20).
 *
 * Each request is one span, `GitProxy.uploadPack`, with its service and status,
 * ending when the response headers are ready. One count on `git_proxy_requests`
 * by `service` and `outcome` and one log record the full body transfer, so a pack
 * that breaks off counts as `broken`. None carries a credential, a path or bytes.
 *
 * @since 0.2.0
 */

import * as Channel from "effect/Channel"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpBody from "effect/http/HttpBody"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import type * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Metric from "effect/Metric"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import * as GitRemote from "./GitRemote.ts"
import { readAtMost } from "./internal/bounded.ts"
import { isRedirect, withoutRedirects } from "./internal/redirects.ts"
import { execute, openStream } from "./internal/response.ts"
import { negotiation, packet, validBranch } from "./internal/scopedGit.ts"

/**
 * Which part of a fetch a request is: the ref advertisement, or the pack
 * negotiation.
 *
 * @category models
 * @since 0.2.0
 */
export type Service = "info-refs" | "upload-pack"

/**
 * Whether a proxied git answer came from the proxy itself (refusal, scoped ref
 * read, redirect refusal, or upstream transport failure) or from the upstream
 * git remote.
 *
 * @category models
 * @since 0.2.0
 */
export type Source = "proxy" | "upstream"

/**
 * Bounded per-request receipt reported by {@link uploadPack} once the response
 * status is known. Never carries URLs, paths, headers, bodies, or credentials.
 *
 * @category models
 * @since 0.2.0
 */
export interface Observation {
  readonly service: Service | "refused"
  readonly source: Source
  readonly outcome: string
  readonly status: number
}

/**
 * Optional controls for {@link uploadPack}.
 *
 * @category models
 * @since 0.2.0
 */
export interface UploadPackOptions {
  /**
   * Invoked once the proxy decides the response status (immediately for proxy
   * refusals/errors or as soon as upstream headers arrive, before returning the
   * response to the guest). Observer failures are ignored.
   */
  readonly onResponse?: ((observation: Observation) => void) | undefined
}

/**
 * The counter {@link uploadPack} updates once per request:
 * `git_proxy_requests`, by `service` (`info-refs`, `upload-pack`, or
 * `refused`) and `outcome` (`ok`, `refused`, the upstream's status class
 * such as `4xx`, `transport` when it didn't answer, `redirect` when it
 * answered with a redirect, `unsupported_format` for a scoped SHA-256 tip,
 * or `broken` when its answer broke off), once the answer's
 * body has ended.
 *
 * @category observability
 * @since 0.2.0
 */
export const requests: Metric.Counter<number> = Metric.counter("git_proxy_requests", {
  description: "Requests through the read-only git proxy, by service and outcome",
  incremental: true
})

/** The request headers git needs; any other, the guest's `Authorization` included, is dropped. */
const forwardedRequestHeaders: ReadonlyArray<string> = ["content-type", "content-encoding", "accept", "git-protocol"]

/** The response headers the guest gets back: never `Content-Encoding`, which the host's `fetch` has undone. */
const forwardedResponseHeaders: ReadonlyArray<string> = ["content-type", "cache-control"]

/**
 * Which service a request asks for, or `undefined` when the proxy refuses
 * it: only `GET <path>/info/refs?service=git-upload-pack` and
 * `POST <path>/git-upload-pack`.
 *
 * @category routing
 * @since 0.2.0
 */
export const classify = (method: string, url: string): Service | undefined => {
  if (!URL.canParse(url, "http://proxy")) return undefined
  const parsed = new URL(url, "http://proxy")
  if (method === "GET" && parsed.pathname.endsWith("/info/refs")) {
    return parsed.searchParams.size === 1 && parsed.searchParams.get("service") === "git-upload-pack"
      ? "info-refs"
      : undefined
  }
  if (method === "POST" && parsed.pathname.endsWith("/git-upload-pack") && parsed.search === "") {
    return "upload-pack"
  }
  return undefined
}

const statusClass = (status: number) => `${Math.floor(status / 100)}xx`

/**
 * Answers one request from a guest by sending it to `upstream` with its
 * credential, or refuses it with 403. An optional `branch` confines the guest
 * to that branch: discovery negotiates protocol v0 and synthesizes HEAD and
 * that ref only. Fetch permits only its current tip. Scoped access requires
 * a SHA-1 repository. Scoped requests are
 * bounded to 1 MiB after gzip decoding, accept protocol v0 only, and strip haves to
 * avoid exposing other objects through ACKs. Shallow, partial, and thin packs
 * and arbitrary capabilities are refused. A failed scoped ref read is 502.
 * Unscoped upstream failures come back as their
 * status; no answer at all, or a redirect, is 502. Requires the host's `HttpClient`.
 *
 * @category proxy
 * @since 0.2.0
 */
export const uploadPack = (
  request: HttpServerRequest.HttpServerRequest,
  upstream: GitRemote.Upstream,
  branch?: string,
  options?: UploadPackOptions
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const startedAt = yield* Clock.currentTimeMillis
    const service = classify(request.method, request.url)
    const onResponse = options?.onResponse
    const observe = (source: Source, outcome: string, status: number) =>
      onResponse === undefined
        ? Effect.void
        : Effect.sync(() => {
          try {
            onResponse({ service: service ?? "refused", source, outcome, status })
          } catch {
            // Observer failures must not alter the proxied git response.
          }
        })
    const annotate = (status: number) =>
      Effect.annotateCurrentSpan({
        "git.proxy.service": service ?? "refused",
        "http.response.status_code": status
      })
    const record = (outcome: string, status: number) =>
      Effect.gen(function*() {
        const durationMs = (yield* Clock.currentTimeMillis) - startedAt
        yield* Metric.update(Metric.withAttributes(requests, { service: service ?? "refused", outcome }), 1)
        yield* Effect.logWithLevel(outcome === "ok" ? "Info" : "Warn")("git.proxy").pipe(
          Effect.annotateLogs({ service: service ?? "refused", outcome, status, durationMs })
        )
      })
    const done = (outcome: string, status: number) =>
      observe("proxy", outcome, status).pipe(Effect.andThen(annotate(status)), Effect.andThen(record(outcome, status)))
    if (service === undefined) {
      yield* done("refused", 403)
      return HttpServerResponse.empty({ status: 403 })
    }
    let scopedBody: string | undefined
    if (branch !== undefined) {
      const encoding = request.headers["content-encoding"]
      const protocol = request.headers["git-protocol"]
      if (
        !validBranch(branch) ||
        (encoding !== undefined && encoding !== "identity" && encoding !== "gzip" && encoding !== "x-gzip") ||
        (protocol !== undefined && !/^version=[012]$/.test(protocol))
      ) {
        yield* done("refused", 403)
        return HttpServerResponse.empty({ status: 403 })
      }
      const tip = yield* GitRemote.ref(upstream, branch).pipe(Effect.option)
      if (tip._tag === "None") {
        yield* done("transport", 502)
        return HttpServerResponse.empty({ status: 502 })
      }
      // The scoped v0 advertisement and v2 lookup use Git's default object format (SHA-1).
      if (tip.value.length !== 40) {
        yield* done("unsupported_format", 502)
        return HttpServerResponse.empty({ status: 502 })
      }
      if (service === "info-refs") {
        yield* done("ok", 200)
        return HttpServerResponse.text(
          packet("# service=git-upload-pack\n") + "0000" +
            packet(`${tip.value} HEAD\0side-band-64k ofs-delta symref=HEAD:refs/heads/${branch}\n`) +
            packet(`${tip.value} refs/heads/${branch}\n`) + "0000",
          { headers: { "content-type": "application/x-git-upload-pack-advertisement", "cache-control": "no-store" } }
        )
      }
      const decoded = encoding === "gzip" || encoding === "x-gzip"
        ? request.stream.pipe(
          Stream.map((chunk) => new Uint8Array(chunk)),
          Stream.pipeThroughChannel(Channel.fromTransformStream({
            evaluate: () => new DecompressionStream("gzip"),
            onError: () => undefined
          }))
        )
        : request.stream
      const body = yield* readAtMost(decoded, 1024 * 1024).pipe(Effect.option)
      scopedBody = body._tag === "Some" && !body.value.truncated
        ? negotiation(body.value.bytes, tip.value)
        : undefined
      if (scopedBody === undefined) {
        yield* done("refused", 403)
        return HttpServerResponse.empty({ status: 403 })
      }
    }
    const base = upstream.url.replace(/\/+$/, "")
    let outgoing = service === "info-refs"
      ? HttpClientRequest.get(`${base}/info/refs`).pipe(HttpClientRequest.setUrlParam("service", "git-upload-pack"))
      : HttpClientRequest.post(`${base}/git-upload-pack`).pipe(
        HttpClientRequest.setBody(
          HttpBody.stream(request.stream, request.headers["content-type"], undefined)
        )
      )
    if (scopedBody !== undefined) {
      outgoing = HttpClientRequest.bodyText(outgoing, scopedBody, "application/x-git-upload-pack-request")
    }
    for (const name of forwardedRequestHeaders) {
      if (branch !== undefined) continue
      const value = request.headers[name]
      if (value !== undefined) outgoing = HttpClientRequest.setHeader(outgoing, name, value)
    }
    outgoing = HttpClientRequest.setHeader(outgoing, "accept-encoding", "identity")
    if (upstream.authorization !== undefined) {
      outgoing = HttpClientRequest.setHeader(outgoing, "authorization", Redacted.value(upstream.authorization))
    }
    const client = yield* HttpClient.HttpClient
    const response = yield* execute(client, outgoing).pipe(
      withoutRedirects,
      Effect.mapError(() => "transport"),
      Effect.flatMap((answer) => isRedirect(answer.status) ? Effect.fail("redirect") : Effect.succeed(answer)),
      openStream,
      Effect.result
    )
    if (Result.isFailure(response)) {
      yield* done(response.failure, 502)
      return HttpServerResponse.empty({ status: 502 })
    }
    const answer = response.success
    yield* annotate(answer.status)
    const headers: Record<string, string> = {}
    for (const name of forwardedResponseHeaders) {
      const value = answer.headers[name]
      if (value !== undefined) headers[name] = value
    }
    const outcome = answer.status < 300 ? "ok" : statusClass(answer.status)
    // Observed before headers return to the guest so callers see the upstream status without racing body close.
    yield* observe("upstream", outcome, answer.status)
    // The server streams the body after this handler has returned, with its own services: the record runs with the
    // request's, so it reaches the logger, metric registry and clock the request ran with.
    const context = yield* Effect.context<never>()
    // Recorded once the body has ended, the way the guest saw it: whole, or broken off.
    const body = answer.stream.pipe(
      Stream.onExit((exit) =>
        record(Exit.isSuccess(exit) ? outcome : "broken", answer.status).pipe(Effect.provideContext(context))
      )
    )
    return HttpServerResponse.stream(body, { status: answer.status, headers })
  }).pipe(Effect.withSpan("GitProxy.uploadPack", { kind: "server" }))
