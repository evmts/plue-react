import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { DurableDeferred, HumanTask, Interpreter } from "@smthrs/flow"
import { Effect, Layer, Option, Schema } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import assert from "node:assert/strict"
import test from "node:test"
import { bugReportSchema } from "../../../apps/bug-worker/src/bugReportSchema.ts"
import Report, { Input, layer } from "../report-ci-bug/flow.ts"

test("only fixed issue categories enter the approval prompt", () => {
  const decode = Schema.decodeUnknownSync(Input)
  for (const problem of ["mismatch", "missing", "crash", "partial"]) {
    assert.deepEqual(decode({ problem, logs: "private" }), { problem })
  }
  // Seeded mutations catch prefixes, suffixes, controls and Unicode lookalikes.
  let seed = 1891
  const next = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
  const categories = ["mismatch", "missing", "crash", "partial"]
  for (let i = 0; i < 256; i++) {
    const name = categories[next() % categories.length]!
    const index = next() % (name.length + 1)
    const problem = name.slice(0, index) + String.fromCharCode(next() % 65536) + name.slice(index)
    assert.throws(() => decode({ problem }))
  }
  for (const problem of ["", "mismatch\nprivate", "secret", "https://example.com", null, 91, {}, []]) {
    assert.throws(() => decode({ problem }))
  }
})

test("an agent gets a receipt only after approval and a valid intake response", async (t) => {
  const requests: Array<Request> = []
  const receipt = { id: "0123456789abcdef" }
  let answer = Response.json(receipt, { status: 201 })
  // The test client has no network transport. Only the response boundary varies.
  const local = HttpClient.make((request) =>
    Effect.gen(function*() {
      const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit)
      const web = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie)
      requests.push(new Request(web, Option.getOrUndefined(init)))
      return HttpClientResponse.fromWeb(request, answer)
    })
  )
  const live = Interpreter.layerWithImplementations(Report, Layer.merge(layer, HumanTask.layer)).pipe(
    Layer.provideMerge(
      Layer.mergeAll(FlowEngine.layerMemory, NodeCrypto.layer, Layer.succeed(HttpClient.HttpClient, local))
    )
  )

  const run = (executionId: string, approve: boolean) =>
    Effect.gen(function*() {
      const before = requests.length
      const data = { problem: "mismatch" as const }
      yield* Report.execute(data, { executionId, discard: true })
      yield* Report.poll(executionId).pipe(
        Effect.repeat({ until: (state) => Option.isSome(state) && state.value._tag === "Suspended" }),
        Effect.timeout("2 seconds")
      )
      assert.equal(requests.length, before)
      const start = performance.now()
      yield* HumanTask.answer({
        token: DurableDeferred.tokenFromExecutionId(HumanTask.deferred("send-ci-bug", 1), {
          flow: Report,
          executionId
        }),
        value: approve
      })
      const result = yield* Report.execute(data, { executionId })
      const elapsed = performance.now() - start
      t.diagnostic(`${executionId} settled in ${elapsed.toFixed(0)} ms`)
      assert.ok(elapsed < 2000)
      assert.deepEqual(yield* Report.execute(data, { executionId }), result)
      assert.equal(requests.length, before + Number(approve))
      return result
    })

  await Effect.runPromise(
    Effect.gen(function*() {
      assert.deepEqual(yield* run("declined", false), { status: "declined" })
      assert.deepEqual(yield* run("accepted", true), { status: "accepted", ...receipt })
      for (const status of [201, 400, 429, 503]) {
        answer = Response.json({ id: "invalid receipt" }, { status })
        assert.deepEqual(yield* run("invalid-" + status, true), { status: "unconfirmed" })
      }
    }).pipe(
      Effect.provide(live),
      Effect.timeout("8 seconds"),
      Effect.scoped
    )
  )

  for (const request of requests) {
    assert.equal(request.method, "POST")
    assert.equal(request.url, "https://bugs.smithers.sh/api/bugs")
    assert.equal(request.redirect, "error")
    assert.deepEqual(bugReportSchema.parse(await request.json()), {
      summary: "Smithers CI replay returned a different verdict for the same checks.",
      source: "smithers-ci-docs",
      reporter: "agent",
      page: "/docs/getting-started/quickstart"
    })
  }
})
