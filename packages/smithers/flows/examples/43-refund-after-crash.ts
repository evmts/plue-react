/**
 * Kill a worker in the middle of a refund and still refund the customer once.
 *
 * The worker is killed with SIGKILL while its request to the payment provider
 * is open, so nothing records whether the money moved. A second worker over the
 * same SQLite file runs the step again, and `Action.once` looks for the refund
 * by the step's own key before it makes one. The provider does not deduplicate:
 * a second request is a second refund.
 *
 * Usage: `node --import vibelang/register 43-refund-after-crash.ts <sqlite file>`
 */
import { Action, Capability, Flow, Interpreter, RetryPolicy } from "@smthrs/flows"
import { NodeRuntime } from "@smthrs/platform-node"
import * as Effect from "effect/Effect"
import { FetchHttpClient, HttpBody, HttpClient, HttpClientResponse } from "effect/http"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as References from "effect/References"
import * as Schema from "effect/Schema"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, resolve } from "node:path"
import { json, text } from "node:stream/consumers"
import { fileURLToPath, pathToFileURL } from "node:url"

const RefundRequest = Schema.Struct({ orderId: Schema.String, amountCents: Schema.Int })
const Refund = Schema.Struct({ id: Schema.String, ...RefundRequest.fields })

/** The provider gave no usable answer, so the caller cannot tell what it holds. */
export class ProviderError extends Schema.TaggedError<ProviderError>()("ProviderError", {
  message: Schema.String
}) {}

/** Its `idempotencyKey` lets the engine repeat an attempt that died, which is safe only through `Action.once`. */
export const IssueRefund = Action.make("examples/refund/Issue", {
  payload: RefundRequest.fields,
  success: Refund,
  error: ProviderError,
  tier: "irreversible",
  idempotencyKey: "examples/refund/issue/v1",
  retryPolicy: RetryPolicy.make({ initialMs: 200, factor: 2, maxMs: 5_000, maxAttempts: 5 })
})

export const RefundTicket = Flow.make("examples/refund/Ticket", {
  payload: RefundRequest.fields,
  success: Refund,
  error: ProviderError,
  body: (payload) => IssueRefund.call(payload)
})

/** Anything but a 2xx in the expected shape fails. It is never read as "no refund"; the engine asks again. */
const read = <A, I, E, R>(sent: Effect.Effect<HttpClientResponse.HttpClientResponse, E, R>, body: Schema.Codec<A, I>) =>
  sent.pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(body)),
    Effect.timeout("10 seconds"),
    Effect.mapError((cause) => new ProviderError({ message: String(cause) }))
  )

/** The key travels as the refund's `reference`. Orders and amounts repeat, so only the reference finds it. */
const refunds = (endpoint: string, refund: typeof RefundRequest.Type) =>
  Action.keyed({
    find: (key) =>
      read(HttpClient.get(`${endpoint}?reference=${key}`), Schema.Array(Refund)).pipe(
        Effect.map((found) => Option.fromUndefinedOr(found[0]))
      ),
    perform: (key) =>
      read(HttpClient.post(endpoint, { body: HttpBody.jsonUnsafe({ ...refund, reference: key }) }), Refund)
  })

/** The host denies network access by default. These rules open one origin to the two methods the refund uses. */
const rules = (endpoint: string) =>
  (["net:get", "net:post"] as const).map((action) =>
    new Capability.Permission.Rule({
      effect: "allow",
      pattern: new Capability.Capability.CapabilityPattern({ action, resource: new URL(endpoint).origin })
    })
  )

/** Two refunds that look alike, for two broken mugs in one order. Both are owed. */
const tickets = ["ticket-1", "ticket-2"]
const mug = { orderId: "order-1001", amountCents: 2_500 }

/** The worker: settles each ticket in the run its id names. */
const work = (filename: string, endpoint: string) =>
  Effect.forEach(tickets, (executionId) => Effect.map(RefundTicket.execute(mug, { executionId }), ({ id }) => id)).pipe(
    Effect.provide(NodeRuntime.layerHost(
      {
        filename,
        workspaceRoot: dirname(filename),
        // Both workers use one `hostId`, so the second can see that the process holding the run is gone.
        owner: { hostId: "examples/refunds" },
        signals: [],
        rules: rules(endpoint)
      },
      Layer.mergeAll(
        IssueRefund.toLayer((refund) => Action.once("refund", refunds(endpoint, refund))),
        Interpreter.layer(RefundTicket)
      ).pipe(Layer.provideMerge(Action.layerImplementations), Layer.provide(FetchHttpClient.layer))
    )),
    Effect.scoped
  )

/** Whether the first refund reaches the provider's books before the worker dies. */
export type CrashPoint = "before-write" | "after-write"

/** Never answers the first refund request, answers 503 to the next lookup, and then behaves. */
const openProvider = (crash: CrashPoint) => {
  const books: Array<Record<string, unknown>> = []
  const requests: Array<string> = []
  const stranded = Promise.withResolvers<void>()
  let state: "fresh" | "down" | "up" = "fresh"
  const server = createServer(async (request, response) => {
    const answer = (status: number, body: unknown) => {
      requests.push(`${request.method} ${status}`)
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
    }
    if (request.method === "GET") {
      if (state !== "down") return answer(200, books.filter(({ reference }) => request.url?.endsWith(`=${reference}`)))
      state = "up"
      return answer(503, {})
    }
    const asked = await json(request).catch(() => undefined)
    if (typeof asked !== "object") return answer(400, {})
    const refund = { ...asked, id: `refund-${books.length + 1}` }
    if (state !== "fresh" || crash === "after-write") books.push(refund)
    if (state !== "fresh") return answer(201, refund)
    state = "down"
    requests.push("POST unanswered")
    stranded.resolve()
  }).listen(0, "127.0.0.1")
  return { books, requests, server, stranded: stranded.promise }
}

export interface Summary {
  readonly firstWorker: NodeJS.Signals | null
  /** The refund each ticket settled to, as the second worker reported it. */
  readonly settled: ReadonlyArray<string>
  /** How many refunds the provider made. */
  readonly refunds: number
  /** Every request the provider saw, from both workers. */
  readonly requests: ReadonlyArray<string>
}

export const main = (filename: string, crash: CrashPoint = "after-write"): Effect.Effect<Summary> =>
  Effect.promise(async (signal) => {
    const { books, requests, server, stranded } = openProvider(crash)
    try {
      await once(server, "listening")
      const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/refunds`
      const start = () =>
        spawn(
          process.execPath,
          ["--import", import.meta.resolve("vibelang/register"), fileURLToPath(import.meta.url), filename, endpoint],
          { stdio: ["ignore", "pipe", "inherit"], signal, timeout: 60_000, killSignal: "SIGKILL" }
        )
      const first = start()
      const ended = once(first, "close")
      if (await Promise.race([stranded, ended])) throw new Error("the first worker ended before its refund")
      first.kill("SIGKILL")
      await ended

      const second = start()
      const [settled, [code]] = await Promise.all([text(second.stdout), once(second, "close")])
      if (code !== 0) throw new Error(`the second worker exited with ${code}`)
      return { firstWorker: first.signalCode, settled: JSON.parse(settled), refunds: books.length, requests }
    } finally {
      server.close()
      server.closeAllConnections()
    }
  })

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [filename, endpoint] = process.argv.slice(2)
  if (filename === undefined) throw new Error("usage: 43-refund-after-crash.ts <sqlite file>")
  // `main` starts this same file as its worker, with the provider's address.
  const program: Effect.Effect<unknown, unknown> = endpoint === undefined
    ? main(resolve(filename))
    : work(filename, endpoint)
  const result = await Effect.runPromise(Effect.provideService(program, References.MinimumLogLevel, "Warning"))
  process.stdout.write(`${JSON.stringify(result)}\n`)
}
