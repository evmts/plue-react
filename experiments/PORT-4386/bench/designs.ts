/**
 * The three designs, wired the way an app wires them.
 *
 * - `today`: `ModelProxy.serve` and `ModelProxy.makeClient`, and a call that fails as `transport` asked again, with the
 *   six attempts and the 1 to 16 s waits of `defaultModelRetryPolicy` in `@smthrs/agent`.
 * - `shared`: the same two halves with the call kept in the host's memory (`src/shared.ts`).
 * - `log`: the same two halves over a durable log (`src/CallHost.ts`, `src/resumable.ts`, `src/taped.ts`).
 */
import { Model, ModelEvent, ModelProxy, ModelRequest, RequestExecutor, Route } from "@smthrs/model"
import * as Effect from "effect/Effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpEffect from "effect/http/HttpEffect"
import * as HttpServerRequest from "effect/http/HttpServerRequest"
import * as Layer from "effect/Layer"
import * as Logger from "effect/Logger"
import * as Redacted from "effect/Redacted"
import * as Result from "effect/Result"
import * as Stream from "effect/Stream"
import { CallId } from "../src/Body.ts"
import { makeHost } from "../src/CallHost.ts"
import { resumable } from "../src/resumable.ts"
import { callIdHeader, makeShare, sharedClient } from "../src/shared.ts"
import { taped } from "../src/taped.ts"
import type { Handler } from "./http.ts"

export type Design = "today" | "shared" | "log"
export type Kind = "anthropic" | "openai"

export interface HostConfig {
  readonly design: Design
  readonly kind: Kind
  readonly provider: string
  readonly dir: string
  readonly abandonMs?: number | undefined
  /** `log` only: run Responses calls so that the provider can be rejoined. */
  readonly background?: boolean | undefined
  readonly fetch?: typeof globalThis.fetch | undefined
}

export const makeDesignHost = async (config: HostConfig): Promise<Handler> => {
  const apiKey = Redacted.make("synthetic")
  const route = config.kind === "anthropic"
    ? Result.getOrThrow(Route.anthropic({ apiKey, baseUrl: config.provider }))
    : Result.getOrThrow(Route.openai({ apiKey, baseUrl: config.provider }))
  const http = await Effect.runPromise(Effect.provide(HttpClient.HttpClient, FetchHttpClient.layer))
  const client = config.design === "log" ? taped({ dir: config.dir, background: config.background })(http) : http
  const model = await Effect.runPromise(
    Effect.provide(
      Route.toModel(route as never),
      Layer.provide(RequestExecutor.layer, Layer.succeed(HttpClient.HttpClient)(client))
    )
  )
  const share = makeShare(config.abandonMs)
  const named = (id: string): Model.Model =>
    Model.make({ ...model, stream: (request) => Stream.provideService(model.stream(request), CallId, id) })
  const handler = HttpEffect.toWebHandler(
    ModelProxy.serve({
      prepare: (request, admission) =>
        Effect.map(HttpServerRequest.HttpServerRequest, (http) => {
          const id = http.headers[callIdHeader]
          return {
            request,
            model: config.design === "shared" && id !== undefined
              ? share(id, model)
              : config.design === "log" && admission.requestId.startsWith("log.")
              ? named(admission.requestId)
              : model
          }
        })
    }).pipe(
      Effect.provide(Logger.layer([])),
      config.fetch === undefined ? (self) => self : Effect.provideService(FetchHttpClient.Fetch, config.fetch)
    )
  )
  return config.design !== "log" ? handler : makeHost({
    dir: config.dir,
    handler,
    principal: (request) => request.headers.get("authorization") ?? "",
    abandonMs: config.abandonMs
  })
}

export interface CallConfig {
  readonly design: Design
  readonly url: string
  readonly modelId: string
  /** The caller's durable name for this call. */
  readonly id: string
  readonly prompt?: string | undefined
  readonly fetch?: typeof globalThis.fetch | undefined
  readonly silenceMs?: number | undefined
  readonly windowMs?: number | undefined
  /** `today` only: every wait before asking again, in place of the real policy's. */
  readonly waitMs?: number | undefined
}

export const requestOf = (modelId: string, prompt = "Say something."): ModelRequest.ModelRequest =>
  ModelRequest.ModelRequest.make({
    modelId,
    system: [],
    messages: [ModelRequest.Message.user(prompt)],
    tools: [],
    params: ModelRequest.GenerationParams.make({ maxTokens: 4096 })
  })

/** One answer, as an app consumes it: `model.stream(request)`. */
export const call = (config: CallConfig): Stream.Stream<ModelEvent.ModelEvent, Model.ModelFailure> => {
  const request = requestOf(config.modelId, config.prompt)
  const { url } = config
  const stream = Stream.unwrap(Effect.gen(function*() {
    const http = yield* HttpClient.HttpClient
    const over = <A>(client: HttpClient.HttpClient, effect: Effect.Effect<A, never, HttpClient.HttpClient>) =>
      Effect.provideService(effect, HttpClient.HttpClient, client)
    switch (config.design) {
      case "today": {
        const client = yield* over(http, ModelProxy.makeClient({ url }))
        const attempt = (number: number): Stream.Stream<ModelEvent.ModelEvent, Model.ModelFailure> =>
          client.stream(request).pipe(
            Stream.catchIf(
              (error) => number < 6 && error._tag === "flows/model/ModelError" && error.code === "transport",
              () =>
                Stream.unwrap(Effect.as(
                  Effect.sleep(config.waitMs ?? 1_000 * 2 ** (number - 1)),
                  Stream.concat(
                    Stream.make(
                      ModelEvent.ModelEvent.Retry({ type: "retry", attempt: number + 1, code: "transport" })
                    ),
                    Stream.suspend(() => attempt(number + 1))
                  )
                ))
            )
          )
        return attempt(1)
      }
      case "shared":
        return (yield* over(http, sharedClient({ url, id: config.id, windowMs: config.windowMs }))).stream(request)
      case "log": {
        const resuming = resumable({ silenceMs: config.silenceMs, windowMs: config.windowMs })(http)
        const client = yield* over(resuming, ModelProxy.makeClient({ url }))
        return Stream.provideService(client.stream(request), CallId, config.id)
      }
    }
  }))
  return stream.pipe(
    Stream.provide(FetchHttpClient.layer),
    config.fetch === undefined ? (self) => self : Stream.provideService(FetchHttpClient.Fetch, config.fetch),
    Stream.provide(Logger.layer([]))
  )
}

/** Whether the text is one provider answer, every token of it once and in order. */
export const isOneAnswer = (text: string, tokens: number): boolean => {
  const parts = text.trim().split(" ")
  const call = parts[0]?.split(".")[0]
  return parts.length === tokens && parts.every((part, index) => part.startsWith(`${call}.${index}@`))
}
