/**
 * Refund a customer once, even when the worker dies after the money moved.
 *
 * The payment provider records the refund and never answers, and the worker is
 * killed with SIGKILL while it waits. The journal holds the agent's answer but
 * no outcome for the refund. A second worker over the same SQLite file reuses
 * the agent's answer, meets a provider outage, retries, and then adopts the
 * refund it finds under its key instead of paying again.
 *
 * A second ticket for the same amount still gets its own refund, because the key
 * comes from the execution and not from what the refund looks like.
 *
 * Run it with `node 43-refund-after-crash.ts <new sqlite file>`.
 */
import { NodeHost } from "@smthrs/platform-node"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ChildProcess from "effect/process/ChildProcess"
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner"
import * as Stream from "effect/Stream"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { resolve } from "node:path"
import { fileURLToPath } from "node:url"

const workerProgram = fileURLToPath(new URL("./43-refund-worker.ts", import.meta.url))

export interface Worker {
  /** Null when the worker was killed. */
  readonly exitCode: number | null
  readonly agentCalls: number
  /** The refund the run settled with, when it settled. */
  readonly refund: unknown
  readonly stderr: string
}

export interface Summary {
  readonly killed: Worker
  readonly resumed: Worker
  readonly secondTicket: Worker
  /** Every request the provider received, in order. */
  readonly requests: ReadonlyArray<string>
  /** Every refund the provider made. More than one per ticket is a double payment. */
  readonly refunds: ReadonlyArray<unknown>
}

/**
 * A loopback payment provider. It stores the caller's reference but never
 * deduplicates by it, so a repeated POST pays twice. It keeps the first
 * refund's answer to itself and reports it through `committed`; the first lookup
 * after that finds it down.
 */
const provider = Effect.gen(function*() {
  const committed = yield* Deferred.make<void>()
  const refunds: Array<{ readonly reference: string; readonly refund: unknown }> = []
  const requests: Array<string> = []
  let outage = false
  const server = createServer((request, response) => {
    const answer = (status: number, body: unknown) => {
      requests.push(`${request.method} ${status}`)
      response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
    }
    if (request.method === "GET") {
      if (outage) {
        outage = false
        return answer(503, { error: "try again" })
      }
      const found = refunds.find(({ reference }) => request.url === `/refunds/${reference}`)
      return found === undefined ? answer(404, { error: "no such refund" }) : answer(200, found.refund)
    }
    let body = ""
    request.on("data", (chunk) => body += chunk).on("end", () => {
      const { reference, ...asked } = JSON.parse(body)
      const refund = { id: `refund-${refunds.length + 1}`, ...asked }
      refunds.push({ reference, refund })
      if (refunds.length > 1) return answer(201, refund)
      requests.push("POST recorded, no answer")
      outage = true
      Effect.runFork(Deferred.succeed(committed, undefined))
    })
  })
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void))
    }),
    () =>
      Effect.sync(() => {
        server.close()
        server.closeAllConnections()
      })
  )
  return {
    committed: Deferred.await(committed),
    refunds,
    requests,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }
})

/** Runs one worker process to its end, or kills it when `killWhen` completes. */
const runWorker = (options: {
  readonly filename: string
  readonly url: string
  readonly ticketId: string
  readonly nodeArguments: ReadonlyArray<string>
  readonly killWhen?: Effect.Effect<void>
}) =>
  Effect.gen(function*() {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [...options.nodeArguments, workerProgram, options.filename, options.url, options.ticketId],
        { stdin: "ignore", killSignal: "SIGKILL" }
      )
    )
    const text = (stream: typeof child.stdout) => stream.pipe(Stream.decodeText(), Stream.mkString)
    const settled = Effect.all({
      stdout: text(child.stdout),
      stderr: text(child.stderr),
      // A killed process has no exit code.
      exitCode: child.exitCode.pipe(Effect.map(Number), Effect.orElseSucceed(() => null))
    }, { concurrency: "unbounded" })
    const kill = options.killWhen === undefined
      ? Effect.void
      : options.killWhen.pipe(Effect.andThen(child.kill({ killSignal: "SIGKILL" })))
    // A worker that exits before the kill ends the wait too.
    const [ended] = yield* Effect.all([
      settled,
      Effect.raceFirst(kill, child.exitCode.pipe(Effect.ignore))
    ], { concurrency: "unbounded" })
    const lines = ended.stdout.split("\n")
    const refunded = lines.find((line) => line.startsWith("refunded "))
    return {
      exitCode: ended.exitCode,
      agentCalls: lines.filter((line) => line === "agent-called").length,
      refund: refunded === undefined ? undefined : JSON.parse(refunded.slice("refunded ".length)),
      stderr: ended.stderr
    } satisfies Worker
  }).pipe(Effect.scoped, Effect.timeout("60 seconds"))

/**
 * Kills one worker, resumes its run in another, then refunds a second ticket.
 *
 * `nodeArguments` are the flags the workers start with, for a checkout whose
 * sources need a loader.
 */
export const main = (
  filename: string,
  nodeArguments: ReadonlyArray<string> = process.execArgv
): Effect.Effect<Summary> =>
  Effect.gen(function*() {
    const { committed, refunds, requests, url } = yield* provider
    const options = { filename, url, nodeArguments }
    const killed = yield* runWorker({ ...options, ticketId: "ticket-1", killWhen: committed })
    const resumed = yield* runWorker({ ...options, ticketId: "ticket-1" })
    const secondTicket = yield* runWorker({ ...options, ticketId: "ticket-2" })
    return { killed, resumed, secondTicket, requests, refunds: refunds.map(({ refund }) => refund) }
  }).pipe(
    Effect.scoped,
    Effect.provide(NodeHost.NodeChildProcessSpawner.layer.pipe(
      Layer.provide(Layer.mergeAll(NodeHost.NodeFileSystem.layer, NodeHost.NodePath.layer))
    )),
    Effect.orDie
  )

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const filename = process.argv[2]
  if (filename === undefined) throw new Error("usage: 43-refund-after-crash.ts <new sqlite file>")
  console.log(JSON.stringify(await Effect.runPromise(main(resolve(filename))), null, 2))
}
