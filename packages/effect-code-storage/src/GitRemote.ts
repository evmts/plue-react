/**
 * A git remote's HEAD, read over git's smart HTTP protocol with no
 * credentials.
 *
 * Before mirroring a public repository, a host needs its default branch and
 * that branch's commit, and to know it exists. GitHub's REST API answers
 * that, but limits callers without a token to 60 requests an hour per IP
 * address, which a Worker's shared egress exhausts. The git endpoint every
 * `git clone` uses has no such limit: `GET <remote>/info/refs?service=git-upload-pack`
 * advertises HEAD first, with `symref=HEAD:refs/heads/<branch>` among its
 * capabilities. {@link head} reads only that first line, at most 64 KiB,
 * and stops.
 *
 * Each call is one span, `GitRemote.head`, and one count on
 * `git_remote_requests` by `outcome`.
 *
 * @since 0.1.0
 */

import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Metric from "effect/Metric"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Schema from "effect/Schema"
import { readPackets } from "./internal/bounded.ts"
import { isRedirect, withoutRedirects } from "./internal/redirects.ts"
import { execute } from "./internal/response.ts"

/**
 * Why a remote's HEAD couldn't be read:
 *
 * - `not_found`: the remote answered 401, 403 or 404, which is how GitHub
 *   answers for a repository that is missing or private;
 * - `empty`: the remote has no HEAD, as a repository with no commits;
 * - `ref_not_found`: the remote has no such branch ({@link ref});
 * - `unavailable`: any other failing status, in `status`;
 * - `transport`: no answer, or the answer broke off;
 * - `too_large`: the answer reached the read's cap (64 KiB for {@link head},
 *   1 MiB for {@link ref}) before it said what was asked;
 * - `invalid_response`: an answer that isn't a smart HTTP ref advertisement
 *   or `ls-refs` answer, or whose lines it needed aren't UTF-8;
 * - `invalid_argument`: a branch ({@link ref}) whose `ls-refs` request can't
 *   be framed, because its line passes git's pkt-line maximum. Nothing is sent.
 *
 * @category errors
 * @since 0.1.0
 */
export class GitRemoteError extends Schema.TaggedError<GitRemoteError>()(
  "@smthrs/effect-code-storage/GitRemoteError",
  {
    code: Schema.Literals([
      "not_found",
      "empty",
      "ref_not_found",
      "unavailable",
      "transport",
      "too_large",
      "invalid_response",
      "invalid_argument"
    ]),
    status: Schema.optional(Schema.Number)
  }
) {
  /**
   * The code and the status, never any text from the remote.
   *
   * @since 0.1.0
   */
  override get message(): string {
    return `git remote: ${this.code}${this.status === undefined ? "" : ` (${this.status})`}`
  }
}

/**
 * A remote's HEAD: the commit it names, and the branch it points at.
 * `branch` is undefined when HEAD is detached.
 *
 * @category models
 * @since 0.1.0
 */
export interface Head {
  readonly sha: string
  readonly branch: string | undefined
}

/**
 * The counter {@link head} and {@link ref} update once per call: `git_remote_requests`, by
 * `outcome` (`ok`, `defect`, `interrupted`, or the failure's code).
 *
 * @category observability
 * @since 0.1.0
 */
export const requests: Metric.Counter<number> = Metric.counter("git_remote_requests", {
  description: "Git remote HEAD reads, by outcome",
  incremental: true
})

const maxAdvertisementBytes = 64 * 1024
// Fatal, so a payload that isn't UTF-8 is an error instead of U+FFFD in a branch name; BOM kept, so it can't hide.
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })

/** A complete payload as text, or `undefined` when it isn't UTF-8. */
const text = (payload: Uint8Array): string | undefined => {
  try {
    return utf8.decode(payload)
  } catch {
    return undefined
  }
}

/** How a read of pkt-lines ended: what it found, or why it found nothing. */
type Read<A> =
  | { readonly _tag: "Found"; readonly value: A }
  | { readonly _tag: "Empty" | "Invalid" }

/**
 * Reads HEAD from the start of a v0 smart HTTP advertisement: the service line, a flush, then the first ref, and no
 * further.
 */
const advertisedHead = () => {
  let seen = 0
  let read: Read<Head> | undefined
  const onPacket = (payload: Uint8Array | null): boolean => {
    const index = seen++
    if (index === 0) {
      if (payload === null || text(payload)?.replace(/\n$/, "") !== "# service=git-upload-pack") {
        read = { _tag: "Invalid" }
        return false
      }
      return true
    }
    if (index === 1) {
      if (payload !== null) read = { _tag: "Invalid" }
      return payload === null
    }
    read = payload === null ? { _tag: "Empty" } : headOf(payload)
    return false
  }
  return { onPacket, result: () => read }
}

/** HEAD from the advertisement's first ref line: empty when it names no commit or another ref. */
const headOf = (payload: Uint8Array): Read<Head> => {
  const line = text(payload)
  if (line === undefined) return { _tag: "Invalid" }
  const match = /^([0-9a-f]{40}|[0-9a-f]{64}) ([^\0\n]+)(?:\0([^\n]*))?\n?$/.exec(line)
  if (match === null) return { _tag: "Invalid" }
  const [, sha, ref, capabilities = ""] = match
  if (ref !== "HEAD" || /^0+$/.test(sha!)) return { _tag: "Empty" }
  // Capabilities are separated by ASCII spaces only; a branch may hold any other character git allows, U+3000 included.
  const branch = /(?:^| )symref=HEAD:refs\/heads\/([^ ]+)/.exec(capabilities)?.[1]
  return { _tag: "Found", value: { sha: sha!, branch } }
}

/**
 * The failure for a read that found nothing: what it read said why, else it stopped at its cap (`too_large`), else
 * the answer ended too soon (`invalid_response`).
 */
const unread = (
  read: Read<unknown> | undefined,
  stopped: { readonly truncated: boolean; readonly invalid: boolean },
  status: number,
  empty: "empty" | "ref_not_found"
): GitRemoteError =>
  new GitRemoteError({
    code: read?._tag === "Empty"
      ? empty
      : read === undefined && !stopped.invalid && stopped.truncated
      ? "too_large"
      : "invalid_response",
    status
  })

/**
 * A git remote and the credential a host adds to every request it sends
 * there: an `Authorization` header value, such as Basic `t:<token>` for Code
 * Storage. The credential never leaves the host: a guest that clones through
 * `GitProxy` sees only the proxy's own URL.
 *
 * @category models
 * @since 0.2.0
 */
export interface Upstream {
  /** The remote's smart HTTP base, such as `https://github.com/octocat/Spoon-Knife.git`. */
  readonly url: string
  readonly authorization?: Redacted.Redacted<string> | undefined
}

const withCredential = (request: HttpClientRequest.HttpClientRequest, upstream: Upstream) =>
  upstream.authorization === undefined
    ? request
    : HttpClientRequest.setHeader(request, "authorization", Redacted.value(upstream.authorization))

/**
 * Sends `request` to `upstream`. With a credential, a redirect is never followed, so the credential reaches only the
 * remote the host named; the 3xx is then `unavailable`. Without one, the transport follows redirects as `git clone`
 * does, which is how a renamed public repository still answers.
 */
const uploadPackResponse = (
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  upstream: Upstream,
  kind: "advertisement" | "result"
) =>
  Effect.gen(function*() {
    const sent = execute(client, request).pipe(Effect.mapError(() => new GitRemoteError({ code: "transport" })))
    const response = yield* (upstream.authorization === undefined ? sent : withoutRedirects(sent))
    const { status } = response
    if (status === 401 || status === 403 || status === 404) {
      return yield* new GitRemoteError({ code: "not_found", status })
    }
    if (isRedirect(status) || status >= 400) return yield* new GitRemoteError({ code: "unavailable", status })
    const mediaType = response.headers["content-type"]?.split(";", 1)[0]!.trim().toLowerCase()
    if (status !== 200 || mediaType !== `application/x-git-upload-pack-${kind}`) {
      return yield* new GitRemoteError({ code: "invalid_response", status })
    }
    return response
  })

/** One count on {@link requests} by how a read ended, and its span, which names only the remote's URL. */
const observed = (span: string, remote: string) => <A, R>(effect: Effect.Effect<A, GitRemoteError, R>) =>
  effect.pipe(
    Effect.onExit((exit) =>
      Metric.update(
        Metric.withAttributes(requests, {
          outcome: Exit.isSuccess(exit) ?
            "ok" :
            Cause.hasDies(exit.cause) ?
            "defect" :
            Cause.hasInterrupts(exit.cause) ?
            "interrupted" :
            Option.match(Exit.findErrorOption(exit), { onNone: () => "defect", onSome: (error) => error.code })
        }),
        1
      )
    ),
    Effect.withSpan(span, { attributes: { "git.remote": remote } })
  )

/**
 * Reads the HEAD of the git remote at `remote`, such as
 * `https://github.com/octocat/Spoon-Knife.git`, with no credential, or of an
 * {@link Upstream} with its credential.
 *
 * @category reads
 * @since 0.1.0
 */
export const head = (remote: string | Upstream): Effect.Effect<Head, GitRemoteError, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    const upstream = typeof remote === "string" ? { url: remote } : remote
    const request = HttpClientRequest.get(`${upstream.url.replace(/\/+$/, "")}/info/refs`).pipe(
      HttpClientRequest.setUrlParam("service", "git-upload-pack"),
      (request) => withCredential(request, upstream)
    )
    const response = yield* uploadPackResponse(client, request, upstream, "advertisement")
    const { status } = response
    const reader = advertisedHead()
    const stopped = yield* readPackets(response.stream, maxAdvertisementBytes, reader.onPacket).pipe(
      Effect.mapError(() => new GitRemoteError({ code: "transport", status }))
    )
    const read = reader.result()
    if (read?._tag === "Found") return read.value
    return yield* unread(read, stopped, status, "empty")
  }).pipe(Effect.scoped, observed("GitRemote.head", typeof remote === "string" ? remote : remote.url))

/** The most of an `ls-refs` answer {@link ref} reads: one prefix's refs, far less. */
const maxRefsBytes = 1024 * 1024

const encoder = new TextEncoder()

/**
 * The most bytes one pkt-line may be, its four length digits included: git's `LARGE_PACKET_MAX` (65,520; gitprotocol-common,
 * "pkt-line Format"), under the 65,535 that four hex digits can say.
 */
const maxPktBytes = 65_520

/**
 * One pkt-line: four hex digits of length, counting themselves, then the payload's UTF-8 bytes. `undefined` when
 * the line passes {@link maxPktBytes}: a longer length would take a fifth digit, which the payload then overwrites.
 * A line with more UTF-16 units than the cap has at least that many bytes, so it is refused before it is encoded.
 */
const pkt = (line: string): Uint8Array | undefined => {
  if (line.length > maxPktBytes - 4) return undefined
  const payload = encoder.encode(line)
  if (payload.length > maxPktBytes - 4) return undefined
  const framed = new Uint8Array(payload.length + 4)
  framed.set(encoder.encode((payload.length + 4).toString(16).padStart(4, "0")), 0)
  framed.set(payload, 4)
  return framed
}

const lsRefsCommand = encoder.encode("0014command=ls-refs\n")

/**
 * Protocol v2's `ls-refs` for refs under `prefix`: the command, a delimiter, the prefix, a flush. `undefined` when
 * the prefix's line can't be framed.
 */
const lsRefs = (prefix: string): Uint8Array | undefined => {
  const line = pkt(`ref-prefix ${prefix}\n`)
  if (line === undefined) return undefined
  const parts = [
    lsRefsCommand,
    encoder.encode("0001"),
    line,
    encoder.encode("0000")
  ]
  const body = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let offset = 0
  for (const part of parts) {
    body.set(part, offset)
    offset += part.length
  }
  return body
}

/**
 * Reads an `ls-refs` answer line by line until the line naming `wanted`, which it takes, or the flush that ends the
 * answer, after which the remote has no such ref. Every line before the wanted one must be a ref line in UTF-8.
 */
const listedRef = (wanted: string) => {
  let read: Read<string> | undefined
  const onPacket = (payload: Uint8Array | null): boolean => {
    if (payload === null) {
      read = { _tag: "Empty" }
      return false
    }
    const line = text(payload)
    const match = line === undefined ? null : /^([0-9a-f]{40}|[0-9a-f]{64}) ([^ \n]+)(?: [^\n]*)?\n?$/.exec(line)
    if (match === null || /^0+$/.test(match[1]!)) {
      read = { _tag: "Invalid" }
      return false
    }
    if (match[2] !== wanted) return true
    read = { _tag: "Found", value: match[1]! }
    return false
  }
  return { onPacket, result: () => read }
}

/**
 * The commit branch `branch` points at on `upstream`, asked with git protocol v2's `ls-refs` for that one ref, with
 * the upstream's credential: a remote with thousands of pull request refs answers in one short line. A remote with no
 * such branch fails with `ref_not_found`. A branch too long for one pkt-line fails with `invalid_argument` and sends
 * nothing.
 *
 * Each call is one span, `GitRemote.ref`, and one count on `git_remote_requests` by `outcome`; neither names the
 * credential.
 *
 * @category reads
 * @since 0.2.0
 */
export const ref = (upstream: Upstream, branch: string): Effect.Effect<string, GitRemoteError, HttpClient.HttpClient> =>
  Effect.gen(function*() {
    const client = yield* HttpClient.HttpClient
    const wanted = `refs/heads/${branch}`
    const body = lsRefs(wanted)
    if (body === undefined) return yield* new GitRemoteError({ code: "invalid_argument" })
    const request = HttpClientRequest.post(`${upstream.url.replace(/\/+$/, "")}/git-upload-pack`).pipe(
      HttpClientRequest.setHeader("git-protocol", "version=2"),
      HttpClientRequest.bodyUint8Array(body, "application/x-git-upload-pack-request"),
      (request) => withCredential(request, upstream)
    )
    const response = yield* uploadPackResponse(client, request, upstream, "result")
    const { status } = response
    const reader = listedRef(wanted)
    const stopped = yield* readPackets(response.stream, maxRefsBytes, reader.onPacket).pipe(
      Effect.mapError(() => new GitRemoteError({ code: "transport", status }))
    )
    const read = reader.result()
    if (read?._tag === "Found") return read.value
    return yield* unread(read, stopped, status, "ref_not_found")
  }).pipe(Effect.scoped, observed("GitRemote.ref", upstream.url))
