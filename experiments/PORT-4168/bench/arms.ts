/** The designs under test. All of them send through the shipped transport. */
import { Action, RetryPolicy } from "@smthrs/flow"
import { Connectors, Core } from "@smthrs/integrations"
import { Effect, Layer, Option } from "effect"
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"
import { contracts, type Fields } from "../src/contracts.ts"
import { exchangeWith, hostLayer } from "../src/host.ts"
import { Ledger } from "../src/ledger.ts"
import { make } from "../src/settle.ts"

/** What the tool told its user. */
export type Told = "done" | "not-done" | "unknown"
export interface Arm {
  readonly run: (key: string, service: string, input: Fields) => Promise<Told>
  readonly close: () => void
}
export const TIMEOUT = 200

const runtime = (url: string) => {
  const layer = Connectors.layer.pipe(Layer.provideMerge(hostLayer(url, TIMEOUT)))
  return Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const context = yield* Layer.build(layer)
    return yield* Effect.provide(
      Effect.all({ client: Connectors.Connectors, host: Connectors.Host }),
      context
    )
  })))
}

/** The shipped policy: three attempts, half a second and then a second apart. */
const engineRetry = async (attempt: () => Promise<{ told: Told; failure?: unknown }>): Promise<Told> => {
  for (let count = 1;; count++) {
    const { failure, told } = await attempt()
    if (failure === undefined) return told
    const decision = RetryPolicy.decide(Core.ActionFailure.retryPolicy, { attempt: count, error: failure })
    if (decision._tag === "GiveUp") return told
    await sleep(decision.delayMs)
  }
}
const toFailure = (e: { outcomeUnknown: boolean; retryable: boolean; retryAfterMillis?: number }, reconciles: boolean) =>
  Core.ActionFailure.fromIntegrationError(
    new Core.IntegrationError.IntegrationError("delivery-failed", "The write failed.", { ...e }),
    { reconciles }
  )

/** Today. `blind` is the workaround of treating an unknown outcome as a failure to retry. */
export const today = async (url: string, blind: boolean): Promise<Arm> => {
  const { client } = await runtime(url)
  return {
    run: (_key, service, input) =>
      engineRetry(() =>
        Effect.runPromise(
          client.run(service, input, `c-${service}`).pipe(
            Effect.map(() => ({ told: "done" as Told })),
            Effect.catch((e) =>
              Effect.succeed({ told: (e.outcomeUnknown ? "unknown" : "not-done") as Told, failure: toFailure(e, blind) })
            )
          )
        )
      ),
    close: () => {}
  }
}

/**
 * The best improvement on the current stack: the shipped `Action.once`, given
 * an adapter for each provider that can be searched. `cautiousMs` makes every
 * miss wait that long before it counts, which is all `find(key)` can do since
 * it is not told when, or whether, a write was sent.
 */
export const once = async (url: string, cautiousMs = 0): Promise<Arm> => {
  const { host } = await runtime(url)
  const exchange = exchangeWith(host)
  const all = contracts({ settleMs: 0 })
  const fallback = await today(url, false)
  class Lost {
    readonly outcomeUnknown: boolean
    readonly retryable: boolean
    readonly retryAfterMillis?: number
    constructor(outcomeUnknown: boolean, retryAfterMillis?: number) {
      this.outcomeUnknown = outcomeUnknown
      this.retryable = retryAfterMillis !== undefined
      if (retryAfterMillis !== undefined) this.retryAfterMillis = retryAfterMillis
    }
  }
  return {
    run: (key, service, input) => {
      const contract = all[service]
      if (contract === undefined || contract.mode === "opaque" || contract.mode === "callback") return fallback.run(key, service, input)
      const operation = Connectors.operations.find((item) => item.service === service && item.kind === "write")!
      const lookup = async (id: string): Promise<Option.Option<Fields>> => {
        const answer = await exchange(service, contract.mode === "state" ? contract.read(input) : contract.find(input, id))
        if (answer._ !== "reply") throw new Lost(true)
        if (contract.mode === "state") {
          return contract.value(answer.reply) === contract.wanted(input) ? Option.some(input) : Option.none()
        }
        const hit = contract.found(answer.reply)
        return hit === undefined ? Option.none() : Option.some(operation.decode(hit, input))
      }
      const id = randomUUID()
      const keyed = Action.keyed({
        find: (k) =>
          Effect.tryPromise({
            try: async () => {
              const until = Date.now() + cautiousMs
              for (;;) {
                const last = Date.now() >= until
                const hit = await lookup(k)
                if (Option.isSome(hit) || last) return hit
                await sleep(Math.min(250, Math.max(1, until - Date.now())))
              }
            },
            catch: (e) => e instanceof Lost ? e : new Lost(true)
          }),
        perform: (k) =>
          Effect.tryPromise({
            try: async () => {
              const plan = operation.request(input)
              const answer = await exchange(service, "stamp" in contract ? contract.stamp(plan, k) : plan)
              if (answer._ === "reply") return operation.decode(answer.reply, input)
              throw new Lost(answer._ === "lost", answer._ === "clear" ? answer.retryAfterMillis : undefined)
            },
            catch: (e) => e instanceof Lost ? e : new Lost(true)
          })
      })
      return engineRetry(() =>
        Effect.runPromise(
          Action.once("write", keyed, { key: id }).pipe(
            Effect.map(() => ({ told: "done" as Told })),
            Effect.catch((e: Lost) =>
              Effect.succeed({ told: (e.outcomeUnknown ? "unknown" : "not-done") as Told, failure: toFailure(e, true) })
            )
          )
        )
      )
    },
    close: () => {}
  }
}

/** The candidate. `settleMs: 0` is the negative control that trusts a miss at once. */
export const settled = async (url: string, path: string, settleMs: number, patienceMs = 9000): Promise<Arm> => {
  const { host } = await runtime(url)
  const ledger = new Ledger(path)
  let report: (identity: string, receipt: Fields) => boolean = () => false
  const hook = createServer(async (req, res) => {
    let text = ""
    for await (const chunk of req) text += chunk
    const form = new URLSearchParams(text)
    report(new URL(req.url!, "http://hook").searchParams.get("write") ?? "", {
      sid: form.get("MessageSid"),
      status: form.get("MessageStatus")
    })
    res.end()
  })
  await new Promise<void>((done) => hook.listen(0, "127.0.0.1", done))
  const callbackUrl = `http://127.0.0.1:${(hook.address() as { port: number }).port}/`
  const settler = make({
    ledger,
    operations: Connectors.operations,
    contracts: contracts({ settleMs, callbackUrl }),
    exchange: exchangeWith(host),
    patienceMs
  })
  report = settler.report
  return {
    run: async (key, service, input) => {
      const { state } = await settler.run(key, service, input)
      return state === "landed" ? "done" : state === "not-applied" ? "not-done" : "unknown"
    },
    close: () => {
      hook.closeAllConnections()
      hook.close()
      ledger.dispose()
    }
  }
}
