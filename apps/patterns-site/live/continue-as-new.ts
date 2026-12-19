import { FlowEngine } from "@smthrs/engine"
import { Action, Flow, FlowRuntime, Interpreter } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { On, Trigger } from "@smthrs/triggers"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Schema from "effect/Schema"
import * as Digest from "effect/crypto/Digest"
import * as SecureRandom from "effect/crypto/SecureRandom"


const Shipment = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,32}$/)),
  units: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1000000 }))
})
const Entries = Schema.NonEmptyArray(Shipment).check(Schema.isMaxLength(16))
const State = Schema.Struct({
  remaining: Schema.Array(Shipment), completed: Schema.Array(Schema.String),
  cursor: Schema.Int, total: Schema.Int
})
export const Batch = Action.make("examples/ShipmentBatch", { payload: State, success: State })
type Inventory = Flow.Flow<"continue-as-new", typeof State, typeof State, typeof Schema.Never,
  Action.Requirement<"examples/ShipmentBatch">>
export const ContinueAsNew: Inventory = Flow.make("continue-as-new", {
  payload: State, success: State, maxRounds: 8,
  body: Node.capture({ version: "inventory/1" }, state =>
    Node.branch(Batch.call(state), {
      if: Node.capture({ version: "end/1" }, next => next.remaining.length === 0),
      then: next => Flow.done(next),
      else: next => ContinueAsNew.to(next)
    }))
})
export const trigger = Trigger.bind({ flow: ContinueAsNew, title: "Continue-as-new", on: On.manual() })

export async function run(input: string, signal?: AbortSignal) {
  const entries = Schema.decodeUnknownSync(Entries)(JSON.parse(input))
  const byId = new Map<string, number>()
  for (const { id, units } of entries) {
    if (byId.has(id) && byId.get(id) !== units) throw new Error("Conflicting quantities for " + id)
    byId.set(id, units)
  }
  const executionId = crypto.randomUUID()
  const rounds: string[] = []
  const layer = Batch.toLayer(state => Effect.gen(function*() {
    const current = yield* FlowRuntime.FlowInstance
    const completed = new Set(state.completed)
    const batch = state.remaining.slice(0, 2)
    let total = state.total
    for (const { id, units } of batch) {
      if (completed.has(id)) continue
      completed.add(id)
      total += units
    }
    const cursor = state.cursor + batch.length
    rounds.push(current.executionId + " · cursor " + cursor + " · " + total + (total === 1 ? " unit" : " units"))
    return { remaining: state.remaining.slice(batch.length), completed: [...completed], cursor, total }
  }))
  const runtime = Interpreter.layerWithImplementations(ContinueAsNew, layer).pipe(
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
  )
  const initial = { remaining: entries, completed: [], cursor: 0, total: 0 }
  const final = await Effect.runPromise(
    ContinueAsNew.execute(initial, { executionId }).pipe(Effect.provide(runtime)), { signal }
  )
  const count = final.completed.length
  const duplicates = final.cursor - count
  const result = final.total + (final.total === 1 ? " unit" : " units") + " · " +
    count + (count === 1 ? " unique shipment" : " unique shipments") + " · " +
    duplicates + (duplicates === 1 ? " duplicate" : " duplicates")
  return { executionId, result, rounds, exhausted: false }
}

export default ContinueAsNew
