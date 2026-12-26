/** Builds a settler over the shipped transport, for the tests, the crash child and the demo. */
import { Connectors } from "@smthrs/integrations"
import { Effect, Layer } from "effect"
import { contracts } from "../src/contracts.ts"
import { exchangeWith, hostLayer } from "../src/host.ts"
import { Ledger } from "../src/ledger.ts"
import { make } from "../src/settle.ts"

export const open = async (
  url: string,
  path: string,
  options: { settleMs?: number; patienceMs?: number; callbackUrl?: string } = {}
) => {
  const host = await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const context = yield* Layer.build(hostLayer(url, 200))
    return yield* Effect.provide(Effect.service(Connectors.Host), context)
  })))
  const ledger = new Ledger(path)
  const settler = make({
    ledger,
    operations: Connectors.operations,
    contracts: contracts({ settleMs: options.settleMs ?? 1500, callbackUrl: options.callbackUrl ?? "http://127.0.0.1:9/" }),
    exchange: exchangeWith(host),
    patienceMs: options.patienceMs ?? 6000
  })
  return { ledger, settler }
}
export const truth = async (url: string) => (await fetch(`${url}/__truth`)).json() as Promise<any>
export const issue = (summary: string) => ({ projectKey: "OPS", issueType: "Task", summary })
