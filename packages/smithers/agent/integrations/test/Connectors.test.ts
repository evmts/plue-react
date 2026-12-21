import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Action } from "@smthrs/flow"
import { Effect, Layer, Schema } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { describe, expect, it } from "vitest"
import { toBindings, workflows } from "../src/Connectors.ts"
import { Connections, transport } from "../src/Connectors.ts"
import { examples, operations } from "../src/connectors/Catalog.ts"
import type { Fields, Reply } from "../src/connectors/Contract.ts"
import { Connectors, Failure, layer, mockHost } from "../src/connectors/Service.ts"
import { startFixture } from "./Fixture.ts"

// One stored connection per service, named after it, usable by the sample principal.
const run = (service: string, input: Fields) =>
  Effect.flatMap(Connectors, (client) => client.run(service, input, service))
const grant = {
  principal: "sample-principal",
  connection: (id: string) =>
    Effect.succeed({
      id,
      provider: id,
      label: "",
      credential: { id: "credential", name: "sample" },
      scopes: [],
      personal: false,
      containers: ["*"]
    }),
  authorize: () => Effect.succeed(true)
}
const attempt = (service: string, input: Fields, reply: Reply | Failure) => {
  const mock = mockHost({ script: { [service]: [reply] } })
  return Effect.runPromise(
    Effect.gen(function*() {
      const error = yield* Effect.flip(run(service, input))
      expect(yield* mock.calls).toHaveLength(1)
      return error
    }).pipe(Effect.provide(layer.pipe(Layer.provide(mock.layer))))
  )
}

it("has one fixture per distinct operation", () => {
  expect(operations).toHaveLength(50)
  expect(new Set(operations.map((op) => op.service)).size).toBe(operations.length)
  expect(examples).toHaveLength(operations.length)
})

it("omits absent query keys and encodes optional versions and cursors as strings", () => {
  const page = operations.find((op) => op.service === "confluence")!
  const messages = operations.find((op) => op.service === "discord")!
  const channel = { channelId: "123456789012345678", limit: 3 }
  expect(page.request({ pageId: "3091" }).query).toStrictEqual({ "body-format": "storage" })
  expect(page.request({ pageId: "3091", version: 2 }).query).toStrictEqual({ "body-format": "storage", version: "2" })
  expect(messages.request(channel).query).toStrictEqual({ limit: "3" })
  expect(messages.request({ ...channel, before: "987654321098765432" }).query).toStrictEqual({
    limit: "3",
    before: "987654321098765432"
  })
})

for (const [i, op] of operations.entries()) {
  const sample = examples[i]!
  describe(op.service, () => {
    it("sends exactly the specified request and interprets the receipt", async () => {
      const mock = mockHost()
      expect(op.request(sample.input)).toStrictEqual(sample.request)
      const actual = await Effect.runPromise(
        run(op.service, sample.input).pipe(
          Effect.provide(layer.pipe(Layer.provide(mock.layer)))
        )
      )
      expect(actual).toStrictEqual(sample.expected)
      expect(await Effect.runPromise(mock.calls)).toStrictEqual([{ service: op.service, request: sample.request }])
    })
    it("distinguishes permission, throttling and ambiguous delivery without retrying", async () => {
      expect(await attempt(op.service, sample.input, { status: 403, body: "private" })).toMatchObject({
        reason: "denied",
        retryable: false,
        outcomeUnknown: false
      })
      expect(await attempt(op.service, sample.input, { status: 429, body: null, headers: { "Retry-After": "3" } }))
        .toMatchObject({ reason: "rate-limited", retryAfterMillis: 3000 })
      for (const failure of [new Failure("unavailable"), { status: 502, body: "private" }]) {
        const result = await attempt(op.service, sample.input, failure)
        expect(result).toMatchObject({ outcomeUnknown: op.kind !== "read", retryable: op.kind === "read" })
        expect(JSON.stringify(result)).not.toContain("private")
      }
    })
    it("rejects missing inputs before contacting the provider", async () => {
      const mock = mockHost()
      const failure = await Effect.runPromise(
        run(op.service, {}).pipe(Effect.flip, Effect.provide(layer.pipe(Layer.provide(mock.layer))))
      )
      expect(failure.reason).toBe("invalid-input")
      expect(await Effect.runPromise(mock.calls)).toHaveLength(0)
    })
  })
}

it("executes each bound action through the durable engine and reuses the same receipt on replay", async () => {
  const mock = mockHost()
  const registrations = workflows.map((w) => w.registration).reduce((a, b) => Layer.merge(a, b))
  const live = registrations.pipe(
    Layer.provideMerge(Action.layerImplementations),
    Layer.provideMerge(Layer.mergeAll(
      FlowEngine.layerMemory,
      layer.pipe(Layer.provide(mock.layer)),
      NodeCrypto.layer,
      Layer.succeed(Connections, { ...grant, resolve: () => Effect.fail(new Failure("denied")) })
    ))
  )
  const bindings = toBindings(operations.map((op) => ({ id: op.service, provider: op.service })))
  await Effect.runPromise(
    Effect.gen(function*() {
      for (const [index, binding] of bindings.entries()) {
        const sample = examples[index]!
        const args = Schema.decodeUnknownSync(binding.flow.input)({ input: sample.input })
        const call = { identity: { session: "offline", ordinal: index } }
        const first = yield* binding.handler(args, call)
        const expected = sample.expected.bytes instanceof Uint8Array
          ? { ...sample.expected, bytes: Array.from(sample.expected.bytes) } :
          sample.expected
        expect(first, binding.flow.name).toEqual(expected)
        expect(yield* binding.handler(args, call)).toEqual(first)
      }
      expect(yield* mock.calls).toHaveLength(operations.length)
    }).pipe(Effect.provide(live), Effect.scoped)
  )
})

it("runs real loopback exchanges through the Effect client, with isolated report and event ports", async () => {
  const approvals: string[] = []
  const ports: string[] = []
  let current = 0
  const server = await startFixture((_, response) => {
    const { status, headers, body } = examples[current]!.reply
    response.writeHead(status, headers)
    response.end(body instanceof Uint8Array ? body : body === null ? undefined : JSON.stringify(body))
  })
  try {
    const network = Layer.effect(
      Connections,
      Effect.gen(function*() {
        const client = yield* HttpClient.HttpClient
        return {
          ...grant,
          resolve: ({ provider }: { readonly provider: string }) =>
            Effect.succeed({
              client,
              baseUrl: server.origin,
              approve: () =>
                Effect.sync(() => {
                  approvals.push(provider)
                  return true
                })
            }),
          report: ({ provider }: { readonly provider: string }) =>
            Effect.sync(() => {
              ports.push(provider)
              return examples[current]!.reply
            }),
          verifiedEvent: ({ provider }: { readonly provider: string }) =>
            Effect.sync(() => {
              ports.push(provider)
              return examples[current]!.reply
            })
        }
      })
    )
    const runtime = layer.pipe(Layer.provide(transport), Layer.provide(network), Layer.provide(FetchHttpClient.layer))
    await Effect.runPromise(
      Effect.gen(function*() {
        for (const [index, op] of operations.entries()) {
          current = index
          const { request, input, expected } = examples[index]!
          const before = server.requests.length
          const outcome = yield* Effect.result(run(op.service, input))
          expect(outcome._tag, op.service).toBe("Success")
          if (outcome._tag !== "Success") continue
          expect(outcome.success, op.service).toStrictEqual(expected)
          if (request.method === "REPORT" || request.method === "EVENT") {
            expect(server.requests).toHaveLength(before)
            continue
          }
          expect(server.requests).toHaveLength(before + 1)
          const sent = server.requests[before]!
          expect(sent.method).toBe(request.method)
          const url = new URL(sent.url, server.origin)
          expect(decodeURIComponent(url.pathname), op.service).toBe(decodeURIComponent(request.path))
          expect(Object.fromEntries(url.searchParams)).toEqual(request.query ?? {})
          if (request.body !== undefined) {
            const data = request.encoding === "form"
              ? Object.fromEntries(new URLSearchParams(sent.body))
              : JSON.parse(sent.body)
            expect(data).toStrictEqual(request.body)
          }
          for (const [key, value] of Object.entries(request.headers ?? {})) {
            expect(sent.headers[key.toLowerCase()]).toBe(value)
          }
        }
      }).pipe(Effect.provide(runtime))
    )
    expect(ports).toEqual(["postgres", "mysql", "typeform-trigger", "calendly"])
    expect(approvals).toEqual(operations.filter((op) => op.kind === "write").map((op) => op.service))
  } finally {
    await server.close()
  }
})

it("denies every unapproved write and missing non-HTTP port without sending", async () => {
  const server = await startFixture((_, response) => {
    response.end()
  })
  try {
    await Effect.runPromise(
      Effect.gen(function*() {
        const client = yield* HttpClient.HttpClient
        const network = Layer.succeed(Connections, {
          ...grant,
          resolve: () => Effect.succeed({ client, baseUrl: server.origin })
        })
        for (const [index, op] of operations.entries()) {
          const { request, input } = examples[index]!
          if (op.kind === "read" && request.method !== "REPORT") continue
          const error = yield* Effect.flip(run(op.service, input)).pipe(
            Effect.provide(layer.pipe(Layer.provide(transport), Layer.provide(network)))
          )
          expect(error.reason).toBe("denied")
        }
      }).pipe(Effect.provide(FetchHttpClient.layer))
    )
    expect(server.requests).toHaveLength(0)
  } finally {
    await server.close()
  }
})

it("fuzzes input and receipt shapes against strict mocks with reproducible mutations", async () => {
  let seed = 0x50face
  const next = (n: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % n
  }
  const values = [
    null,
    true,
    false,
    0,
    -1,
    1.5,
    {},
    [],
    ".",
    "..",
    "a/b",
    "x?y",
    "\u0000",
    "🧪",
    "\ud800",
    "　",
    "a".repeat(4097)
  ]
  for (const [i, op] of operations.entries()) {
    const sample = examples[i]!
    const keys = Object.keys(sample.input)
    const bad = Array.from({ length: 40 }, () => ({ status: 200, body: values[next(values.length)] }))
    const mock = mockHost({ script: { [op.service]: bad } })
    const strict = mockHost()
    const cases = Effect.gen(function*() {
      for (let j = 0; j < 40; j++) {
        const key = keys[next(keys.length)]!
        const input = { ...sample.input, [key]: values[next(values.length)] }
        const before = (yield* strict.calls).length
        const response = yield* Effect.result(run(op.service, input))
        const after = yield* strict.calls
        expect(after.length - before).toBeLessThanOrEqual(1)
        if (response._tag === "Success") expect(after.at(-1)?.request).toEqual(sample.request)
        else if (response.failure.reason === "invalid-input") expect(after.length).toBe(before)
        else if (response.failure.reason === "invalid-reply") expect(after.at(-1)?.request).toEqual(sample.request)
        else expect(response.failure.reason, op.service + " " + key + " " + j).toBe("unscripted")
      }
    })
    await Effect.runPromise(cases.pipe(Effect.provide(layer.pipe(Layer.provide(strict.layer)))))
    await Effect.runPromise(
      Effect.gen(function*() {
        for (const _reply of bad) {
          const response = yield* Effect.result(run(op.service, sample.input))
          if (response._tag === "Failure") expect(response.failure.reason).toBe("invalid-reply")
          else expect(response.success).toBeDefined()
        }
        expect(yield* mock.calls).toHaveLength(bad.length)
      }).pipe(Effect.provide(layer.pipe(Layer.provide(mock.layer))))
    )
  }
})

it("preserves ambiguous write outcomes on a dropped, malformed or oversized provider response", async () => {
  const example = examples[46]!
  const server = await startFixture((_, response) => {
    switch (server.requests.length) {
      case 1:
        response.destroy()
        break
      case 2:
        response.end("{")
        break
      case 3:
        response.end("x".repeat(1025))
        break
      case 4:
        response.writeHead(307, { location: server.origin + "/redirect" })
        response.end()
        break
      default:
        response.writeHead(408)
        response.end()
    }
  })
  try {
    await Effect.runPromise(
      Effect.gen(function*() {
        const client = yield* HttpClient.HttpClient
        const connection = Layer.succeed(Connections, {
          ...grant,
          resolve: () =>
            Effect.succeed({
              client,
              baseUrl: server.origin,
              maxBytes: 1024,
              approve: () => Effect.succeed(true)
            })
        })
        for (let i = 1; i <= 5; i++) {
          const failure = yield* Effect.flip(run("wordpress", example.input)).pipe(
            Effect.provide(layer.pipe(Layer.provide(transport), Layer.provide(connection)))
          )
          expect(failure).toMatchObject({ outcomeUnknown: true, retryable: false })
          expect(server.requests).toHaveLength(i)
        }
      }).pipe(Effect.provide(FetchHttpClient.layer))
    )
  } finally {
    await server.close()
  }
})
