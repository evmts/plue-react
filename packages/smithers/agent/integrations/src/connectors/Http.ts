/**
 * Connection-bound transport for the connector actions. The trusted host selects a
 * client per `Core.Connection`, including scoped egress, authentication and API version
 * headers. Flow input cannot select an origin, a credential or an HTTP verb.
 *
 * @since 1.0.0
 */

import { Context, Effect, Layer, Stream } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import { ANY_CONTAINER, type Authorize, type Connection, containersAllowed } from "../core/Connection.ts"
import { forCredentials, isSecureEndpoint } from "../core/CredentialHttp.ts"
import { operations } from "./Catalog.ts"
import { check, obj, type Reply, type Request, str } from "./Contract.ts"
import { Failure, Host } from "./Service.ts"

/**
 * The transport of one admitted connection.
 *
 * @since 1.0.0
 * @category models
 */
export interface Account {
  readonly baseUrl: string
  readonly client: HttpClient.HttpClient
  /** Authorize this exact destination and payload. Missing approval denies writes. */
  readonly approve?: (request: Request) => Effect.Effect<boolean, Failure>
  readonly maxBytes?: number
  readonly timeoutMillis?: number
}

/**
 * The host's `Core.Connection` records, for one authenticated principal. A payload or a journal
 * entry names a connection ID. The host supplies the record, principal and authorization decision.
 * Only a verified delivery or a parameterized read-only report can enter the non-HTTP port.
 *
 * @since 1.0.0
 * @category services
 */
export class Connections extends Context.Service<Connections, {
  /** The principal this context serves. It never comes from flow input. */
  readonly principal: string
  /** The stored record for an id, never a caller's copy. */
  readonly connection: (id: string) => Effect.Effect<Connection, Failure>
  /** The host's decision; `Core.Connection.personalPolicy` is its fail-closed shape. */
  readonly authorize: Authorize
  /** Trusted mapping from a complete provider operation to its authorized container. Refuse ambiguous targets. */
  readonly target?: (connection: Connection, request: Request) => Effect.Effect<string, Failure>
  /** Runs only for an admitted connection, as `Core.Connection.resolveSecret` orders it. */
  readonly resolve: (connection: Connection) => Effect.Effect<Account, Failure>
  readonly report?: (connection: Connection, request: Request) => Effect.Effect<Reply, Failure>
  readonly verifiedEvent?: (connection: Connection, request: Request) => Effect.Effect<Reply, Failure>
}>()("@smthrs/integrations/Connectors/Connections") {}

/**
 * The stored connection `id` names, once this context's principal may use it for `service`.
 * Everything else is `denied`, before any credential, journal receipt or provider is touched.
 *
 * @since 1.0.0
 * @category authorization
 */
export const admit = (id: string, service: string, plan?: Request): Effect.Effect<Connection, Failure, Connections> =>
  Effect.gen(function*() {
    const host = yield* Connections
    const connection = yield* host.connection(id)
    if (
      !host.principal.trim() || connection.id !== id || connection.provider !== service || !connection.containers.length
    ) {
      return yield* Effect.fail(new Failure("denied"))
    }
    const allowed = yield* Effect.mapError(host.authorize(host.principal, connection), () => new Failure("denied"))
    if (allowed !== true) return yield* Effect.fail(new Failure("denied"))
    if (host.target && plan) {
      const target = yield* host.target(connection, plan)
      if (!target.trim() || !containersAllowed(connection, target)) return yield* Effect.fail(new Failure("denied"))
    } else if (!connection.containers.includes(ANY_CONTAINER)) {
      return yield* Effect.fail(new Failure("denied"))
    }
    return connection
  })

const build = (account: Account, plan: Request) => {
  const base = new URL(account.baseUrl)
  check(isSecureEndpoint(base) && !base.username && !base.password && !base.search && !base.hash)
  check(plan.method !== "EVENT" && plan.method !== "REPORT")
  check(/^\/[^/]/.test(plan.path) && !/[?#\\\s]/.test(plan.path))
  const prefix = base.pathname.replace(/\/$/, "")
  const url = new URL(base.origin + prefix + plan.path)
  check(url.origin === base.origin && url.pathname === prefix + plan.path)
  for (const [key, value] of Object.entries(plan.query ?? {})) url.searchParams.set(key, value)
  const req = HttpClientRequest.make(plan.method)(url.toString(), { headers: { ...plan.headers } })
  if (plan.body === undefined) return req
  if (plan.encoding === "form") {
    const form = new URLSearchParams()
    for (const [name, value] of Object.entries(obj(plan.body))) form.set(name, str(value))
    return HttpClientRequest.bodyText(req, form.toString(), "application/x-www-form-urlencoded")
  }
  return HttpClientRequest.bodyText(req, JSON.stringify(plan.body), "application/json")
}

const exchange = (account: Account, plan: Request, write: boolean) =>
  Effect.gen(function*() {
    const limit = account.maxBytes ?? 1_048_576
    const timeout = account.timeoutMillis ?? 30_000
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(timeout) || timeout < 1) {
      return yield* Effect.fail(new Failure("denied"))
    }
    const req = yield* Effect.try({ try: () => build(account, plan), catch: () => new Failure("invalid-input") })
    if (write && (!account.approve || !(yield* account.approve(plan)))) return yield* Effect.fail(new Failure("denied"))
    const send = Effect.gen(function*() {
      const response = yield* forCredentials(account.client).execute(req)
      const { headers, status } = response
      if (status < 200 || status >= 300) return { status, headers, body: null }
      const chunks: Array<Uint8Array> = []
      let size = 0
      yield* Stream.runForEach(response.stream, (chunk) => {
        size += chunk.length
        if (size > limit) return Effect.fail(new Failure("invalid-reply", { outcomeUnknown: write }))
        chunks.push(chunk)
        return Effect.void
      })
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.length
      }
      const body: unknown = yield* Effect.try({
        try: () => plan.bytes ? bytes : size === 0 ? null : JSON.parse(new TextDecoder().decode(bytes)),
        catch: () => new Failure("invalid-reply", { outcomeUnknown: write })
      })
      return { status, headers, body }
    })
    return yield* send.pipe(
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(timeout),
      Effect.mapError((error) => error instanceof Failure ? error : new Failure("unavailable"))
    )
  })

/**
 * Provide Connections from the host. The default for missing services is refusal.
 *
 * @since 1.0.0
 * @category layers
 */
export const transport = Layer.effect(
  Host,
  Effect.gen(function*() {
    const connections = yield* Connections
    const dispatch = (service: string, plan: Request, id: string): Effect.Effect<Reply, Failure> => {
      const operation = operations.find((item) => item.service === service)
      if (!operation) return Effect.fail(new Failure("unknown-service"))
      return admit(id, service, plan).pipe(
        Effect.provideService(Connections, connections),
        Effect.flatMap((connection): Effect.Effect<Reply, Failure> => {
          if (plan.method === "EVENT") {
            return connections.verifiedEvent?.(connection, plan) ?? Effect.fail(new Failure("denied"))
          }
          if (plan.method === "REPORT") {
            return connections.report?.(connection, plan) ?? Effect.fail(new Failure("denied"))
          }
          return Effect.flatMap(
            connections.resolve(connection),
            (account) =>
              connection.apiBaseUrl !== undefined && account.baseUrl !== connection.apiBaseUrl
                ? Effect.fail(new Failure("denied"))
                : exchange(account, plan, operation.kind === "write")
          )
        })
      )
    }
    return { exchange: dispatch }
  })
)
