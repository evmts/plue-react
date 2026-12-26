/**
 * The bench both designs run on: two real durable engines over their own
 * SQLite files, a real HTTP listener, and a real reverse proxy between them.
 * Nothing here is a mock of the package under test.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"
import { FlowProxy, FlowProxyServer, type Hosts } from "@smthrs/engine"
import type { Flow } from "@smthrs/flow"
import { StepBoundary, WorkspaceSandbox } from "@smthrs/engine-store"
import { HostLiveness, NodeRuntime, TestNodeRuntime } from "@smthrs/platform-node"
import * as AtomicFileSystem from "@smthrs/platform-node/AtomicFileSystem"
import { Effect, Layer, Logger, References } from "effect"
import { FetchHttpClient, HttpRouter } from "effect/http"
import { RpcClient, RpcSerialization, RpcServer } from "effect/rpc"
import * as http from "node:http"
import type { AddressInfo } from "node:net"
import { dirname } from "node:path"

/** A durable engine over one SQLite file, as the repository's own examples compose it. */
export const durable = (filename: string, host: string) => TestNodeRuntime.durableEngine(filename, host)

/** The same engine resuming at most two runs at a time after a restart, as the browser client composes it. */
export const durableLikeBrowser = (filename: string, host: string) =>
  NodeRuntime.layer(
    {
      filename,
      workspaceRoot: dirname(filename),
      owner: { hostId: host },
      isAlive: HostLiveness.sameHostPidProbe,
      resumeConcurrency: 2
    },
    StepBoundary.layer,
    WorkspaceSandbox.layerFileSystem(),
    Layer.empty
  ).pipe(
    Layer.provideMerge(TestNodeRuntime.stubJj),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(AtomicFileSystem.layer)
  )

/** `connect` for a `Hosts` table, exactly as the package's placement guide writes it. */
export const connectTo = (url: string): Extract<Hosts.Binding, { _tag: "Proxy" }>["connect"] => (group) =>
  RpcClient.make(group).pipe(
    Effect.provide(
      RpcClient.layerProtocolHttp({ url }).pipe(
        Layer.provide(RpcSerialization.layerJson),
        Layer.provide(FetchHttpClient.layer)
      )
    )
  )

/** Serves an RPC group over HTTP on one route, as the serving guide does. */
export const serve = (group: unknown, handlers: Layer.Layer<any, never, any>, path = "/" as `/${string}`) =>
  RpcServer.layerHttp({ group: group as never, path, protocol: "http", disableFatalDefects: true })
    .pipe(Layer.provide(handlers as never), Layer.provide(RpcSerialization.layerJson))

/** `flows` behind the package's own `FlowProxyServer`. */
export const serveProxy = (flows: readonly [Flow.Any, ...Array<Flow.Any>]) =>
  serve(FlowProxy.toRpcGroup(flows), FlowProxyServer.layerRpcHandlers(flows) as never)

/**
 * An HTTP listener on `port` (0 picks one) for the routes a holder registers. Stopping it waits half a second for
 * open requests rather than the server's default 20 s, which any design with a wait open would use up in full.
 */
export const listen = <E, R>(routes: Layer.Layer<never, E, R>, server: http.Server, port = 0) =>
  HttpRouter.serve(routes, { disableLogger: true, disableListenLog: true }).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(() => server, { host: "127.0.0.1", port, gracefulShutdownTimeout: "500 millis" })
    )
  )

export const portOf = (server: http.Server): number => (server.address() as AddressInfo).port

/** Keeps the engines' own INFO lines out of a report. */
export const quiet = Layer.mergeAll(
  Layer.succeed(References.MinimumLogLevel, "None"),
  Logger.layer([])
)

export interface Front {
  readonly url: string
  /** Requests accepted since the start. */
  requests: number
  /** Requests open right now, and the most open at once. */
  open: number
  peak: number
  /** `true` answers every request with a `status` page, as a load balancer with no healthy target does. */
  down: boolean
  status: number
  /** `true` swallows every request, as a network that drops packets does; those stay unanswered when it ends. */
  silent: boolean
  /** Answers this many requests 502 after the holder has already handled them: the answer is lost, the work is not. */
  lose: number
  /** Where requests go; a restarted holder may listen elsewhere. */
  target: number
  readonly close: () => Promise<void>
}

/**
 * A reverse proxy with the one behaviour every stock proxy shares: an answer
 * that has not started within `idleMs` is replaced by a 504 page (nginx
 * `proxy_read_timeout` 60 s, AWS ALB 60 s, Cloudflare 100 s), and an
 * unreachable upstream by a 502 page.
 */
export const front = (target: number, idleMs: number): Promise<Front> =>
  new Promise((resolve) => {
    const page = (response: http.ServerResponse, status: number) => {
      if (response.headersSent) return response.destroy()
      response.writeHead(status, { "content-type": "text/html" })
      response.end(`<html><body><h1>${status}</h1></body></html>`)
    }
    const server = http.createServer((request, response) => {
      state.requests++
      state.open++
      state.peak = Math.max(state.peak, state.open)
      response.on("close", () => state.open--)
      if (state.silent) return
      if (state.down) return page(response, state.status)
      const upstream = http.request(
        { host: "127.0.0.1", port: state.target, path: request.url, method: request.method, headers: request.headers },
        (answer) => {
          if (state.lose > 0) {
            state.lose--
            answer.resume()
            return page(response, 502)
          }
          response.writeHead(answer.statusCode ?? 502, answer.headers)
          answer.pipe(response)
        }
      )
      upstream.setTimeout(idleMs, () => {
        page(response, 504)
        upstream.destroy()
      })
      upstream.on("error", () => page(response, 502))
      response.on("close", () => upstream.destroy())
      request.pipe(upstream)
    })
    const state: Front = {
      url: "",
      requests: 0,
      open: 0,
      peak: 0,
      down: false,
      status: 503,
      silent: false,
      lose: 0,
      target,
      close: () =>
        new Promise((done) => {
          server.close(() => done())
          server.closeAllConnections()
        })
    }
    server.listen(0, "127.0.0.1", () => resolve(Object.assign(state, { url: `http://127.0.0.1:${portOf(server)}/` })))
  })
