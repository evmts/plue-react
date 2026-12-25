/**
 * The caller's half: an `HttpClient` that `ModelProxy.makeClient` runs on unchanged.
 *
 * A cut, a silent link or a restarted host costs one request for the rest of the answer. Stopping the stream before
 * its end cancels the call at the host. A process that dies says nothing, and the call runs on for whoever comes back.
 */
import { ModelProxy } from "@smthrs/model"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Schedule from "effect/Schedule"
import * as Stream from "effect/Stream"
import { CallId, isTerminal, lineEnd, linesOf, Records, uninterrupted, withBody } from "./Body.ts"
import { resumeHeader } from "./CallHost.ts"

export interface Options {
  /** How long to keep trying to reach the host without hearing a byte: 1 minute unless set. */
  readonly windowMs?: number | undefined
  /** How long a link may be silent. The host speaks every second, so 5 seconds of nothing is a dead link. */
  readonly silenceMs?: number | undefined
}

export const resumable = (options: Options = {}) => (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transform(client, (_, request) =>
    Effect.gen(function*() {
      const id = (yield* CallId) ?? request.headers[ModelProxy.requestIdHeader]
      if (request.method !== "POST" || id === undefined) return yield* client.execute(request)
      const records = new Records(lineEnd)
      let offset = 0
      let ended = false

      const place = () => ({ [ModelProxy.requestIdHeader]: id, [resumeHeader]: String(offset) })
      const post = Effect.suspend(() => client.execute(HttpClientRequest.setHeaders(request, place())))
      const { "content-type": _type, "content-length": _length, ...headers } = request.headers
      const bare = (method: "GET" | "DELETE") =>
        Effect.suspend(() =>
          client.execute(HttpClientRequest.make(method)(request.url, { headers: { ...headers, ...place() } }))
        )

      // The id makes the request safe to repeat: whichever try the host saw first is the one call.
      const first = yield* Effect.retry(post, {
        schedule: Schedule.exponential("100 millis"),
        while: (error) => error.reason._tag === "TransportError",
        times: 5
      })
      if (first.status !== 200 || first.headers[resumeHeader] === undefined) return first

      const body = uninterrupted(first.stream, {
        accept: (chunk) => {
          const out: Array<Uint8Array> = []
          for (const line of linesOf(records.push(chunk))) {
            if (line[0] === 35) continue
            out.push(line)
            if (line.length === 1) continue
            offset += line.length
            if (isTerminal(line)) ended = true
          }
          return out.length === 1 ? out[0]! : Buffer.concat(out)
        },
        ended: () => ended,
        reopen: Effect.gen(function*() {
          records.cut()
          const rest = yield* bare("GET")
          if (rest.status === 200) return rest.stream
          // A host that restarted holds the log but not the request or the caller's credential.
          const again = rest.status === 404 ? yield* post : rest
          if (again.status >= 500) return Stream.empty
          return again.status === 200 ? again.stream : undefined
        }),
        stopped: Effect.timeout(bare("DELETE"), "5 seconds"),
        windowMs: options.windowMs ?? 60_000,
        silenceMs: options.silenceMs ?? 5_000
      })
      return withBody(first, body)
    }))
