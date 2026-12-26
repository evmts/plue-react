/** Runs the agent's program live, the way it runs today: each write happens as the program reaches it. */
import type { FlowBinding } from "@smthrs/harness"
import { Effect } from "effect"
import { runCell } from "../src/Cells.ts"

export interface Call {
  readonly name: string
  readonly result: "done" | "failed" | "unknown"
  readonly message: string
}

export interface LiveReport {
  readonly finished: boolean
  readonly calls: ReadonlyArray<Call>
}

const wait = /retryable=true(?:; retryAfterMillis=(\d+))?/

/**
 * `resend` is how the agent treats a failed call.
 * - "when told": it does what the package's error text says. A call marked retryable is made again after the stated
 *   wait, and a call whose outcome is unknown is not. This is a careful agent.
 * - "always": it makes any failed call again. This is a careless agent, kept as a check that duplicates get counted.
 */
export const runLive = <R>(
  bindings: ReadonlyArray<FlowBinding.Binding<R>>,
  program: string,
  session: string,
  resend: "when told" | "always" = "when told"
) => {
  const calls: Array<Call> = []
  const watched = bindings.map((binding): FlowBinding.Binding<R> => ({
    descriptor: binding.descriptor,
    run: (call) =>
      Effect.gen(function*() {
        for (let turn = 0;; turn++) {
          // A second try is a new call to the engine, as it would be if the agent wrote it again.
          const identity = turn === 0 ? call.identity : { ...call.identity, session: `${call.identity.session}/${turn}` }
          const result = yield* binding.run({ ...call, identity } as typeof call)
          const message = result.message ?? ""
          const told = wait.exec(message)
          if (result.outcome === "failure" && turn < 3 && (told !== null || (resend === "always" && !/denied|rejected/.test(message)))) {
            yield* Effect.sleep(Number(told?.[1] ?? 100))
            continue
          }
          calls.push({
            name: binding.descriptor.name,
            message,
            result: result.outcome === "success" ? "done" : /outcomeUnknown=true/.test(message) ? "unknown" : "failed"
          })
          return result
        }
      })
  }))
  return Effect.map(runCell(watched, program, session), (ran): LiveReport => ({
    finished: "done" in ran.ended && calls.every((call) => call.result === "done"),
    calls
  }))
}
