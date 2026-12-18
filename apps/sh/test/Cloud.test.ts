import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { Effect } from "effect"
import { expect, it, vi } from "vitest"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { cloudSessions } from "../worker/cloud/Cloud.ts"
import { digest, workspaceCache } from "../worker/cloud/Cache.ts"

function database() {
  const db = new DatabaseSync(":memory:")
  return { exec(query: string, ...args: unknown[]) {
    const rows = db.prepare(query).all(...args as SQLInputValue[])
    return { toArray: () => rows }
  } }
}
async function setup({ sales = "enabled", failBoot = false, hold = 200, failSettlement = false } = {}) {
  let time = 1000000
  const hub = new HubCore({ store: makeMemoryHubStore(), now: () => time })
  const personId = crypto.randomUUID()
  const user = { id: "gh:" + personId, personId, role: "user" as const, login: "alice", avatarUrl: "" }
  const source = await Effect.runPromise(hub.openSandbox(user, { kind: "empty" }))
  const calls: Array<number | null> = []
  const stops: string[] = []
  const alarms: number[] = []
  const secret = "a".repeat(64)
  const sql = database()
  const restart = (leaseKey = secret, policy: unknown = sales) => cloudSessions({
    sales: policy,
    hub, sql, secret: leaseKey, now: () => time, schedule: async at => { alarms.push(at) },
    auth: { allowDevLogin: false, sessionSecret: secret, maintainerLogins: new Set(),
      chatApi: { async fetch(input) {
        const req = input as Request
        if (req.url.endsWith("/api/auth/session")) return Response.json({ ...user, signedIn: true })
        if (req.url.endsWith("/api/billing/checkout")) {
          expect(req.headers.get("x-smithers-cloud")).toBe("1")
          expect(req.headers.has("x-smithers-lease")).toBe(false)
          return Response.json({ accepted: true })
        }
        if (req.url.endsWith("/api/billing/webhook")) {
          expect(req.headers.get("stripe-signature")).toBe("test")
          expect(await req.text()).toBe("unaltered")
          return new Response(null, { status: 204 })
        }
        expect(req.url).toBe("https://smithers.sh/api/billing/cloud-lease")
        expect(req.headers.get("x-smithers-hourly-micro-usd")).toBe("360000")
        expect(req.headers.get("x-smithers-lease")).toBe(secret)
        const body = await req.json() as { used: number | null; personId: string }
        expect(body.personId).toBe(personId)
        calls.push(body.used)
        const status = body.used === null ? hold : failSettlement ? 503 : 200
        if (body.used !== null) failSettlement = false
        return Response.json({ ok: status === 200 }, { status })
      } },
    },
    prepare: () => failBoot ? Effect.fail("boot") : Effect.sync(() => { time += 7000 }),
    stop: (sandboxId, operationId) => Effect.sync(() => {
      stops.push(sandboxId)
      return { sandboxId, operationId, computeStopped: true as const, checkpointKind: "pristine" as const, checkpointId: operationId }
    }),
  })
  const cloud = restart()
  const key = crypto.randomUUID()
  const start = (headers: Record<string, string> = {}) => Effect.runPromise(cloud.route(new Request("https://smithers.sh/api/cloud", {
    method: "POST", headers: { cookie: "chat=yes", origin: "https://smithers.sh", "idempotency-key": key,
      "x-smithers-source": source.id, "x-smithers-seconds": "900", "x-smithers-hourly-micro-usd": "360000", ...headers },
  })))
  return { start, cloud, restart, calls, stops, alarms, advance: (ms: number) => { time += ms } }
}

it("denies cross-origin and delegated starts, rejects invalid limits and never starts on insufficient credit", async () => {
  const t = await setup({ hold: 402 })
  expect((await t.start({ origin: "https://other.test" })).status).toBe(401)
  expect((await t.start({ authorization: "Bearer delegated" })).status).toBe(403)
  expect((await t.start({ "x-smithers-seconds": "999" })).status).toBe(400)
  expect((await t.start({ "x-smithers-hourly-micro-usd": "300000" })).status).toBe(409)
  expect(t.calls).toEqual([])
  expect((await t.start()).status).toBe(402)
  expect(t.calls).toEqual([null])
  expect(t.stops).toEqual([])
})
it("reserves once, excludes bootstrap, enforces the cap after restart and settles once", async () => {
  const t = await setup()
  const response = await t.start()
  expect(response.status).toBe(201)
  const { id, until } = await response.json() as { id: string; until: number }
  expect(until).toBe(1907000)
  expect((await t.start()).status).toBe(200)
  expect((await t.start({ "x-smithers-seconds": "3600" })).status).toBe(409)
  t.advance(899999)
  const cloud = t.restart()
  expect(cloud.active(id)).toBeDefined()
  t.advance(1)
  expect(cloud.active(id)).toBeUndefined()
  await Effect.runPromise(cloud.sweep())
  await Effect.runPromise(cloud.sweep())
  expect(t.calls).toEqual([null, 900])
  expect(t.stops).toEqual([id])
  expect(cloud.get(id)?.phase).toBe("closed")
})
it("returns the full hold on bootstrap failure", async () => {
  const t = await setup({ failBoot: true })
  expect((await t.start()).status).toBe(503)
  expect(t.calls).toEqual([null, 0])
  expect(t.stops).toHaveLength(1)
})
it("freezes usage before checkpoint I/O and retries a failed snapshot after restart", async () => {
  const t = await setup()
  const { id } = await (await t.start()).json() as { id: string }
  t.advance(60001)
  const attempt = t.cloud.stopAfterRequest(id, Effect.gen(function* () {
    expect(t.cloud.active(id)).toBeUndefined()
    expect(t.cloud.get(id)?.phase).toBe("closing")
    expect(t.alarms.at(-1)).toBe(1082001)
    t.advance(35000)
    yield* t.cloud.sweep()
    expect(t.stops).toEqual([])
    expect(t.calls).toEqual([null])
    return yield* Effect.fail("stop_snapshot")
  }))
  expect((await Effect.runPromise(Effect.result(attempt)))._tag).toBe("Failure")
  const restarted = t.restart()
  t.advance(14999)
  await Effect.runPromise(restarted.sweep())
  expect(t.calls).toEqual([null])
  t.advance(1)
  await Effect.runPromise(restarted.sweep())
  expect(t.stops).toEqual([id])
  expect(t.calls).toEqual([null, 61])
  expect(restarted.get(id)?.phase).toBe("closed")
})
it("does not postpone recovery or restart the clock on a second Stop", async () => {
  const t = await setup()
  const { id } = await (await t.start()).json() as { id: string }
  t.advance(5000)
  await Effect.runPromise(t.cloud.stopAfterRequest(id, Effect.void))
  t.advance(14000)
  await Effect.runPromise(t.cloud.stopAfterRequest(id, Effect.void))
  t.advance(1000)
  await Effect.runPromise(t.cloud.sweep())
  expect(t.calls).toEqual([null, 5])
})
it("preserves the early stop timestamp through a wallet outage", async () => {
  const t = await setup({ failSettlement: true })
  const { id } = await (await t.start()).json() as { id: string }
  t.advance(60001)
  await Effect.runPromise(t.cloud.stopped(id))
  t.advance(15000)
  await Effect.runPromise(t.cloud.sweep())
  t.advance(15000)
  await Effect.runPromise(t.restart().sweep())
  expect(t.calls).toEqual([null, 61, 61])
  expect(t.stops).toEqual([id])
})
it("reuses verified artifacts and first-writer action results only within a workspace", async () => {
  const data = new Map<string, Uint8Array>()
  const cache = workspaceCache(database(), {
    head: async key => data.get(key) ?? null,
    get: async key => data.has(key) ? { arrayBuffer: async () => data.get(key)!.slice().buffer } : null,
    put: async (key, value) => data.set(key, value),
  })
  const request = (tenant: string, path: string, body?: string) => cache(digest(tenant), tenant, digest("test-token"),
    new Request("https://hub" + path, { method: body ? "PUT" : "GET", body: body ?? null, headers: {
      authorization: "Bearer test-token", "content-type": path.startsWith("/ac/") ? "application/json" : "application/octet-stream",
    } }))
  const path = "/cas/" + digest("verified")
  expect((await request("one", path, "wrong")).status).toBe(400)
  expect((await request("one", path, "verified")).status).toBe(201)
  expect(await (await request("one", path)).text()).toBe("verified")
  expect((await request("two", path)).status).toBe(404)
  const entry = (output: number) => JSON.stringify({ key: "build", rule: "test", label: "Test", exitOk: true, output, storedAt: "2026-08-14T00:00:00.000Z" })
  expect((await request("one", "/ac/build", entry(1))).status).toBe(201)
  expect((await request("one", "/ac/build", entry(2))).status).toBe(409)
  expect((await request("one", "/ac/build")).status).toBe(200)
  expect((await request("two", "/ac/build")).status).toBe(404)
})

it("can shut down an expired paid fork after hosting approval is withdrawn without granting repository access", async () => {
  const store = makeMemoryHubStore()
  const approved = new HubCore({ store, admission: { isApproved: () => true, canProvision: () => true } })
  const person = { id: "alice", login: "alice", role: "user" as const, avatarUrl: "" }
  const source = await Effect.runPromise(approved.openSandbox(person, { kind: "repo", org: "example", repo: "project" }))
  const lease = crypto.randomUUID()
  const fork = await Effect.runPromise(approved.forkSandbox(person, { sourceSandboxId: source.id }, "cloud-" + lease))
  const closed = new HubCore({ store })
  expect((await Effect.runPromise(Effect.result(closed.getSandbox(fork.id))))._tag).toBe("Failure")
  expect((await Effect.runPromise(Effect.result(closed.requestStopSandbox(person, fork.id, "wrong"))))._tag).toBe("Failure")
  const pending = await Effect.runPromise(closed.requestStopSandbox(person, fork.id, lease))
  const stopped = await Effect.runPromise(closed.finalizeStopSandbox(person, fork.id, {
    operationId: pending.stopOperationId!, sandboxId: fork.id, computeStopped: true, checkpointKind: "pristine", checkpointId: lease,
  }, lease))
  expect(stopped.status).toBe("stopped")
  expect((await Effect.runPromise(Effect.result(closed.getSandbox(fork.id))))._tag).toBe("Failure")
})

it("keeps signed webhook forwarding available while lease admission is disabled", async () => {
  const cloud = (await setup()).restart("")
  const route = (path: string) => Effect.runPromise(cloud.route(new Request("https://smithers.sh/api/billing/" + path, {
    method: "POST", headers: { "stripe-signature": "test" }, body: "unaltered",
  })))
  expect((await route("checkout")).status).toBe(503)
  expect((await route("webhook")).status).toBe(204)
})


it("counts handled admission and growing wallet settlement backlog without private identifiers", async () => {
  const lines: string[] = []
  const capture = vi.spyOn(console, "info").mockImplementation(line => { lines.push(String(line)) })
  const captureError = vi.spyOn(console, "error").mockImplementation(line => { lines.push(String(line)) })
  try {
    const t = await setup({ failSettlement: true })
    expect((await t.start({ origin: "https://private.example" })).status).toBe(401)
    const { id } = await (await t.start()).json() as { id: string }
    t.advance(60001)
    await Effect.runPromise(t.cloud.stopped(id))
    t.advance(15000)
    await Effect.runPromise(t.cloud.sweep())
    t.advance(15000)
    await Effect.runPromise(t.restart().sweep())
    const records = lines.map(line => JSON.parse(line))
    expect(records).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: "cloud_http", status: 401, category: "policy" }),
      expect.objectContaining({ stage: "wallet_hold", category: "success", ageMs: 0 }),
      expect.objectContaining({ stage: "wallet_settlement", category: "infrastructure", ageMs: 15000 }),
      expect.objectContaining({ stage: "wallet_settlement", category: "success", ageMs: 30000 }),
      expect.objectContaining({ stage: "stop", category: "pending", ageMs: 15000 }),
      expect.objectContaining({ stage: "stop", category: "success", ageMs: 30000 }),
    ]))
    expect(lines.join()).not.toContain(id)
    expect(lines.join()).not.toContain("private.example")
  } finally { capture.mockRestore(); captureError.mockRestore() }
})

it("denies direct checkout and paid starts without touching the wallet while sales are closed", async () => {
  const t = await setup({ sales: "waitlist" })
  expect((await t.start()).status).toBe(403)
  const checkout = await Effect.runPromise(t.cloud.route(new Request("https://smithers.sh/api/billing/checkout", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  })))
  expect(checkout.status).toBe(403)
  expect(await checkout.json()).toEqual({ code: "waitlist_only", waitlist: "https://ci.smithers.sh/invite" })
  expect(t.calls).toEqual([])
  expect(t.alarms).toEqual([])
})

it("closing sales after a paid start leaves its stop and settlement operational", async () => {
  const t = await setup()
  const { id } = await (await t.start()).json() as { id: string }
  t.advance(2000)
  const paused = t.restart("a".repeat(64), "waitlist")
  await Effect.runPromise(paused.stopped(id))
  t.advance(15000)
  await Effect.runPromise(paused.sweep())
  expect(t.calls).toEqual([null, 2])
})

it("forwards authenticated checkout to the billing service only when sales are enabled", async () => {
  const t = await setup()
  const checkout = (sales: string) => Effect.runPromise(t.restart("a".repeat(64), sales).route(
    new Request("https://smithers.sh/api/billing/checkout", {
      method: "POST", headers: { cookie: "chat=yes", origin: "https://smithers.sh", "x-smithers-lease": "client" },
    }),
  ))
  expect((await checkout("true")).status).toBe(403)
  expect(await (await checkout("enabled")).json()).toEqual({ accepted: true })
  expect(t.calls).toEqual([])
})
