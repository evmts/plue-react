import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action } from "@smthrs/flow"
import { Effect, Layer, Schema } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { expect, it } from "vitest"
import { Connections, toBindings, transport, workflows } from "../src/Connectors.ts"
import { examples, operations } from "../src/connectors/Catalog.ts"
import type { Fields, Request } from "../src/connectors/Contract.ts"
import { Connectors, Failure, layer } from "../src/connectors/Service.ts"
import { type Connection, personalPolicy } from "../src/core/Connection.ts"

const sample = (service: string) => examples[operations.findIndex((op) => op.service === service)]!
const charge = sample("stripe")
const stored = (id: string, provider: string, extra: Partial<Connection> = {}): Connection => ({
  id,
  provider,
  label: id,
  credential: { id: `credential-${id}`, name: id },
  scopes: [],
  personal: false,
  containers: ["*"],
  ...extra
})

/** A host with stored connections, a switchable principal and a provider that answers per account. */
const host = (
  records: ReadonlyArray<Connection>,
  lookup?: (id: string) => Connection | undefined,
  target?: (connection: Connection, request: Request) => Effect.Effect<string, Failure>
) => {
  const seen = { resolved: [] as Array<string>, sent: [] as Array<string>, ports: [] as Array<string> }
  const amounts: Record<string, number> = {
    "stripe-ana.example": 100,
    "stripe-team.example": 200,
    "stripe-narrow.example": 10000
  }
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      const url = new URL(request.url)
      seen.sent.push(url.origin + url.pathname)
      const body = { ...(charge.reply.body as Fields), amount: amounts[url.hostname] }
      return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(body), { status: 200 }))
    })
  )
  const state = { principal: "ana" }
  const connections = Layer.succeed(Connections, {
    get principal() {
      return state.principal
    },
    connection: (id: string) => {
      const hit = lookup ? lookup(id) : records.find((record) => record.id === id)
      return hit ? Effect.succeed(hit) : Effect.fail(new Failure("denied"))
    },
    ...(target ? { target } : {}),
    authorize: personalPolicy({ personalPrincipals: ["ana"] }),
    resolve: (connection: Connection) =>
      Effect.sync(() => {
        seen.resolved.push(connection.id)
        return { client, baseUrl: `https://${connection.id}.example` }
      }),
    report: (connection: Connection) =>
      Effect.sync(() => {
        seen.ports.push(connection.id)
        return sample("mysql").reply
      })
  })
  return { seen, state, connections }
}

const records = [
  stored("stripe-ana", "stripe", { personal: true }),
  stored("stripe-team", "stripe"),
  stored("stripe-narrow", "stripe", { containers: ["ch_sample42"] }),
  stored("stripe-empty", "stripe", { containers: [] }),
  stored("mysql-ana", "mysql", { personal: true }),
  stored("telegram-team", "telegram")
]
const run = (service: string, input: Fields, connection: string) =>
  Effect.flatMap(Connectors, (client) => client.run(service, input, connection))

it("admits a connection for its provider, principal and containers before any credential or request", async () => {
  const world = host(records)
  const refused = async (principal: string, service: string, connection: string) => {
    world.state.principal = principal
    const failure = await Effect.runPromise(
      Effect.flip(run(service, sample(service).input, connection)).pipe(
        Effect.provide(layer.pipe(Layer.provide(transport), Layer.provide(world.connections)))
      )
    )
    expect(failure, `${principal} ${service} ${connection}`).toMatchObject({
      reason: "denied",
      outcomeUnknown: false,
      retryable: false
    })
  }
  await refused("ana", "stripe", "stripe-absent")
  await refused("ana", "stripe", "telegram-team")
  await refused("ana", "telegram", "stripe-team")
  await refused("ana", "stripe", "stripe-narrow")
  await refused("ana", "stripe", "stripe-empty")
  await refused("bo", "stripe", "stripe-ana")
  await refused("bo", "mysql", "mysql-ana")
  await refused(" ", "stripe", "stripe-team")
  expect(world.seen).toStrictEqual({ resolved: [], sent: [], ports: [] })

  world.state.principal = "ana"
  const runtime = layer.pipe(Layer.provide(transport), Layer.provide(world.connections))
  const [own, shared, report] = await Effect.runPromise(
    Effect.all([
      run("stripe", charge.input, "stripe-ana"),
      run("stripe", charge.input, "stripe-team"),
      run("mysql", sample("mysql").input, "mysql-ana")
    ]).pipe(Effect.provide(runtime))
  )
  expect(own).toStrictEqual({ ...charge.expected, amount: 100 })
  expect(shared).toStrictEqual({ ...charge.expected, amount: 200 })
  expect(report).toStrictEqual(sample("mysql").expected)
  expect(world.seen).toStrictEqual({
    resolved: ["stripe-ana", "stripe-team"],
    sent: ["https://stripe-ana.example/v1/charges/ch_sample42", "https://stripe-team.example/v1/charges/ch_sample42"],
    ports: ["mysql-ana"]
  })
})

it("refuses a record the host returns for a different id", async () => {
  const world = host(records, () => records[1])
  const failure = await Effect.runPromise(
    Effect.flip(run("stripe", charge.input, "stripe-ana")).pipe(
      Effect.provide(layer.pipe(Layer.provide(transport), Layer.provide(world.connections)))
    )
  )
  expect(failure.reason).toBe("denied")
  expect(world.seen.resolved).toStrictEqual([])
})

it("builds one binding per connection and never two accounts of one provider", () => {
  const bindings = toBindings([
    { id: "stripe-team", provider: "stripe" },
    { id: "telegram-team", provider: "telegram" },
    { id: "ledger", provider: "not-in-the-catalog" }
  ])
  expect(bindings.map((binding) => binding.flow.name)).toStrictEqual([
    "connectors.stripe.retrieveCharge",
    "connectors.telegram.sendMessage"
  ])
  expect(() =>
    toBindings([
      { id: "stripe-ana", provider: "stripe" },
      { id: "stripe-team", provider: "stripe" }
    ])
  ).toThrow("one connection per provider")
})

it("keeps a journaled receipt with its principal, connection and call identity", async () => {
  const world = host(records)
  const registrations = workflows.map((entry) => entry.registration).reduce((a, b) => Layer.merge(a, b))
  const live = registrations.pipe(
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(Layer.mergeAll(
      FlowEngine.layerMemory,
      layer.pipe(Layer.provide(transport), Layer.provide(world.connections)),
      NodeCrypto.layer,
      world.connections
    ))
  )
  const [own] = toBindings([{ id: "stripe-ana", provider: "stripe" }])
  const [shared] = toBindings([{ id: "stripe-team", provider: "stripe" }])
  const args = Schema.decodeUnknownSync(own!.flow.input)({ input: charge.input })
  const call = { identity: "call-1" }
  const denied = { reason: "denied", outcomeUnknown: false, retryable: false }
  await Effect.runPromise(
    Effect.gen(function*() {
      const first = yield* own!.handler(args, call)
      expect(first).toEqual({ ...charge.expected, amount: 100 })
      expect(yield* own!.handler(args, call)).toEqual(first)
      expect(world.seen.sent).toHaveLength(1)

      // The same call identity and input on another connection is another execution.
      expect(yield* shared!.handler(args, call)).toEqual({ ...charge.expected, amount: 200 })
      expect(world.seen.resolved).toStrictEqual(["stripe-ana", "stripe-team"])

      // Input cannot retarget a binding.
      const forged = { input: charge.input, connection: "stripe-ana" } as typeof args
      expect(yield* shared!.handler(forged, { identity: "call-2" })).toEqual({ ...charge.expected, amount: 200 })
      expect(world.seen.resolved).toStrictEqual(["stripe-ana", "stripe-team", "stripe-team"])

      // Another principal is refused the personal connection although its receipt is journaled,
      // and runs the shared connection as an execution of its own.
      world.state.principal = "bo"
      expect(yield* Effect.flip(own!.handler(args, call))).toStrictEqual(denied)
      expect(yield* shared!.handler(args, call)).toEqual({ ...charge.expected, amount: 200 })
      expect(world.seen.resolved).toHaveLength(4)

      // A call without the host's identity never reaches the journal or the provider.
      for (const missing of [undefined, {}, { identity: undefined }, { identity: null }, { identity: 1n }]) {
        expect(yield* Effect.flip(shared!.handler(args, missing))).toStrictEqual(denied)
      }
      expect(world.seen.sent).toHaveLength(4)
    }).pipe(Effect.provide(live), Effect.scoped)
  )
})

it("checks the exact target before resolution and refuses a different account origin before dispatch", async () => {
  const world = host(
    [...records, stored("wrong-origin", "stripe", { apiBaseUrl: "https://other.example" })],
    undefined,
    (_, plan) => Effect.succeed(plan.path.replace("/v1/charges/", ""))
  )
  const runtime = layer.pipe(Layer.provide(transport), Layer.provide(world.connections))
  const request = (connection: string, chargeId: string) =>
    run("stripe", { chargeId }, connection).pipe(Effect.provide(runtime))
  expect(await Effect.runPromise(Effect.flip(request("stripe-narrow", "ch_other")))).toMatchObject({ reason: "denied" })
  expect(world.seen.resolved).toEqual([])
  expect(await Effect.runPromise(Effect.flip(request("wrong-origin", "ch_sample42")))).toMatchObject({
    reason: "denied"
  })
  expect(world.seen.sent).toEqual([])
  expect(await Effect.runPromise(request("stripe-narrow", "ch_sample42"))).toMatchObject(charge.expected)
  expect(world.seen.sent).toEqual(["https://stripe-narrow.example/v1/charges/ch_sample42"])
})
