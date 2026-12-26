/**
 * The outbound HTTP client a Node process should use, read off its environment.
 *
 * `@effect/platform-node` ships `NodeHttpClient.layerUndici`, and its
 * dispatcher is a bare Undici `Agent`. A bare `Agent` dials every origin
 * directly: it does not read `HTTP_PROXY`, `HTTPS_PROXY` or `NO_PROXY`, and
 * nothing at the call site says so. That is invisible on a developer machine
 * with open egress and fatal inside a sandbox whose egress is default-deny
 * behind a named proxy — the request leaves for the origin, the firewall drops
 * it, and the only symptom is a transport failure far from the composition
 * that chose the client.
 *
 * This module is the one place that decision is made. {@link layer} is the
 * client every Node host composition installs; it honours the proxy the
 * environment names. Requests without a web destination use a shared pool;
 * web requests receive a fresh pinned dispatcher. The same layer provides
 * {@link resolveHost} as the kernel's `HttpClient.ResolveHost`, so the
 * addresses a web tool checks are the addresses this client pins to.
 *
 * The rule for loopback is fixed here, not by the environment: `localhost`,
 * `127.0.0.1` and `[::1]` are always reached directly, even when the
 * environment names a proxy and no exclusion, and every other origin follows
 * `NO_PROXY`. A proxy is how a process leaves its machine, and
 * `--remote http://127.0.0.1:3000` is not leaving it. The exemption is those
 * three names and nothing wider: Undici matches `NO_PROXY` entries by name,
 * never by resolved address, so `127.0.0.2` or a hostname that resolves to
 * loopback is an origin like any other and goes through the proxy.
 *
 * @since 1.0.0-rc.0
 */

import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient"
import type * as Undici from "@effect/platform-node/Undici"
import { GrantStore } from "@smthrs/kernel/GrantStore"
import * as KernelHttpClient from "@smthrs/kernel/HttpClient"
import { Destination, ResolveHost, withDestinationPinning } from "@smthrs/kernel/HttpClient"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import { HttpClient } from "effect/http/HttpClient"
import * as EffectHttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as Layer from "effect/Layer"
import * as Result from "effect/Result"
import * as Schema from "effect/Schema"
import * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { isIP } from "node:net"
import { AgentFactory } from "./internal/EgressAgent.ts"

/**
 * A pinned connection asked for an address family none of the authorized
 * addresses has. It is the `cause` of the `TransportError` the request fails
 * with; `code` is always `no_approved_address`.
 *
 * @category errors
 * @since 1.0.0
 */
export class EgressAddressError extends Schema.TaggedError<EgressAddressError>()(
  "@smthrs/platform-node/EgressAddressError",
  { code: Schema.Literal("no_approved_address"), message: Schema.String }
) {
  override readonly name = "EgressAddressError"
}

/**
 * The hosts a proxy is never for. A proxy is how a process leaves its machine;
 * these names are the machine itself. Matched by name, the way Undici matches
 * every `NO_PROXY` entry, so the list is exactly these three and not
 * `127.0.0.0/8`.
 */
const loopback = ["localhost", "127.0.0.1", "::1"] as const

/**
 * The exclusion list to hand Undici, given the one the environment names.
 *
 * Undici proxies *every* origin when `NO_PROXY` is empty — `#shouldProxy`
 * returns early with "Always proxy if NO_PROXY is not set or empty" — so a host
 * that names a proxy to reach the internet would also send `smthrs --remote
 * http://127.0.0.1:3000` and a local Ollama at `http://localhost:11434` to it.
 * Nothing in this repository has ever needed `NO_PROXY=127.0.0.1`, because the
 * client these compositions used before ignored the proxy variables outright.
 * So loopback is always excluded, the way Go's `net/http.ProxyFromEnvironment`
 * excludes it, and the environment's own entries are kept beside it.
 *
 * `*` is returned untouched: Undici recognises the wildcard only as the entire
 * value, and it already means every origin is direct.
 */
const exclusions = (declared: string): string =>
  declared === "*" ? declared : [declared, ...loopback].filter((entry) => entry !== "").join(",")

/** The selected variable whose value Undici cannot use, never the value itself. */
const invalidProxyVariable = (environment: Readonly<Record<string, string | undefined>>): string | undefined => {
  for (const [lower, upper] of [["http_proxy", "HTTP_PROXY"], ["https_proxy", "HTTPS_PROXY"]] as const) {
    const variable = environment[lower] === undefined ? upper : lower
    const proxy = environment[variable]
    if (!proxy) continue
    try {
      const url = new URL(proxy)
      if (
        !["http:", "https:"].includes(url.protocol) ||
        url.pathname !== "/" || url.search !== "" || url.hash !== ""
      ) return variable
      // Undici decodes credentials when a username is present. URL parsing
      // alone accepts malformed percent escapes that would throw there.
      if (url.username) {
        decodeURIComponent(url.username)
        decodeURIComponent(url.password)
      }
      continue
    } catch {
      // URL parser errors can contain credentials; only the variable is reported.
    }
    return variable
  }
  return undefined
}

// Split ESM bundles expose CommonJS Undici through default, without synthetic
// named exports. Node and Bun also expose its constructors through default.
// Its typings declare `default` as a namespace without them, and `bundler`
// resolution reads that, so the value is typed as the module it carries.
const loadUndici = Effect.promise(
  async () => (await import("undici/index.js")).default as unknown as typeof Undici
)

/**
 * How a pool {@link dispatcher} opens speaks and connects: whether it may
 * negotiate HTTP/2 (Undici's default is yes), and the TLS options each
 * connection takes.
 *
 * @category models
 * @since 1.0.0-rc.17
 */
export interface PoolOptions {
  readonly allowH2?: boolean | undefined
  readonly connect?: Undici.buildConnector.BuildOptions | undefined
}

/**
 * An Undici dispatcher that routes through the egress proxy the supplied
 * environment names, or a direct one when it names none.
 *
 * The proxy variables are read in the order Undici itself reads them,
 * lowercase first, and passed explicitly rather than left to
 * `EnvHttpProxyAgent`'s own ambient lookup: a host serving a guest's
 * environment is not the guest, and the pool has to follow the record it was
 * handed. Loopback is always direct; see {@link exclusions}. Each dispatcher is
 * acquired in the caller's scope and destroyed with it, so a composition that
 * builds several still owns every pool it opened.
 *
 * Invalid proxy URLs do not prevent construction. The pool still reaches
 * loopback, but refuses other origins with an error naming the selected
 * variable, never its value. {@link layer} reports it as a `TransportError`.
 *
 * `options` reach Undici's pool as they are: `allowH2: false` keeps it on
 * HTTP/1.1 (see {@link providerFetch}), and `connect` carries TLS options such
 * as a private `ca`. Without them the pool is Undici's default.
 *
 * @param environment the environment record whose proxy variables decide the route
 * @param options the pool's protocol and connection options
 * @category constructors
 * @since 1.0.0-rc.0
 */
export const dispatcher = (
  environment: Readonly<Record<string, string | undefined>>,
  options: PoolOptions = {}
): Effect.Effect<Undici.Dispatcher, never, Scope.Scope> =>
  Effect.suspend(() => {
    const httpProxy = environment.http_proxy ?? environment.HTTP_PROXY ?? ""
    const httpsProxy = environment.https_proxy ?? environment.HTTPS_PROXY ?? ""
    const noProxy = exclusions(environment.no_proxy ?? environment.NO_PROXY ?? "")
    const invalidProxy = invalidProxyVariable(environment)
    // Explicit empty values prevent Undici from falling back to a different
    // ambient environment. Each replacement pool uses the same proxy policy.
    //
    // Undici is loaded here rather than imported at the top, the way
    // `NodeHttpClient.makeDispatcher` loads it, because this module is imported
    // by `NodeHost` and every bundle built on it. A static import pulls the
    // whole of Undici into any process that merely composes a host, whose
    // side effects a host bundle must not carry: it reddened the Node host's
    // own `FileSystem` contract case, which never makes a request. The explicit
    // package entry also avoids Bun's incomplete built-in "undici" substitute.
    return Effect.acquireRelease(
      Effect.map(
        Effect.all([loadUndici, AgentFactory]),
        ([undici, makeAgent]) => {
          const pool = makeAgent(undici, {
            httpProxy: invalidProxy === undefined ? httpProxy : "",
            httpsProxy: invalidProxy === undefined ? httpsProxy : "",
            noProxy,
            ...(options.allowH2 === undefined ? {} : { allowH2: options.allowH2 }),
            ...(options.connect === undefined ? {} : { connect: options.connect })
          })
          if (invalidProxy === undefined) return pool
          // Never let a broken proxy configuration silently enable direct
          // egress. Only the fixed loopback exemption may use this direct pool.
          return pool.compose((dispatch) => (request, handler) => {
            const hostname = new URL(String(request.origin)).hostname
            if (hostname === "[::1]" || loopback.some((name) => hostname === name)) {
              return dispatch(request, handler)
            }
            // Undici's request/fetch APIs turn a dispatch refusal into a
            // rejected request, which the Effect client maps to TransportError.
            throw new Error(`Invalid ${invalidProxy}: expected an HTTP or HTTPS proxy URL`)
          })
        }
      ),
      (dispatcher) => Effect.promise(() => dispatcher.destroy())
    )
  })

/**
 * A `fetch` for a Node process's model provider calls, to pass as
 * `HostModel`'s `fetch` option: Undici's `fetch` over a pool of its own that
 * follows the environment's egress proxy, as {@link dispatcher} does, and
 * speaks HTTP/1.1 only.
 *
 * Node's own `fetch` and Undici 8 negotiate HTTP/2 when the origin offers it.
 * When a provider's edge tears an HTTP/2 session down, every later request to
 * that origin fails within milliseconds with `ERR_HTTP2_INVALID_SESSION`
 * ("The session has been destroyed"), and keeps failing until the process
 * restarts: measured against `api.cerebras.ai` on Node 26.10 on 2026-10-20,
 * after a TLS alert (`bad record mac`) about two minutes into a stream of
 * agent-sized calls, which a model host retried as `transport` failures until
 * it spent its day's budget on reservations. Over HTTP/1.1 a socket the
 * provider closed fails the one request on it (`UND_ERR_SOCKET`, which the
 * provider route retries), and the pool dials a fresh one: 7 such failures in
 * 188 calls over the same 200 seconds, none of them lasting.
 *
 * Each call sends once. After a fatal TLS failure, later calls use a fresh
 * pool while active responses on the retired pool drain. Host shutdown aborts
 * bodies still draining. The caller owns any retry.
 *
 * The pool lives in the caller's scope and is destroyed with it. `connect`
 * carries TLS options, such as a private provider's `ca`.
 *
 * @example
 * ```ts
 * import { EgressHttpClient } from "@smthrs/platform-node"
 * import { Effect } from "effect"
 *
 * const program = Effect.scoped(Effect.gen(function*() {
 *   const fetch = yield* EgressHttpClient.providerFetch(process.env)
 *   return (yield* Effect.promise(() => fetch("https://example.com"))).status
 * }))
 * ```
 *
 * @param environment the environment record whose proxy variables decide the route
 * @param options TLS options for each connection
 * @category constructors
 * @since 1.0.0-rc.17
 */
export const providerFetch = (
  environment: Readonly<Record<string, string | undefined>>,
  options: { readonly connect?: Undici.buildConnector.BuildOptions | undefined } = {}
): Effect.Effect<typeof globalThis.fetch, never, Scope.Scope> =>
  Effect.gen(function*() {
    const scope = yield* Scope.Scope
    const context = yield* Effect.context<Scope.Scope>()
    const acquire = Effect.uninterruptible(Effect.gen(function*() {
      const owned = yield* Scope.fork(scope)
      const pool = yield* dispatcher(environment, { allowH2: false, ...options }).pipe(
        Scope.provide(owned),
        Effect.onError((cause) => Scope.close(owned, Exit.failCause(cause)))
      )
      // Agent.close detaches active clients before their bodies drain. Keep an
      // abort signal owned by the child scope so host shutdown still ends them.
      const abort = new AbortController()
      const held = { dispatcher: pool, scope: owned, signal: abort.signal, drained: false }
      yield* Scope.addFinalizer(
        owned,
        Effect.sync(() => {
          if (!held.drained) abort.abort()
        })
      )
      return held
    }))
    let pool = yield* acquire
    const undici = yield* loadUndici
    const run = Effect.runPromiseWith(context)
    const replacement = yield* Semaphore.make(1)
    const retire = (used: typeof pool) =>
      replacement.withPermit(Effect.gen(function*() {
        if (pool !== used) return
        pool = yield* acquire
        yield* Effect.tryPromise(() => used.dispatcher.close()).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              used.drained = true
            })
          ),
          Effect.ignoreCause,
          Effect.ensuring(Scope.close(used.scope, Exit.void)),
          Effect.forkIn(scope)
        )
      }))
    return (async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) => {
      // Node's built-in Request and the package's Request have different brands.
      const target = input instanceof Request ? input.url : input
      const request = input instanceof Request
        ? {
          method: input.method,
          headers: input.headers,
          body: input.body,
          signal: input.signal,
          duplex: "half",
          ...init
        }
        : init
      const caller = Fiber.getCurrent()
      const logContext = caller ? Context.merge(context, caller.context) : context
      const result = await run(Effect.gen(function*() {
        // Diagnostics share the caller's context and can never prevent dispatch.
        yield* Effect.suspend(() =>
          Effect.logDebug("platform-node.provider-fetch").pipe(
            Effect.annotateLogs({ origin: new URL(String(target)).origin, protocol: "http/1.1" })
          )
        ).pipe(Effect.provideContext(logContext), Effect.ignoreCause)
        const used = pool
        const result = yield* Effect.result(Effect.tryPromise(() =>
          undici.fetch(target, {
            ...request,
            signal: request?.signal == null ? used.signal : AbortSignal.any([request.signal, used.signal]),
            dispatcher: used.dispatcher
          } as never)
        ))
        if (Result.isFailure(result)) {
          const code = (result.failure.cause as { cause?: { code?: string } } | null)?.cause?.code
          if (code === "ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC" || code === "ERR_SSL_BAD_RECORD_MAC_ALERT") {
            yield* retire(used).pipe(Effect.ignoreCause)
          }
        }
        return result
      }))
      if (Result.isFailure(result)) throw result.failure.cause
      return result.success
    }) as unknown as typeof globalThis.fetch
  })

/**
 * Every address the system resolver answers for `hostname`: `getaddrinfo`
 * through `node:dns`, the lookup Node itself makes for a connection. {@link layer}
 * provides it as the kernel's `HttpClient.ResolveHost`, so the web tools in
 * `@smthrs/std` check each of these addresses before the pinned client
 * connects to one of them. A name the resolver does not know fails.
 *
 * @example
 * ```ts
 * import { EgressHttpClient } from "@smthrs/platform-node"
 * import { Effect } from "effect"
 *
 * const addresses = Effect.runPromise(EgressHttpClient.resolveHost("localhost"))
 * ```
 *
 * @category resolvers
 * @since 1.0.0-rc.16
 */
export const resolveHost = (hostname: string): Effect.Effect<ReadonlyArray<string>, unknown> =>
  Effect.map(
    Effect.tryPromise(async () => {
      // Offline replay loads the client but never needs the system resolver.
      const { lookup } = await import("node:dns/promises")
      return lookup(hostname, { all: true })
    }),
    (answers) => answers.map((answer) => answer.address)
  )

/**
 * The Undici `HttpClient` to install, given the environment the process runs in.
 *
 * Use this wherever `NodeHttpClient.layerUndici` would otherwise be provided
 * under a layer that takes `HttpClient` from context — a model transport, a
 * judge, a fetch rule, a host bundle. The two differ only in whether the pool
 * honours `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`, which is the difference
 * between a request that reaches the gateway from inside a default-deny
 * sandbox and one the firewall drops.
 *
 * The client pins each web request to its checked addresses, and the layer
 * also provides {@link resolveHost} as the kernel's `HttpClient.ResolveHost`
 * that those addresses come from.
 *
 * @param environment the environment record whose proxy variables decide the route
 * @category layers
 * @since 1.0.0-rc.0
 */
export const layer = (
  environment: Readonly<Record<string, string | undefined>>
): Layer.Layer<HttpClient> => Layer.merge(pinnedClient(environment), Layer.succeed(ResolveHost)(resolveHost))

const pinnedClient = (
  environment: Readonly<Record<string, string | undefined>>
): Layer.Layer<HttpClient> =>
  Layer.effect(
    HttpClient,
    Effect.gen(function*() {
      const shared = yield* dispatcher(environment)
      const ordinary = yield* NodeHttpClient.makeUndici.pipe(Effect.provideService(NodeHttpClient.Dispatcher, shared))
      return withDestinationPinning(EffectHttpClient.transform(ordinary, (execute, request) =>
        Effect.gen(function*() {
          const destination = yield* Destination
          if (destination === undefined) return yield* execute
          const url = new URL(request.url)
          if (
            url.origin !== destination.origin || destination.addresses.length === 0 ||
            destination.addresses.some((address) => isIP(address) === 0)
          ) {
            return yield* Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  description: "Invalid pinned HTTP destination"
                })
              })
            )
          }
          // A live environment can change after the shared pool was built.
          // Pinned requests apply the same validation to their fresh dispatcher.
          if (invalidProxyVariable(environment) !== undefined) {
            return yield* Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  description: "Pinned HTTP requests require HTTP or HTTPS proxies"
                })
              })
            )
          }
          const undici = yield* loadUndici
          const makeAgent = yield* AgentFactory
          const addresses = destination.addresses.map((address) => ({ address, family: isIP(address) }))
          // Construction and its disposal are one uninterruptible step: an
          // interruption that lands after the agent exists but before the request
          // owns it would otherwise leave the agent neither destroyed nor closed.
          return yield* Effect.uninterruptibleMask((restore) => {
            const pinned = makeAgent(undici, {
              httpProxy: environment.http_proxy ?? environment.HTTP_PROXY ?? "",
              httpsProxy: environment.https_proxy ?? environment.HTTPS_PROXY ?? "",
              noProxy: exclusions(environment.no_proxy ?? environment.NO_PROXY ?? ""),
              // Tunnelling HTTP too prevents the proxy resolving the target hostname.
              proxyTunnel: true,
              connect: {
                lookup: (_hostname, options, callback) => {
                  const candidates = options.family
                    ? addresses.filter((item) => item.family === options.family)
                    : addresses
                  const first = candidates[0]
                  if (first === undefined) {
                    return callback(
                      new EgressAddressError({
                        code: "no_approved_address",
                        message: "No approved address for family"
                      }),
                      "",
                      4
                    )
                  }
                  if (options.all) callback(null, candidates)
                  else callback(null, first.address, first.family)
                }
              },
              clientFactory: (origin, options) => {
                const proxy = new undici.Pool(origin, options)
                const connect = proxy.connect.bind(proxy)
                // EnvHttpProxyAgent selects the route using the ORIGINAL hostname.
                // Only the proxy tunnel destination changes; endpoint TLS still uses
                // the original hostname for SNI and certificate verification.
                proxy.connect = (options: Undici.Dispatcher.ConnectOptions) => {
                  const address = addresses[0]!.address
                  const host = isIP(address) === 6 ? `[${address}]` : address
                  const authority = `${host}:${url.port || (url.protocol === "https:" ? "443" : "80")}`
                  return connect({ ...options, path: authority, headers: { ...options.headers, host: authority } })
                }
                return proxy
              }
            })
            const pinnedRequest = request.pipe(
              HttpClientRequest.setHeader("host", url.host),
              HttpClientRequest.removeHeader("proxy-authorization"),
              HttpClientRequest.removeHeader("connection"),
              HttpClientRequest.removeHeader("transfer-encoding"),
              HttpClientRequest.removeHeader("content-length")
            )
            return restore(NodeHttpClient.makeUndici.pipe(
              Effect.provideService(NodeHttpClient.Dispatcher, pinned),
              Effect.flatMap((client) => client.execute(pinnedRequest))
            )).pipe(Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? Effect.promise(() => pinned.destroy())
                // close prevents reuse immediately, but lets the active body drain.
                : Effect.sync(() => {
                  void pinned.close().catch(() => pinned.destroy())
                })
            ))
          })
        })))
    })
  )

/**
 * Owns one replaceable Undici pool in the caller's scope. Each replacement
 * receives the same middleware and closes the previous pool.
 *
 * @category constructors
 * @since 1.0.0
 */
export const rebuildableTransport = (
  acquire: Effect.Effect<Undici.Dispatcher, never, Scope.Scope>,
  decorate: (client: HttpClient) => Effect.Effect<HttpClient> = Effect.succeed
): Effect.Effect<
  {
    readonly client: HttpClient
    readonly rebuild: Effect.Effect<HttpClient>
  },
  never,
  Scope.Scope
> =>
  Effect.gen(function*() {
    const scope = yield* Scope.Scope
    const gate = yield* Semaphore.make(1)
    let held: Scope.Closeable | undefined = undefined
    const rebuild = gate.withPermit(Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        const owned = yield* Scope.fork(scope)
        const client = yield* restore(NodeHttpClient.makeUndici.pipe(
          Effect.provideServiceEffect(NodeHttpClient.Dispatcher, acquire),
          Effect.flatMap(decorate),
          Effect.provideService(Scope.Scope, owned)
        )).pipe(Effect.onExit((exit) => Exit.isSuccess(exit) ? Effect.void : Scope.close(owned, exit)))
        const previous = held
        held = owned
        if (previous !== undefined) yield* Scope.close(previous, Exit.void)
        return client
      })
    ))
    return { client: yield* rebuild, rebuild }
  })

/**
 * A model transport whose replacements retain the caller's grant store and
 * environment proxy policy. Pass it to RequestExecutor.makeWith in the host scope.
 *
 * @category constructors
 * @since 1.0.0
 */
export const guardedTransport = (environment: Readonly<Record<string, string | undefined>>) =>
  Effect.gen(function*() {
    const grants = yield* GrantStore
    return yield* rebuildableTransport(dispatcher(environment), (client) =>
      HttpClient.pipe(Effect.provide(KernelHttpClient.layer.pipe(
        Layer.provide(Layer.succeed(HttpClient)(client)),
        Layer.provide(Layer.succeed(GrantStore)(grants))
      ))))
  })
