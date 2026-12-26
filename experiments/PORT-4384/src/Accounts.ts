/** Connects the package's own transport to a base address per service, with the host's approval hook in front of every write. */
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient"
import { type Connection, personalPolicy } from "@smthrs/integrations/core/Connection"
import * as Connectors from "@smthrs/integrations/Connectors"
import { Effect, Layer } from "effect"
import { HttpClient } from "effect/http"
import type { Outside, Request } from "./Services.ts"

export interface Account {
  readonly id: string
  readonly provider: string
}

/** The host's answer to "may this exact request be sent now?" */
export type Approve = (service: string, request: Request) => Effect.Effect<boolean, Connectors.Failure>

export interface Place {
  /** `${origin}/${service}` answers for that service. */
  readonly origin: string
  readonly reports: string
  readonly timeoutMs?: number
}

export const connect = (place: Place, connections: ReadonlyArray<Account>, approve: Approve): Layer.Layer<Connectors.Connections> =>
  Layer.effect(
    Connectors.Connections,
    Effect.gen(function*() {
      const client = yield* HttpClient.HttpClient
      const records = new Map(connections.map(({ id, provider }): [string, Connection] => [id, {
        id,
        provider,
        label: id,
        credential: { id: `none-${id}`, name: id },
        scopes: [],
        personal: false,
        containers: ["*"]
      }]))
      return {
        principal: "ana",
        connection: (id) => {
          const record = records.get(id)
          return record === undefined ? Effect.fail(new Connectors.Failure("denied")) : Effect.succeed(record)
        },
        authorize: personalPolicy({ personalPrincipals: [] }),
        resolve: (connection) =>
          Effect.succeed({
            baseUrl: `${place.origin}/${connection.provider}`,
            client,
            approve: (request) => approve(connection.provider, request as Request),
            timeoutMillis: place.timeoutMs ?? 5_000
          })
      }
    })
  ).pipe(Layer.provide(NodeHttpClient.layerUndici))

/** The package's own HTTP host for these accounts. */
export const transport = (connected: Layer.Layer<Connectors.Connections>): Layer.Layer<Connectors.Host> =>
  Connectors.transport.pipe(Layer.provide(connected))

export const outside = (place: Place): Outside => ({
  door: place.reports,
  ask: async (service, request) => {
    const url = new URL(`${place.origin}/${service}${request.path}`)
    for (const [key, value] of Object.entries(request.query ?? {})) url.searchParams.set(key, value)
    const reply = await fetch(url, {
      method: request.method,
      ...(request.body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(request.body) })
    })
    const text = await reply.text()
    return { status: reply.status, body: text === "" ? null : JSON.parse(text) }
  },
  reports: async (key) => (await (await fetch(`${place.reports}?key=${key}`)).json()) as ReadonlyArray<string>
})
