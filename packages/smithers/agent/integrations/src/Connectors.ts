/**
 * Provider actions, each exposed as a one-action workflow.
 *
 * @since 1.0.0
 */
import { Action, Flow, Interpreter } from "@smthrs/flow"
import { Effect, Layer, Schema } from "effect"
import { examples, operations } from "./connectors/Catalog.ts"
import type { Fields, Operation } from "./connectors/Contract.ts"
import { Connectors, Failure } from "./connectors/Service.ts"

export { examples, operations }
export type { Example, Fields, Operation, Reply, Request } from "./connectors/Contract.ts"
export { Connectors, Failure, Host, layer, mockHost } from "./connectors/Service.ts"

const Data = Schema.Record(Schema.String, Schema.Json)
const Input = Schema.Struct({ input: Data })
const Problem = Schema.Struct({
  reason: Schema.String,
  outcomeUnknown: Schema.Boolean,
  retryable: Schema.Boolean,
  retryAfterMillis: Schema.optionalKey(Schema.Number)
})

// Journal and code mode share a JSON boundary. Binary actions carry an array of octets.
const result = (output: Fields) =>
  Schema.decodeUnknownSync(Data)(
    output.bytes instanceof Uint8Array ? { ...output, bytes: Array.from(output.bytes) } : output
  )

const declare = (op: Operation, index: number) => {
  const write = op.kind === "write"
  const tier = write ? "irreversible" : "sealed"
  const name = `connectors.${op.service}.${op.name}`
  const resource = "connector:" + op.service
  const capabilities = [resource + ":" + op.kind]
  const effects = {
    reads: [resource],
    writes: write ? [resource] : [],
    mode: "expected" as const,
    onConflict: "serialize" as const,
    tier
  } as const
  const description = `${op.service} · ${op.name} (${op.kind}). Example input fields: ${
    Object.keys(examples[index]!.input).join(", ")
  }.`
  const action = Action.make(`integrations/${op.service}/${op.name}`, {
    payload: Input,
    success: Data,
    error: Problem,
    tier,
    implementationVersion: "1"
  })
  const implementation = action.toLayer(({ input }) =>
    Effect.gen(function*() {
      const client = yield* Connectors
      const output = yield* client.run(op.service, input)
      return yield* Effect.try({
        try: () => result(output),
        catch: () => new Failure("invalid-reply", { outcomeUnknown: write })
      })
    }).pipe(Effect.mapError((error) => ({
      reason: error.reason,
      outcomeUnknown: error.outcomeUnknown,
      retryable: error.retryable,
      ...(error.retryAfterMillis === undefined ? {} : { retryAfterMillis: error.retryAfterMillis })
    }))), { implementationVersion: "1" })
  const workflow = Flow.make(name, {
    description,
    payload: Input,
    success: Data,
    error: Problem,
    effects,
    body: (payload) => action.call(payload)
  })
  const registration = Layer.merge(implementation, Interpreter.layer(workflow))
  // Host supplies an opaque, account-scoped durable identity. It never comes from the model.
  const execute = (args: typeof Input.Type, executionId: string) => workflow.execute(args, { executionId })
  const binding = (scope: string) => ({
    flow: { name, description, input: Input, output: Data, effects, capabilities },
    handler: (args: typeof Input.Type, call: { readonly identity: unknown }) =>
      execute(args, JSON.stringify([scope, name, call.identity]))
  })
  return { name, action, workflow, registration, execute, binding }
}

/**
 * One entry per provider. Register only the entries authorized for this account.
 * @category actions
 * @since 1.0.0
 */
export const workflows = operations.map(declare)

/**
 * Descriptors for FlowBinding.make. Scope must identify the authenticated principal and account.
 * @category conversions
 * @since 1.0.0
 */
export const toBindings = (scope: string) => {
  if (!scope.trim()) throw new Error("Missing connector account scope")
  return workflows.map((entry) => entry.binding(scope))
}
export { type Account, Connections, transport } from "./connectors/Http.ts"
