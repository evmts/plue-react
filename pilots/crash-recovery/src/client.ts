/** One client process. Prints exactly one JSON line: what it says happened to the approved action. */
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import { type ClientOptions, makeFlow, makeHost } from "./flow.ts"
import type { Decision } from "./plan.ts"

const options = JSON.parse(process.argv[2]!) as ClientOptions
const flow = makeFlow(options)
const exit = await Effect.runPromise(
  flow.execute({}, { executionId: "approved-action-1" }).pipe(
    Effect.provide(makeHost(options, flow)),
    Effect.scoped,
    Effect.exit
  )
)
const decide = (): Decision => {
  if (Exit.isSuccess(exit)) return { _tag: "completed", receipt: exit.value }
  const detail = Cause.pretty(exit.cause)
  // The candidate's typed stop, and the engine's own refusal to repeat an unkeyed write.
  return /OutcomeUnknown|IrreversibleRetryRequiresIdempotencyKey/.test(`${detail} ${JSON.stringify(exit.cause)}`)
    ? { _tag: "stopped" }
    : { _tag: "error", detail: detail.slice(0, 400) }
}
process.stdout.write(`${JSON.stringify(decide())}\n`, () => process.exit(0))
