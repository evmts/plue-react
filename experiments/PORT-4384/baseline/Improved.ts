/**
 * Arm B. The best improvement found within the current design: the same
 * bindings and the same live program, with every write made through the
 * package's `Action.once`, the engine's retry policy for busy services, a
 * search that waits out the index, delivery reports, one question per write
 * however often it is tried, and a second look at the target after the yes.
 *
 * It uses the same knowledge of each service as the change sets do.
 */
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { FlowBinding } from "@smthrs/harness"
import * as Connectors from "@smthrs/integrations/Connectors"
import { Effect, Layer, Schema } from "effect"
import { type Account, type Approve, connect, outside as reach, type Place, transport } from "../src/Accounts.ts"
import { canonical } from "../src/ChangeSet.ts"
import { boot } from "../src/Engine.ts"
import { attempts, retry, Trouble, type Waits, write } from "../src/Once.ts"
import { type Request, services } from "../src/Services.ts"
import { type LiveReport, runLive } from "./Agent.ts"

const Data = Schema.Record(Schema.String, Schema.Json)
const Call = Schema.Struct({ connection: Schema.String, input: Data })

export const improvedWrites = Connectors.operations.filter((operation) => operation.kind === "write" && services.has(operation.service))
  .map((operation) => {
    const service = services.get(operation.service)!
    const action = Action.make(`improved/${operation.service}/${operation.name}`, {
      payload: Call,
      success: Data,
      error: Trouble,
      implementationVersion: "1",
      tier: "irreversible",
      idempotencyKey: ({ input }) => canonical(input),
      retryPolicy: retry
    })
    const layer = (place: Place, waits: Waits) =>
      action.toLayer(({ connection, input }) =>
        Effect.gen(function*() {
          const outside = reach(place)
          const request = operation.request(input) as Request
          const before = yield* Effect.promise(() => service.before(outside, request))
          const attempt = yield* Action.CurrentAttempt
          const values = yield* write({ service: operation.service, connection, request, before }, outside, waits).pipe(
            Effect.mapError((error) =>
              error._tag === "changes/TryAgain" && attempt >= attempts
                ? Trouble.members[1].make({ because: "refused", message: error.message })
                : error
            )
          )
          return operation.decode(service.reply(request, values, before), input) as typeof Data.Type
        }), { implementationVersion: "1" })
    const name = `connectors.${operation.service}.${operation.name}`
    const flow = Flow.make(name, { payload: Call, success: Data, error: Trouble, body: (payload) => action.call(payload) })
    return { operation, service, action, flow, name, layer }
  })

/** Asks once per exact request, then checks that the target is still what the person was looking at. */
export const askOnce = (place: Place, person: Approve, said: Set<string>): Approve => (name, request) =>
  Effect.gen(function*() {
    const id = `${name} ${canonical(request)}`
    if (said.has(id)) return true
    const service = services.get(name)!
    const look = Effect.promise(() => service.before(reach(place), request))
    const shown = service.replaces(request, yield* look)
    if (!(yield* person(name, request))) return false
    if (canonical(service.replaces(request, yield* look)) !== canonical(shown)) return false
    said.add(id)
    return true
  })

export const improved = (
  place: Place,
  accounts: ReadonlyArray<Account>,
  person: Approve,
  directory: string,
  waits: Waits,
  said: Set<string> = new Set()
) => {
  const connected = connect(place, accounts, askOnce(place, person, said))
  const layers: ReadonlyArray<Layer.Layer<any, never, any>> = [
    ...improvedWrites.map((entry) => Interpreter.layer(entry.flow).pipe(Layer.provideMerge(entry.layer(place, waits)))),
    ...Connectors.workflows.filter((entry) => !services.has(entry.service) && accounts.some((account) => account.provider === entry.service))
      .map((entry) => entry.registration)
  ]
  const host = transport(connected)
  const runtime = boot(
    directory,
    Layer.mergeAll(layers[0]!, ...layers.slice(1)).pipe(
      Layer.provideMerge(Connectors.layer.pipe(Layer.provideMerge(host))),
      Layer.provideMerge(connected)
    )
  )
  const bindings = Connectors.toBindings(accounts).map((binding) => {
    const entry = improvedWrites.find((candidate) => candidate.name === binding.flow.name)
    const connection = accounts.find((account) => account.provider === entry?.operation.service)?.id
    if (entry === undefined || connection === undefined) return FlowBinding.make(binding)
    return FlowBinding.make({
      flow: binding.flow,
      handler: ({ input }, call) => entry.flow.execute({ connection, input }, { executionId: JSON.stringify([connection, entry.name, call.identity]) }),
      publicError: (error) => {
        const trouble = error as typeof Trouble.Type
        return trouble._tag === "changes/Stopped" && trouble.because === "unproven"
          ? `${trouble.message} (outcomeUnknown=true; retryable=false).`
          : `${trouble.message} (outcomeUnknown=false; retryable=false).`
      }
    })
  })
  return {
    run: (program: string, session: string) => runtime.runPromise(runLive(bindings as never, program, session) as never) as Promise<LiveReport>,
    stop: () => runtime.dispose()
  }
}
