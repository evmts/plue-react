/** Arm A. The connector package exactly as published: its bindings, workflows, transport and approval hook. */
import { FlowBinding } from "@smthrs/harness"
import * as Connectors from "@smthrs/integrations/Connectors"
import { Cause, type Effect, Exit, Layer } from "effect"
import { type Account, type Approve, connect, type Place, transport } from "../src/Accounts.ts"
import { boot } from "../src/Engine.ts"
import { type LiveReport, runLive } from "./Agent.ts"

export const original = (
  place: Place,
  accounts: ReadonlyArray<Account>,
  approve: Approve,
  directory: string,
  resend: "when told" | "always" = "when told"
) => {
  const connected = connect(place, accounts, approve)
  const [first, ...others] = Connectors.workflows
    .filter((entry) => accounts.some((account) => account.provider === entry.service))
    .map((entry) => entry.registration)
  const runtime = boot(
    directory,
    Layer.mergeAll(first!, ...others).pipe(
      Layer.provideMerge(Connectors.layer.pipe(Layer.provide(transport(connected)))),
      Layer.provideMerge(connected)
    )
  )
  const bindings = Connectors.toBindings(accounts).map((binding) => FlowBinding.make(binding))
  const run = async (program: string, session: string): Promise<LiveReport> => {
    const exit = await runtime.runPromiseExit(runLive(bindings, program, session, resend) as Effect.Effect<LiveReport, unknown, never>)
    if (Exit.isSuccess(exit)) return exit.value
    // After a crash the engine will not repeat a write it cannot key, and ends the run. The write may have landed.
    const error = Cause.squash(exit.cause) as { readonly code?: string }
    if (error.code !== "irreversible_retry_requires_idempotency_key") throw error
    return { finished: false, calls: [{ name: "engine", result: "unknown", message: error.code }] }
  }
  return {
    run,
    stop: () => runtime.dispose()
  }
}
