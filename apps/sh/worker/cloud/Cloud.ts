import { giftActivatePath, giftForkPath, redeemGiftPath } from "../../src/protocol/CloudGift.ts"
import { blocksCloudPurchase, waitlistResponse } from "../../src/protocol/CloudAccess.ts"
import { canonicalSlug } from "../../src/protocol/Repository.ts"
import type { cloudGifts } from "./Gifts.ts"
import { CLOUD_FORK_HOURLY_MICRO_USD, CLOUD_FORK_RATE_HEADER } from "../../../mvp/src/features/billing/contract.ts"
import { Effect, Semaphore } from "effect"
import { logCloudOutcome, logRequestOutcome } from "../RequestTelemetry.ts"
import { authenticatePersonMergeRequest, authenticateRequest, type AuthConfig } from "../Auth.ts"
import type { HubCore } from "../HubCore.ts"
import type { Sandbox, User } from "../../src/protocol/Schemas.ts"
import type { Sql } from "./Cache.ts"
import type { SandboxStopOutcome } from "../SandboxStop.ts"

export const paidBox = (id: string) => id.startsWith("cloud-")
const response = (status: number, body: object = {}) => Response.json(body, { status, headers: { "cache-control": "no-store" } })
type Duration = 900 | 3600
interface Reservation {
  giftRepo?: string
  giftId?: string
  giftExpires?: number
  lease: string
  owner: User
  source: string
  seconds: Duration
  created: number
  started?: number
  ended?: number
  phase: "pending" | "running" | "closing" | "closed"
}
const expires = (r: Reservation) => Math.min(r.giftExpires ?? Infinity, (r.started ?? r.created) + r.seconds * 1000)
const boxId = (r: Reservation) => "cloud-" + r.lease
interface Ports<R> {
  sales?: unknown
  gifts?: ReturnType<typeof cloudGifts>
  sql: Sql
  auth: AuthConfig
  secret: string
  hub: HubCore
  now: () => number
  schedule: (time: number) => Promise<void>
  prepare: (sandbox: Sandbox, user: User) => Effect.Effect<void, unknown, R>
  stop: (id: string, operation: string) => Effect.Effect<SandboxStopOutcome, unknown, R>
}

/** The Hub serializes admission, the shared Postgres wallet owns the money,
 * and the existing per-box stop flow owns checkpointing and confirmed shutdown. */
export function cloudSessions<R>({ sales, gifts, sql, auth, secret, hub, now, schedule, prepare, stop }: Ports<R>) {
  sql.exec(`CREATE TABLE IF NOT EXISTS sh_cloud (
    id TEXT PRIMARY KEY, owner TEXT, attempt TEXT, record TEXT, due INTEGER,
    UNIQUE(owner,attempt))`)
  sql.exec("CREATE INDEX IF NOT EXISTS sh_cloud_due ON sh_cloud(due)")
  const enabled = !!auth.chatApi && secret.length >= 32 && !auth.allowDevLogin
  const decode = (row?: Record<string, unknown>) => row ? JSON.parse(String(row.record)) as Reservation : undefined
  const get = (id: string) => decode(sql.exec("SELECT record FROM sh_cloud WHERE id=?", id).toArray()[0])
  const active = (id: string) => {
    const r = get(id)
    if (r?.phase !== "running" || now() >= expires(r)) return
    if (r.giftId !== undefined && !gifts?.funding(r.giftId, r.owner.personId!, r.giftRepo!, now())) return
    return r
  }
  const save = (r: Reservation) => {
    const due = r.phase === "closed" ? null : r.phase === "closing" ? now() + 15000 : expires(r)
    sql.exec("UPDATE sh_cloud SET record=?,due=? WHERE id=?", JSON.stringify(r), due, boxId(r))
  }
  // A gift has an atomic, nonrefundable sponsor hold in the Hub. Settlement
  // must never touch the owner's wallet, even after the binding is removed.
  const bill = (r: Reservation, used: number | null) => r.giftId !== undefined ? Effect.succeed(200) : Effect.tryPromise({
    try: async () => {
      if (!enabled) return 503
      const result = await auth.chatApi!.fetch(new Request("https://smithers.sh/api/billing/cloud-lease", {
        method: "POST", headers: { "x-smithers-lease": secret, [CLOUD_FORK_RATE_HEADER]: String(CLOUD_FORK_HOURLY_MICRO_USD), "content-type": "application/json" },
        body: JSON.stringify({ personId: r.owner.personId, lease: r.lease, seconds: r.seconds, used }),
      }))
      if (result.status === 402 || result.status === 403) return result.status
      return result.status === 200 && (await result.json() as { ok?: boolean }).ok ? 200 : 503
    }, catch: () => new Error("Wallet unavailable"),
  }).pipe(Effect.orElseSucceed(() => 503), Effect.tap(status => Effect.sync(() =>
    logCloudOutcome(used === null ? "wallet_hold" : "wallet_settlement", status === 200 ? "success" : status === 402 ? "quota" : status === 403 ? "policy" : "infrastructure", now() - (used === null ? r.created : r.ended ?? r.created)))))
  const arm = () => Effect.promise(async () => {
    const next = sql.exec("SELECT min(due) AS due FROM sh_cloud").toArray()[0]?.due
    if (typeof next === "number") await schedule(Math.max(now() + 1000, next))
  })
  // Track active boot fibers in this isolate so sweep() cannot prematurely
  // void and close a reservation while hub.forkSandbox() / prepare() is still in flight.
  const booting = new Set<string>()
  // Manual Stop and the alarm share one checkpoint operation per lease.
  // A cancelled waiter must not strand later retries.
  const locks = new Map<string, { mutex: Semaphore.Semaphore; users: number }>()
  const exclusive = <A, E, Env>(id: string, action: Effect.Effect<A, E, Env>) => Effect.acquireUseRelease(
    Effect.sync(() => {
      const lock = locks.get(id) ?? { mutex: Semaphore.makeUnsafe(1), users: 0 }
      lock.users++
      locks.set(id, lock)
      return lock
    }),
    lock => lock.mutex.withPermit(action),
    lock => Effect.sync(() => { if (--lock.users === 0) locks.delete(id) }),
  )
  const closing = (id: string) => {
    const cur = get(id)
    if (!cur || cur.phase === "closed") return undefined
    if (cur.phase === "closing") return cur
    cur.ended ??= now()
    cur.phase = "closing"
    save(cur)
    return cur
  }
  const reconcileOnce = (id: string) => Effect.gen(function* () {
    const r = get(id)
    if (!r || r.phase === "closed") return
    if (r.phase !== "closing") {
      if (!closing(id)) return
    }
    const cur0 = get(id)
    if (!cur0 || cur0.phase === "closed") return
    // Startup never became billable. Release the hold even if the host
    // needs additional attempts to finish cleanup.
    const voided = cur0.started === undefined ? yield* bill(cur0, 0) : undefined
    const workspace = yield* Effect.result(hub.requestStopSandbox(cur0.owner, id, cur0.lease))
    if (workspace._tag === "Success") {
      const pending = workspace.success
      if (pending.status !== "stopped" && pending.status !== "recovery-required") {
        if (!pending.stopOperationId) return
        const receipt = yield* stop(id, pending.stopOperationId)
        yield* hub.finalizeStopSandbox(cur0.owner, id, receipt, cur0.lease)
      }
    } else if (workspace.failure._tag !== "SandboxNotFoundError") return
    const cur1 = get(id)
    if (!cur1 || cur1.phase === "closed") return
    const used = cur1.started === undefined ? 0 : Math.max(0, Math.min(cur1.seconds, Math.ceil((cur1.ended! - cur1.started) / 1000)))
    if ((voided ?? (yield* bill(cur1, used))) === 200) {
      cur1.phase = "closed"
      save(cur1)
    }
  })
  const reconcile = (id: string) => Effect.suspend(() =>
    booting.has(id) || locks.has(id) ? Effect.void : exclusive(id, reconcileOnce(id)))
  const sweep = () => Effect.gen(function* () {
    const due = sql.exec("SELECT id FROM sh_cloud WHERE due<=? ORDER BY due LIMIT 8", now()).toArray()
    if (due.length) yield* Effect.promise(() => schedule(now() + 15000))
    yield* Effect.forEach(due, row => Effect.result(reconcile(String(row.id))).pipe(Effect.tap(outcome => Effect.sync(() => {
      const r = get(String(row.id))
      // Move pending work behind other expired leases even on provider failure.
      if (r?.phase === "closing") save(r)
      if (r) logCloudOutcome("stop", outcome._tag === "Failure" ? "infrastructure" : r.phase === "closed" ? "success" : "pending", now() - (r.ended ?? r.created))
    }))), { concurrency: 4 })
    yield* arm()
  })
  const stopped = (id: string) => Effect.gen(function* () {
    if (closing(id)) yield* arm()
  })
  // Called only after the Hub authorizes Stop. Freeze usage and arm recovery
  // before checkpoint I/O. Keep the hold until shutdown is verified.
  const stopAfterRequest = <A, E, Env>(id: string, checkpoint: Effect.Effect<A, E, Env>) =>
    paidBox(id) ? exclusive(id, Effect.andThen(stopped(id), checkpoint)) : checkpoint
  const status = (r: Reservation) => ({ id: boxId(r), phase: r.phase, source: r.source,
    ...(r.giftId !== undefined ? { sponsored: true } : {}),
    until: r.phase === "running" ? expires(r) : null })
  const route = (request: Request) => Effect.suspend(() => {
    const started = Date.now()
    return Effect.gen(function* () {
    const url = new URL(request.url)
    const path = url.pathname
    if (blocksCloudPurchase(request, sales)) return waitlistResponse()
    // Billing callbacks and outstanding payments must survive a pause in new machine admission.
    if (!auth.chatApi) return response(503, { code: "not_configured" })
    const api = auth.chatApi
    if (path === "/api/billing/webhook" && request.method === "POST") {
      return yield* Effect.promise(() => api.fetch(request))
    }
    if (!enabled) return response(503, { code: "not_configured" })
    const read = request.method === "GET"
    if (request.headers.has("authorization") || url.searchParams.has("token")) return response(403)
    const person = yield* (read ? authenticateRequest(request, auth) : authenticatePersonMergeRequest(request, auth))
    if (!person?.personId) return response(401)
    if ((path === "/api/billing/account" && read) || (path === "/api/billing/checkout" && request.method === "POST")) {
      const headers = new Headers(request.headers)
      headers.delete("x-smithers-lease")
      headers.set("x-smithers-cloud", "1")
      return yield* Effect.promise(() => api.fetch(new Request(request, { headers })))
    }
    if (path === redeemGiftPath) {
      if (!gifts || request.method !== "POST") return response(404)
      if (url.search || request.headers.get("content-type") !== "text/plain") return response(400)
      const code = yield* Effect.tryPromise(async () => {
        const stream = request.body?.getReader()
        if (!stream) return ""
        let text = ""
        for (;;) {
          const chunk = await stream.read()
          if (chunk.done) return text
          if (chunk.value.length > 43 - text.length) { await stream.cancel(); return "" }
          text += String.fromCharCode(...chunk.value)
        }
      }).pipe(Effect.orElseSucceed(() => ""))
      return gifts.redeem(person.personId, code, now()) ? response(201) : response(403)
    }
    if (path === giftActivatePath) {
      if (!gifts || request.method !== "POST") return response(404)
      if (url.search || request.headers.get("content-type") !== "application/json") return response(400)
      const raw = yield* Effect.tryPromise(async () => {
        const stream = request.body?.getReader()
        if (!stream) return ""
        const chunks: Uint8Array[] = []
        let total = 0
        for (;;) {
          const chunk = await stream.read()
          if (chunk.done) break
          total += chunk.value.byteLength
          if (total > 256) { await stream.cancel(); return "" }
          chunks.push(chunk.value)
        }
        const bytes = new Uint8Array(total)
        let offset = 0
        for (const c of chunks) { bytes.set(c, offset); offset += c.byteLength }
        return new TextDecoder().decode(bytes)
      }).pipe(Effect.orElseSucceed(() => ""))
      let body: Record<string, unknown>
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return response(400)
        body = parsed as Record<string, unknown>
      } catch { return response(400) }
      const keys = Object.keys(body)
      const isOperator = auth.maintainerLogins.has(person.login.toLowerCase())
      if (keys.length === 1 && keys[0] === "check" && (body.check === "local_agent" || body.check === "hosted_github")) {
        if (!gifts.recordCheck(body.check, now(), { person: person.personId, operator: isOperator })) return response(403)
        return response(200, { gift: gifts.status(person.personId, now(), isOperator) })
      }
      if (keys.length === 1 && keys[0] === "action" && body.action === "activate") {
        if (!isOperator || !gifts.activate(now())) return response(403)
        return response(200, { gift: gifts.status(person.personId, now(), true) })
      }
      return response(400)
    }
    const sponsored = path === giftForkPath
    if (sponsored ? !gifts || request.method !== "POST" : path !== "/api/cloud") return response(404)
    if (read) {
      const rows = sql.exec("SELECT record FROM sh_cloud WHERE owner=? AND due IS NOT NULL", person.id).toArray()
      return response(200, { sessions: rows.map(row => status(decode(row)!)), gift: gifts?.status(person.personId, now()) })
    }
    const seconds = Number(request.headers.get("x-smithers-seconds"))
    const attempt = request.headers.get("idempotency-key") ?? ""
    const source = request.headers.get("x-smithers-source") ?? ""
    if (request.method !== "POST" || paidBox(source) || !/^[0-9a-f-]{36}$/.test(attempt) ||
        !/^[A-Za-z0-9._-]{1,128}$/.test(source) || (seconds !== 900 && seconds !== 3600)) return response(400)
    let repo: string | undefined
    if (sponsored) {
      if (seconds !== 900 || request.headers.has(CLOUD_FORK_RATE_HEADER)) return response(400)
      const origin = yield* Effect.result(hub.getSandboxForUser(person, source, false))
      if (origin._tag !== "Success" || origin.success.status !== "ready" || !origin.success.repo) return response(403)
      repo = canonicalSlug(origin.success.repo.org, origin.success.repo.repo)
      if (!repo) return response(403)
    }
    const existing = decode(sql.exec("SELECT record FROM sh_cloud WHERE owner=? AND attempt=?", person.id, attempt).toArray()[0])
    if (existing) return response(existing.source === source && existing.seconds === seconds && (existing.giftId !== undefined) === sponsored ? 200 : 409, status(existing))
    // Require a matching displayed quote before reserving credit. A stale tab
    // can still retrieve an existing attempt and stop its running sessions.
    if (!sponsored && request.headers.get(CLOUD_FORK_RATE_HEADER) !== String(CLOUD_FORK_HOURLY_MICRO_USD)) {
      return response(409, { code: "rate_changed" })
    }
    const r: Reservation = { owner: person, source, seconds, created: now(), lease: crypto.randomUUID(), phase: "pending" }
    const id = boxId(r)
    if (sql.exec("SELECT id FROM sh_cloud WHERE owner=? AND due IS NOT NULL", person.id).toArray().length >= 2) return response(429)
    const insert = () => sql.exec("INSERT INTO sh_cloud VALUES(?,?,?,?,?)", id, person.id, attempt, JSON.stringify(r), now() + 180000)
    if (sponsored) {
      if (!gifts?.reserve(person.personId, repo!, now(), (funding, end) => {
        r.giftId = funding
        if (end !== undefined) r.giftExpires = end
        r.giftRepo = repo!
        insert()
      })) return response(403)
    } else insert()
    booting.add(id)
    return yield* Effect.gen(function* () {
      yield* arm()
      const held = yield* bill(r, null)
      if (held !== 200) {
        booting.delete(id)
        if (held === 402 || held === 403) {
          const cur = get(id)
          if (cur && cur.started === undefined) sql.exec("DELETE FROM sh_cloud WHERE id=?", id)
        } else {
          closing(id)
        }
        yield* arm()
        return response(held === 403 ? 503 : held)
      }
      if (get(id)?.phase !== "pending") {
        booting.delete(id)
        yield* Effect.result(reconcile(id))
        yield* arm()
        return response(409)
      }
      const boot = yield* Effect.result(Effect.gen(function* () {
        const fork = yield* hub.forkSandbox(person, { sourceSandboxId: source }, id)
        if (r.giftId !== undefined && (!fork.repo || canonicalSlug(fork.repo.org, fork.repo.repo) !== r.giftRepo ||
          !gifts?.funding(r.giftId, person.personId!, r.giftRepo!, now()))) {
          return yield* Effect.fail(new Error("Gift unavailable"))
        }
        yield* prepare(fork, person)
      }).pipe(Effect.timeout("120 seconds")))
      booting.delete(id)
      const cur = get(id)
      const startedAt = now()
      const expiredAtStart = cur !== undefined && startedAt >= expires({ ...cur, started: startedAt })
      if (boot._tag === "Failure" || cur?.phase !== "pending" || expiredAtStart) {
        yield* Effect.result(reconcile(id))
        yield* arm()
        return response(boot._tag === "Failure" && (boot.failure as { _tag?: string })?._tag === "QuotaExceededError" ? 429 : 503)
      }
      cur.started = startedAt
      cur.phase = "running"
      save(cur)
      yield* arm()
      return response(201, status(cur))
    }).pipe(Effect.ensuring(Effect.sync(() => { booting.delete(id) })))
    }).pipe(Effect.tap(res => Effect.sync(() => logRequestOutcome("cloud_http", request, res.status, started))))
  })
  return { route, active, sweep, stopped, stopAfterRequest, get }
}
