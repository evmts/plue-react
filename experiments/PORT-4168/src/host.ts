/** Sends plans through the shipped connector transport and names what each result proves. */
import { Connectors } from "@smthrs/integrations"
import { Effect, Layer } from "effect"
import * as FetchHttpClient from "effect/http/FetchHttpClient"
import * as HttpClient from "effect/http/HttpClient"
import type { Answer } from "./settle.ts"

export const hostLayer = (baseUrl: string, timeoutMillis: number) =>
  Connectors.transport.pipe(
    Layer.provide(Layer.effect(
      Connectors.Connections,
      Effect.gen(function*() {
        const client = yield* HttpClient.HttpClient
        return {
          principal: "bench",
          connection: (id: string) =>
            Effect.succeed({
              id,
              provider: id.replace(/^c-/, ""),
              label: id,
              credential: { id: "none", name: "none" },
              scopes: ["write"],
              personal: false,
              containers: ["*"]
            }),
          authorize: () => Effect.succeed(true),
          resolve: () => Effect.succeed({ baseUrl, client, timeoutMillis, approve: () => Effect.succeed(true) })
        }
      })
    )),
    Layer.provide(FetchHttpClient.layer)
  )

const retryAfter = (reply: Connectors.Reply): number => {
  const value = Number(reply.headers?.["retry-after"])
  return Number.isFinite(value) && value >= 0 ? Math.min(60_000, value * 1000) : 1000
}

/** The same status rules the shipped `Connectors.run` applies. */
export const judge = (reply: Connectors.Reply): Answer => {
  const { status } = reply
  if (status >= 200 && status < 300) return { _: "reply", reply }
  if (status === 429) return { _: "clear", reason: "rate-limited", retryAfterMillis: retryAfter(reply) }
  if (status >= 400 && status < 500 && status !== 408) {
    return { _: "clear", reason: status === 401 || status === 403 ? "denied" : "rejected" }
  }
  return { _: "lost" }
}

/** Only these refusals happen before anything is sent. */
const unsent = new Set(["denied", "invalid-input", "unknown-service", "unscripted"])

export const exchangeWith = (host: Connectors.Host["Service"]) =>
async (service: string, plan: Connectors.Request): Promise<Answer> =>
  Effect.runPromise(
    host.exchange(service, plan, `c-${service}`).pipe(
      Effect.map(judge),
      Effect.catch((error) =>
        Effect.succeed<Answer>(unsent.has(error.reason) ? { _: "clear", reason: error.reason } : { _: "lost" })
      )
    )
  )
