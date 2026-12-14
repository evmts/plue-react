// The HTTP boundary is scripted to avoid provisioning a billed machine. The durable CI interpreter,
// Postgres budget admission, provider policy and Effect HTTP client are real.
import { CiJob } from "@smthrs/sandbox"
import { TestClock } from "effect/testing"
import { ConfigProvider, Effect, Exit, Fiber, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { SqlClient } from "effect/sql"
import { describe, expect, test } from "vitest"
import * as TestDatabase from "../../db/TestDatabase.ts"
import { Machines } from "../branch/Machines.vibe"
import { HOSTS } from "../branch/RegistryEgress.vibe"
import { memory } from "../test/box.ts"
import { runFlow } from "../test/flowHost.ts"
import { testFile } from "../test/harness.ts"
import * as Compute from "./CiCompute.vibe"
import { approved, computePin, machineOf } from "./CiJobIdentity.ts"
import * as CiJobMachine from "./CiJobMachine.vibe"

const target = { repo: "smithersai/smithers", sha: "a".repeat(40), ref: "refs/heads/main", run: "ci:test" }
const step = { name: "test", run: "printf 'test\n'", timeoutSeconds: 30 }
const job = { name: "unit", steps: [step, { name: "end", run: "exit 3" }, { name: "never", run: "false" }] }
const pin = computePin(target, job)
const key = "test-key-only"
const id = "bx_f7k2q9hd"
const api = "https://boat.dev/api/v1/sandboxes"
const options = { CI_COMPUTE_PROVIDER: "boat", CI_COMPUTE_API_KEY: key, CI_COMPUTE_PIN: pin }
const info = {
  id, state: "ready", snapshots: false, environment: null, visibility: null,
  network: { status: "enforced", inbound: "boat-only", mode: "allow", allow: HOSTS, apiBound: true },
}
const completed = {
  ok: true, type: "command.finished", success: true, timedOut: false, exitCode: 0, stdout: "", stderr: "",
}
const fallback = CiJob.Machine.of({
  checkout: () => Effect.die("unexpected Cloudflare checkout"),
  run: () => Effect.die("unexpected Cloudflare step"),
  release: () => Effect.die("unexpected Cloudflare release"),
})
const noCloudflare = Layer.succeed(Machines, Machines.of({
  tool: () => Effect.die("unexpected Cloudflare tool"),
  sleepIfIdle: () => Effect.die("unexpected Cloudflare sleep"),
  commands: () => { throw new Error("unexpected Cloudflare command") },
}))

const fixture = async (
  reply?: (request: Request, index: number) => Response | undefined,
  env: Record<string, string> = options,
) => {
  const sent: Array<{ url: string; method: string; headers: Headers; redirect: string; body: Record<string, unknown> }> = []
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    const { url, method, headers, redirect } = request
    const body = method === "POST" ? await request.json() as Record<string, unknown> : {}
    sent.push({ url, method, headers, redirect, body })
    const answer = reply?.(request, sent.length)
    if (answer !== undefined) return answer
    if (url === api) return Response.json({ ok: true, type: "sandbox.created", sandbox: { id } }, { status: 202 })
    if (method === "GET") return Response.json({ ok: true, sandbox: info })
    if (method === "DELETE") return Response.json({ ok: true, type: "sandbox.deleting" }, { status: 202 })
    return Response.json(completed)
  }) as typeof globalThis.fetch
  const http = HttpClient.transformResponse(await Effect.runPromise(HttpClient.HttpClient.pipe(
    Effect.provide(FetchHttpClient.layer),
  )), Effect.provideService(FetchHttpClient.Fetch, fetch))
  const config = await Effect.runPromise(Compute.settings.pipe(
    Effect.provideService(HttpClient.HttpClient, http),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(env)),
  ))
  const { store, map } = memory()
  const ends: string[] = []
  const ledger = {
    admit: () => Effect.succeed({ _tag: "Admitted" as const, awake: 1 }),
    started: () => Effect.void,
    end: (name: string) => Effect.sync(() => { ends.push(name) }),
  }
  const machine = Compute.routed(fallback, store, ledger, config)
  return { machine, ledger, ends, config, store, map, sent }
}

describe("placement", () => {
  test("only the approved default-machine plan on the reviewed public main revision can opt in", () => {
    expect(approved(target, job, job, pin)).toBe(true)
    for (const other of [
      { ...target, repo: "elizaOS/eliza" }, { ...target, repo: "smithersai/eliza" },
      { ...target, repo: "someone/fork" }, { ...target, ref: "refs/pull/1/head" },
      { ...target, sha: "x".repeat(40) },
    ]) expect(approved(other, job, job, computePin(other, job))).toBe(false)
    for (const run of ["npm i @elizaos/core", "curl http://artifacts.smithers.internal/file"]) {
      const changed = { ...job, steps: [{ ...step, run }] }
      expect(approved(target, job, changed, computePin(target, changed))).toBe(false)
    }
    expect(approved(target, { ...job, machine: "gate" }, job, pin)).toBe(false)
    expect(approved(target, job, undefined, pin)).toBe(false)
    expect(approved({ ...target, sha: "b".repeat(40) }, job, job, pin)).toBe(false)
    expect(approved(target, job, { ...job, steps: [step] }, pin)).toBe(false)
  })

  test.each([{}, { ...options, CI_COMPUTE_PROVIDER: "other" }, { ...options, CI_COMPUTE_API_KEY: "" },
    { ...options, CI_COMPUTE_PIN: "" }])("an incomplete opt-in leaves every call on Cloudflare", async (env) => {
    const f = await fixture(undefined, env)
    const cloud = Compute.routed({
      checkout: () => Effect.succeed(true), run: () => Effect.succeed({ exitCode: 42, timedOut: false }),
      release: () => Effect.void,
    }, f.store, f.ledger, f.config)
    expect(await Effect.runPromise(cloud.checkout(target, job, job))).toBe(true)
    expect((await Effect.runPromise(cloud.run(target, job, 0, step))).exitCode).toBe(42)
    await Effect.runPromise(cloud.release(target, job))
    const named = { ...job, machine: "gate" }
    expect(machineOf(target, named).machine).toBe("gate")
    expect(await Effect.runPromise(cloud.checkout(target, named, named))).toBe(true)
    expect(f.sent).toEqual([])
    expect(f.map.size).toBe(0)
  })
})

describe("Boat compute", () => {
  test("an interrupted create keeps the reservation until its labelled machine is recovered and deleted", async () => {
    const identity = machineOf(target, job).branchId
    const f = await fixture((req, n) => {
      if (req.method === "GET") return Response.json({ ok: true, type: "sandbox.list",
        sandboxes: n === 2 ? [] : [{ id, labels: { smithersJob: identity } }] })
      return undefined
    })
    const interrupt = {
      ...f.store,
      put: (name: string, value: unknown) => (value as { state: string }).state === "ready"
        ? Effect.interrupt : f.store.put(name, value),
    }
    const machine = Compute.routed(fallback, interrupt, f.ledger, f.config)
    expect(Exit.isFailure(await Effect.runPromiseExit(machine.checkout(target, job, job)))).toBe(true)
    expect(f.sent[0]?.body.labels).toEqual({ smithersJob: identity })
    expect([...f.map.values()]).toMatchObject([{ state: "allocating", expires: expect.any(Number) }])
    const settle = Compute.settle(f.store, f.ledger, f.config)
    expect(await Effect.runPromise(Effect.flip(settle))).toBeInstanceOf(CiJob.MachineUnavailable)
    expect(f.ends).toEqual([])
    await Effect.runPromise(settle)
    expect(f.sent.map((r) => r.method)).toEqual(["POST", "GET", "GET", "DELETE"])
    expect(f.sent[1]?.url).toBe(api + "?label=smithersJob%3D" + identity)
    expect(f.ends).toEqual([identity])
  })

  test("uncertain creates reject mismatched or malformed lookup results and expire safely", async () => {
    const f = await fixture((_, n) => n === 1 ? new Response("invalid", { status: 202 })
      : n === 2 ? Response.json({ ok: true, type: "sandbox.list", sandboxes: [{ id, labels: { smithersJob: "other" } }] })
      : Response.json({ ok: false }))
    await Effect.runPromise(Effect.gen(function* () {
      yield* Effect.flip(f.machine.checkout(target, job, job))
      const settle = Compute.settle(f.store, f.ledger, f.config)
      yield* Effect.flip(settle)
      yield* Effect.flip(settle)
      expect(f.ends).toEqual([])
      yield* TestClock.adjust("30 minutes")
      expect(yield* Effect.flip(f.machine.checkout(target, job, job))).toBeInstanceOf(CiJob.CheckoutRefused)
      yield* settle
    }).pipe(Effect.provide(TestClock.layer())))
    expect(f.ends).toHaveLength(1)
    expect(f.sent.map((r) => r.method)).toEqual(["POST", "GET", "GET"])
  })

  test("create transport failures and request deadlines never expose private response details", async () => {
    for (const fail of ["throw", "wait"]) {
      const fetch: typeof globalThis.fetch = async () => {
        if (fail === "throw") throw new Error(key)
        return new Promise(() => {})
      }
      await Effect.runPromise(Effect.gen(function* () {
        const config = yield* Compute.settings
        const fiber = yield* Effect.forkChild(Effect.flip(config.client!.create("job", 600)))
        yield* TestClock.adjust("31 seconds")
        const err = yield* Fiber.join(fiber)
        expect(err.reason).toBe("unavailable")
        expect(JSON.stringify(err)).not.toContain(key)
      }).pipe(Effect.provide(FetchHttpClient.layer), Effect.provideService(FetchHttpClient.Fetch, fetch),
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(options)), Effect.provide(TestClock.layer())))
    }
  })

  test("a removed binding or pin cannot start another machine or run a changed plan", async () => {
    const f = await fixture()
    const config = { pin: "", client: undefined }
    const changed = Compute.routed(fallback, f.store, f.ledger, config)
    await Effect.runPromise(f.machine.checkout(target, job, job))
    expect(await Effect.runPromise(Effect.flip(changed.checkout(target, job, job)))).toBeInstanceOf(CiJob.CheckoutRefused)
    expect((await Effect.runPromise(changed.run(target, job, 0, step))).exitCode).toBe(-1)
    await Effect.runPromise(changed.release(target, job))
    await Effect.runPromise(Compute.settle(f.store, f.ledger, config))
    expect(f.ends).toEqual([])
    await Effect.runPromise(f.machine.release(target, job))
    expect(await Effect.runPromise(Effect.flip(f.machine.checkout(target, job, job)))).toBeInstanceOf(CiJob.CheckoutRefused)
    expect(f.sent.map((r) => r.method)).toEqual(["POST", "GET", "POST", "DELETE"])
  })

  test("a failed verification retries only transient reads, a malformed result never passes", async () => {
    const f = await fixture((_, n) => {
      if (n === 4) return new Response(null, { status: 503 })
      if (n === 5) return new Response(null, { status: 403 })
      if (n === 7) return Response.json({ ok: true })
      if (n === 9) return Response.json({ ...completed, success: false })
      return undefined
    })
    await Effect.runPromise(f.machine.checkout(target, job, job))
    expect(await Effect.runPromise(Effect.flip(f.machine.run(target, job, 0, step)))).toBeInstanceOf(CiJob.MachineUnavailable)
    for (const item of [0, 1, 2]) {
      const result = await Effect.runPromise(f.machine.run(target, job, item, job.steps[item]!))
      expect(result).toEqual({ exitCode: -1, timedOut: false })
    }
    expect((await Effect.runPromise(Effect.flip(f.config.client!.remove("../invalid")))).reason).toBe("invalid")
    expect(f.sent).toHaveLength(9)
  })

  test("an uncertain create reuses its reservation and key even when the retry is denied", async () => {
    const identity = machineOf(target, job).branchId
    const f = await fixture((_, n) => n === 1 ? new Response(null, { status: 503 })
      : n === 2 ? new Response(null, { status: 403 })
      : n === 3 ? Response.json({ ok: true, type: "sandbox.list", sandboxes: [{ id, labels: { smithersJob: identity } }] })
      : undefined)
    const checkout = Effect.flip(f.machine.checkout(target, job, job))
    expect(await Effect.runPromise(checkout)).toBeInstanceOf(CiJob.MachineUnavailable)
    expect(await Effect.runPromise(checkout)).toBeInstanceOf(CiJob.CheckoutRefused)
    expect(f.sent.map((r) => r.headers.get("Idempotency-Key"))).toEqual([identity, identity])
    expect(f.ends).toEqual([])
    await Effect.runPromise(Compute.settle(f.store, f.ledger, f.config))
    expect(f.sent.map((r) => r.method)).toEqual(["POST", "POST", "GET", "DELETE"])
    expect(f.ends).toEqual([identity])
  })

  test("an undocumented successful create status does not free the slot", async () => {
    const f = await fixture(() => new Response(null, { status: 201 }))
    expect(await Effect.runPromise(Effect.flip(f.machine.checkout(target, job, job)))).toBeInstanceOf(CiJob.CheckoutRefused)
    expect([...f.map.values()]).toMatchObject([{ state: "allocating" }])
    expect(f.ends).toEqual([])
  })

  test("capacity and readiness use the existing durable retry with a stable create key", async () => {
    const f = await fixture((_, n) => n === 1 ? new Response(null, { status: 429 })
      : n === 3 ? Response.json({ ok: true, sandbox: { ...info, state: "provisioning" } }) : undefined)
    for (let n = 0; n < 2; n++) {
      expect(await Effect.runPromise(Effect.flip(f.machine.checkout(target, job, job)))).toBeInstanceOf(CiJob.MachineUnavailable)
    }
    await Effect.runPromise(f.machine.checkout(target, job, job))
    const identity = machineOf(target, job).branchId
    expect(f.sent.filter((r) => r.url === api).map((r) => r.headers.get("Idempotency-Key"))).toEqual([identity, identity])
    expect(JSON.stringify([...f.map.values()])).not.toContain(key)
    await Effect.runPromise(Compute.settle(f.store, f.ledger, f.config))
    expect(f.ends).toContain(machineOf(target, job).branchId)
  })

  test.each([403, 401, 302])("a refused create (%i) never runs a command or allocates during cleanup", async (status) => {
    const f = await fixture(() => Response.json({ code: "plan_required", message: key }, { status }))
    const failure = await Effect.runPromise(Effect.flip(f.machine.checkout(target, job, job)))
    expect(failure).toBeInstanceOf(CiJob.CheckoutRefused)
    expect(JSON.stringify(failure)).not.toContain(key)
    await Effect.runPromise(f.machine.release(target, job))
    expect(f.sent).toHaveLength(1)
    expect(f.ends).toContain(machineOf(target, job).branchId)
  })

  test.each([{ mode: "open" }, { inbound: "open" }, { apiBound: false }, { allow: [...HOSTS, "elsewhere.test"] }])(
    "refuses a weaker policy before checkout", async (policy) => {
      const f = await fixture((request) => request.method === "GET"
        ? Response.json({ ok: true, sandbox: { ...info, network: { ...info.network, ...policy } } }) : undefined)
      expect(await Effect.runPromise(Effect.flip(f.machine.checkout(target, job, job)))).toBeInstanceOf(CiJob.CheckoutRefused)
      await Effect.runPromise(f.machine.release(target, job))
      expect(f.sent.map((r) => r.method)).toEqual(["POST", "GET", "DELETE"])
    },
  )

  test("a bad identity, checkout failure or checkout timeout never passes", async () => {
    for (const [at, body] of [
      [1, { ok: true, type: "sandbox.created", sandbox: { id: "../elsewhere" } }],
      [3, { ...completed, success: false, exitCode: 1 }],
      [3, { ...completed, timedOut: true, exitCode: null }],
    ] as const) {
      const f = await fixture((_, n) => n === at ? Response.json(body, { status: at === 1 ? 202 : 200 }) : undefined)
      expect(await Effect.runPromise(Effect.flip(f.machine.checkout(target, job, job)))).toBeInstanceOf(CiJob.CheckoutRefused)
      expect(f.sent).toHaveLength(at)
    }
  })

  test("rejects step substitution and preserves command output, truncation and timeout at the step boundary", async () => {
    const f = await fixture((_, n) => n === 5 ? Response.json({
      ...completed, success: false, timedOut: true, exitCode: null, stderr: "partial", stderrTruncated: true,
    }) : undefined)
    await Effect.runPromise(f.machine.checkout(target, job, job))
    expect(await Effect.runPromise(f.machine.run(target, job, 0, { ...step, run: "something else" }))).toEqual({
      exitCode: -1, timedOut: false,
    })
    expect(f.sent).toHaveLength(3)
    expect(await Effect.runPromise(f.machine.run(target, job, 0, step))).toEqual({
      exitCode: -1, timedOut: true, output: { stdout: "", stderr: "partial", truncated: true },
    })
  })

  test("a command with an ambiguous response is lost, and settlement retries a refused delete", async () => {
    const f = await fixture((_, n) => n === 5 || n === 6 ? new Response(null, { status: 502 }) : undefined)
    await Effect.runPromise(f.machine.checkout(target, job, job))
    const resumed = Compute.routed(fallback, f.store, f.ledger, { ...f.config, pin: "" })
    expect(await Effect.runPromise(resumed.run(target, job, 0, step))).toEqual({ exitCode: -1, timedOut: false })
    expect(f.sent[4]?.body.command).toContain("mkdir /run/smithers-ci/step-0")
    await Effect.runPromise(resumed.release(target, job))
    expect(f.map.size).toBe(1)
    await Effect.runPromise(Compute.settle(f.store, f.ledger, f.config))
    await Effect.runPromise(resumed.release(target, job))
    expect(f.ends).toContain(machineOf(target, job).branchId)
    expect(f.sent.filter((r) => r.body.stdin === step.run)).toHaveLength(1)
  })
})

describe("durable ci/job on Boat", () => {
  const runtime = testFile("ci_compute")
  test("a retry cannot shorten a hold or resurrect an expired slot", async () => {
    const db = await runtime.runPromise(Effect.map(TestDatabase.Scratch, (scratch) => scratch.database))
    const ledger = Compute.budget(db)
    const branch = "job-held"
    const hold = (seconds: number) => ledger.started(branch, seconds)
    await runtime.runPromise(Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      const read = sql`SELECT seen_at FROM sandbox_generations WHERE branch_id = ${branch}`
      expect(yield* Effect.flip(hold(900))).toBeInstanceOf(CiJob.MachineUnavailable)
      yield* ledger.admit(branch)
      yield* hold(900)
      const reserved = yield* read
      yield* hold(600)
      expect(yield* read).toEqual(reserved)
      yield* sql`UPDATE sandbox_generations SET seen_at = now() - interval '6 minutes' WHERE branch_id = ${branch}`
      expect(yield* Effect.flip(hold(900))).toBeInstanceOf(CiJob.MachineUnavailable)
      yield* ledger.end(branch)
    }))
  })

  test("one private sandbox, exact checkout, step output and failure, skipped tail, release and budget", async () => {
    const f = await fixture((_, n) => n === 5 ? Response.json({ ...completed, stdout: "test\n" })
      : n === 7 ? Response.json({ ...completed, success: false, exitCode: 3, stderr: "failed", stderrTruncated: true })
      : undefined)
    const db = await runtime.runPromise(Effect.map(TestDatabase.Scratch, (scratch) => scratch.database))
    const registration = CiJobMachine.registration(noCloudflare, Compute.layer(f.store, Compute.budget(db), f.config))
    const result = await runFlow(CiJob.CiJob, { target, job }, registration)
    expect(result.exit).toEqual(Exit.succeed({ outcome: "failed", steps: [
      { name: "checkout", outcome: "passed", exitCode: null },
      { name: "test", outcome: "passed", exitCode: 0 },
      { name: "end", outcome: "failed", exitCode: 3 },
      { name: "never", outcome: "skipped", exitCode: null },
    ] }))
    expect(f.sent[0]?.body).toMatchObject({
      noEnv: true, visibility: "private", snapshots: false, ttlSeconds: 1410,
      network: { mode: "allow", allow: HOSTS, inbound: "boat-only", inboundAllow: [] },
    })
    for (const req of f.sent) {
      expect(req.redirect).toBe("manual")
      expect(req.headers.get("authorization")).toBe("Bearer " + key)
      expect(JSON.stringify(req.body)).not.toContain(key)
    }
    expect(f.sent[2]?.body.command).toContain("git checkout -q --detach " + target.sha)
    expect(f.sent[4]?.body).toMatchObject({ stdin: step.run, timeoutSeconds: step.timeoutSeconds })
    expect(f.sent[4]?.body.command).toContain("runuser -u ci")
    expect(f.sent.map((r) => r.method)).toEqual(["POST", "GET", "POST", "GET", "POST", "GET", "POST", "DELETE"])
    expect(f.sent[7]?.url).toBe(api + "/" + id)
    expect(f.sent[7]?.headers.get("X-Ascii-Confirm-Delete")).toBe(id)
    const rows = await runtime.runPromise(Effect.flatMap(SqlClient.SqlClient, (sql) => sql`
      SELECT instance, kind, person_id, billing_mode, ended_at IS NOT NULL AS closed FROM sandbox_generations
      WHERE branch_id = ${machineOf(target, job).branchId}`))
    expect(rows).toEqual([{ instance: "boat", kind: "job", person_id: null, billing_mode: "deployment", closed: true }])
  }, 60_000)
})
