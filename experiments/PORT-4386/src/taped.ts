/**
 * The host's half: an `HttpClient` that `RequestExecutor` and `Route` run on unchanged.
 *
 * The provider's own SSE frames are taped before the protocol reads them. A provider that can continue a stream (OpenAI
 * Responses in background mode, by `starting_after`) is rejoined after the last taped frame, by this process or by the
 * next one. A finished tape answers without the provider. Any other half tape is dropped and the provider asked again,
 * which `CallHost` then reports as a retry.
 */
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Stream from "effect/Stream"
import * as fs from "node:fs"
import { CallId, frameEnd, Records, uninterrupted, withBody } from "./Body.ts"

export interface Options {
  readonly dir: string
  /**
   * Run `/v1/responses` calls in background mode, so they can be rejoined. The provider then stores the response
   * (`store: true`), which the package never asks for today.
   */
  readonly background?: boolean | undefined
  readonly windowMs?: number | undefined
}

/** Where a tape has got to, read from the frames themselves. */
class Place {
  responseId: string | undefined
  sequence: number | undefined
  ended = false
  read(frames: Uint8Array): void {
    if (frames.length === 0) return
    for (const line of Buffer.from(frames).toString().split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue
      const data = line.slice(5).trim()
      if (data === "[DONE]") this.ended = true
      if (!data.startsWith("{")) continue
      const event = JSON.parse(data) as { type?: string; sequence_number?: number; response?: { id?: string } }
      if (event.sequence_number !== undefined) this.sequence = event.sequence_number
      if (event.type === "response.created") this.responseId = event.response?.id
      if (/^(message_stop|error|response\.(completed|incomplete|failed))$/.test(event.type ?? "")) this.ended = true
    }
  }
}

export const taped = (options: Options) => (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transform(client, (_, request) =>
    Effect.gen(function*() {
      const id = yield* CallId
      if (id === undefined || request.method !== "POST" || request.body._tag !== "Uint8Array") {
        return yield* client.execute(request)
      }
      const rejoins = options.background === true && request.url.endsWith("/v1/responses")
      const sent = rejoins
        ? HttpClientRequest.bodyJsonUnsafe(request, {
          ...JSON.parse(new TextDecoder().decode(request.body.body)),
          background: true,
          store: true
        })
        : request
      const { "content-type": _type, "content-length": _length, ...headers } = request.headers
      const path = `${options.dir}/${id}.sse`
      const recorded = fs.existsSync(path) ? fs.readFileSync(path) : Buffer.alloc(0)
      const whole = recorded.subarray(0, frameEnd(recorded))
      const place = new Place()
      place.read(whole)

      const records = new Records(frameEnd)
      const record = (chunk: Uint8Array): Uint8Array => {
        const frames = records.push(chunk)
        if (frames.length > 0) fs.appendFileSync(path, frames)
        place.read(frames)
        return frames
      }
      const rejoin = Effect.gen(function*() {
        records.cut()
        if (!rejoins || place.responseId === undefined || place.sequence === undefined) return undefined
        const rest = yield* client.execute(
          HttpClientRequest.get(`${request.url}/${place.responseId}`, {
            headers,
            urlParams: { stream: "true", starting_after: String(place.sequence) }
          })
        )
        return rest.status === 200 ? rest.stream : undefined
      })
      const answer = (response: HttpClientResponse.HttpClientResponse, bytes: typeof response.stream) =>
        withBody(
          response,
          uninterrupted(bytes, {
            accept: record,
            ended: () => place.ended,
            reopen: rejoin,
            // Closing the connection stops an ordinary call. A background one has to be told.
            stopped: Effect.suspend(() =>
              rejoins && place.responseId !== undefined
                ? client.execute(HttpClientRequest.post(`${request.url}/${place.responseId}/cancel`, { headers }))
                : Effect.void
            ),
            windowMs: options.windowMs ?? 60_000
          })
        )

      if (place.ended || (rejoins && place.responseId !== undefined)) {
        fs.writeFileSync(path, whole)
        const response = HttpClientResponse.fromWeb(request, new Response(null, { status: 200 }))
        const rest = answer(response, Stream.empty).stream
        return withBody(response, Stream.concat(Stream.make(new Uint8Array(whole)), place.ended ? Stream.empty : rest))
      }
      fs.writeFileSync(path, "")
      const response = yield* client.execute(sent)
      return response.status === 200 ? answer(response, response.stream) : response
    }))
