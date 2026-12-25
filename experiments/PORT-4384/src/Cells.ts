/** Runs an agent program (a code-mode cell) in the package's own QuickJS realm against a set of flow bindings. */
import { Cell, type FlowBinding } from "@smthrs/harness"
import * as QuickJSSandbox from "@smthrs/harness/QuickJSSandbox"
import { Effect } from "effect"

export interface Ran {
  readonly calls: number
  /** What the program handed to `ctx.done`, or how it stopped. */
  readonly ended: { readonly done: unknown } | { readonly stopped: string }
}

/**
 * `session` and `frame` name the run. Replaying the same program under the same
 * session gives every call the identity it had, which is what lets the engine
 * answer a finished call from its record.
 */
export const runCell = <R>(
  bindings: ReadonlyArray<FlowBinding.Binding<R>>,
  source: string,
  session: string
): Effect.Effect<Ran, unknown, R> =>
  Effect.scoped(Effect.gen(function*() {
    const services = yield* Effect.context<R>()
    const byName = new Map(bindings.map((binding) => [binding.descriptor.name, binding]))
    const flows = Object.fromEntries(bindings.map((binding) => [binding.descriptor.name, Cell.project(binding.descriptor)]))
    const sandbox = yield* QuickJSSandbox.make
    const realm = yield* sandbox.openRealm!({ flows })
    const cell = Cell.source(source)
    let calls = 0
    const frame = yield* realm.evaluate({
      cell,
      frame: 0,
      call: (invocation) => {
        const binding = byName.get(invocation.flow)
        if (binding === undefined) {
          return Effect.succeed(Cell.CallResult.new({
            outcome: "failure",
            value: null,
            message: `No flow is named ${invocation.flow}. Read ctx.flows.`
          }))
        }
        calls++
        const call = Cell.callOf(binding.descriptor, {
          input: invocation.input,
          identity: new Cell.CallIdentity({
            session,
            frame: 0,
            cell: cell.digest,
            ordinal: invocation.ordinal,
            declaration: Cell.declarationDigest(binding.descriptor),
            layers: []
          })
        })
        return Effect.provide(binding.run(call), services)
      }
    })
    const outcome = frame.outcome
    if (outcome._tag === "settled") {
      return outcome.transition._tag === "complete"
        ? { calls, ended: { done: outcome.transition.value ?? outcome.transition.output } }
        : { calls, ended: { stopped: "the program ended without a result" } }
    }
    return { calls, ended: { stopped: outcome.message } }
  }))
