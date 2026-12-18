import { ConfigProvider, Effect, Exit, Layer, Option, Redacted } from "effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import { SqlClient } from "effect/sql"
import { expect, test } from "vitest"
import * as Db from "../../db/TestDatabase.ts"
import { runFlow } from "../test/flowHost.ts"
import * as Store from "./BillingStore.vibe"
import * as Flows from "./BillingFlows.vibe"
import * as Recovery from "./Recovery.vibe"
import { BillingProvider } from "./BillingProvider.ts"
import { inventory, settlement } from "./PaymentFacts.ts"
import * as Stripe from "./StripeProvider.vibe"
import { computeStripeHmacHex } from "./StripeCrypto.ts"

const person = crypto.randomUUID()
const order = crypto.randomUUID()
const secret = "local-signature-fixture"
const provider = (get: (url: string) => unknown) => Stripe.make({
  sales: { enabled: true, buyers: "77221" }, apiUrl: "https://stripe.test", secretKey: Redacted.make("local"), webhookSecret: Option.some(Redacted.make(secret)),
}, HttpClient.make(req => Effect.succeed(HttpClientResponse.fromWeb(req, Response.json(get(req.url))))))
const paid = (refunded = 0, disputed = false) => ({
  id: "cs_checkout", status: "complete", mode: "payment", currency: "usd", payment_status: "paid",
  metadata: { person_id: person, order_id: order, pack_id: "pack_10" },
  amount_subtotal: 1000, amount_total: 1080, total_details: { amount_tax: 80, amount_discount: 0 },
  payment_intent: { id: "pi_one", status: "succeeded", latest_charge: {
    id: "ch_one", paid: true, amount: 1080, amount_refunded: refunded, disputed, currency: "usd",
  } },
})

test("current provider totals bound refunds and disputes, including tax and reinstatement", () => {
  const dispute = (status: string) => ({ has_more: false, data: [{ charge: "ch_one", currency: "usd", amount: 1080, status }] })
  const inspect = (status: string) => settlement("cs_checkout", paid(540, true), dispute(status))
  expect(inspect("lost")).toMatchObject({ reversal: 10_000_000 })
  expect(inspect("under_review")).toMatchObject({ reversal: 10_000_000 })
  expect(inspect("won")).toMatchObject({ reversal: 5_000_000 })
  expect(inspect("unknown").state).toBe("review")
  expect(settlement("cs_checkout", { ...paid(), amount_total: 1090 }, null).state).toBe("review")
  expect(settlement("cs_checkout", { ...paid(), amount_subtotal: 999 }, null).state).toBe("review")
})

test("verified lifecycle events persist only normalized references", async () => {
  for (const type of ["charge.refunded","refund.failed","checkout.session.expired","checkout.session.async_payment_failed",
    "charge.dispute.created","charge.dispute.closed","checkout.session.completed"]) {
    const body = JSON.stringify({ id: "evt_" + type, type, data: { object: { ...paid(), email: "discard" } } })
    const ts = Math.floor(Date.now()/1000)
    const sig = await computeStripeHmacHex(secret, ts, body)
    const event = await Effect.runPromise(Effect.flatMap(BillingProvider, p => p.verifyWebhook(body, "t=" + ts + ",v1=" + sig))
      .pipe(Effect.provide(provider(() => null))))
    expect(event.kind).toBe(type === "checkout.session.completed" ? "checkout.completed" : "lifecycle")
    expect(JSON.stringify(event)).not.toContain("discard")
  }
})

test("a pause prevents queued and scheduled creates while provider inventory still runs", async () => {
  const requests: string[] = []
  const paused = Stripe.make({
    apiUrl: "https://stripe.test", secretKey: Redacted.make("local"), webhookSecret: Option.some(Redacted.make(secret)),
  }, HttpClient.make(req => {
    requests.push(req.method)
    return Effect.succeed(HttpClientResponse.fromWeb(req, Response.json({ has_more: false, data: [] })))
  }))
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`INSERT INTO people (id,github_id,github_login) VALUES (${person}::uuid,77221,'paused-buyer')`
    yield* Recovery.order(order, person, "pack_10", "https://test.invalid/cloud", true)
    yield* Recovery.create(order)
    yield* Recovery.reconcile("")
    expect(requests).toEqual(["GET"])
    expect(yield* sql`SELECT problem, session_id, next_check FROM compute_orders`).toEqual([
      { problem: "sales_paused", session_id: null, next_check: null },
    ])
    expect(yield* sql`SELECT id FROM compute_checkout_sessions`).toEqual([])
  })).pipe(Effect.provide(paused), Effect.provide(Db.layer("payment-pause"))))
})

test("lost delivery, duplicate events, stale reads, spent funds, refunds, restoration and account closure", async () => {
  const stripe = provider(url => url.includes("/sessions?") ? { has_more:false, data:[paid()] } : paid())
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const db = Layer.succeed(SqlClient.SqlClient, sql)
    yield* sql`INSERT INTO people (id,github_id,github_login) VALUES (${person}::uuid,77221,'receipt-buyer')`
    expect(yield* Recovery.eligible(person, "77221")).toBe(false)
    yield* Recovery.reconcile("").pipe(Effect.provide(provider(() => ({ has_more:false, data:[] }))))
    yield* sql`UPDATE compute_audit_progress SET next_check=now()`
    expect(yield* Recovery.eligible(person, "")).toBe(false)
    expect(yield* Recovery.eligible(person, "77221")).toBe(true)
    const event = { eventId:"evt_1", type:"checkout.session.completed", objectId:"cs_checkout", sessionId:"cs_checkout", intent:"pi_one", charge:null }
    expect(yield* Recovery.receive(event)).toBe(true)
    expect(yield* Recovery.receive({ ...event, objectId:"other" })).toBe(false)
    yield* Recovery.reconcile("evt_1")
    expect(yield* sql`SELECT reason FROM compute_payment_review`).toEqual([{ reason:"unmatched" }])
    yield* Recovery.order(order,person,"pack_10","https://test.invalid/cloud",true)
    yield* Recovery.create(order).pipe(Effect.provide(provider(() => ({ id:"cs_checkout",url:"https://checkout.stripe.com/pay" }))))
    expect(yield* Recovery.readySession(order,person)).toMatchObject({sessionId:"cs_checkout"})
    expect(yield* Recovery.readySession(order,crypto.randomUUID())).toBeUndefined()
    const result = yield* Effect.promise(() => runFlow(Flows.Payment, { operation:"reconcile",id:"" },
      Flows.registration(db,stripe)))
    expect(result.exit).toEqual(Exit.succeed(true))
    expect(yield* Store.balanceOf(person)).toBe(10_000_000)
    expect(yield* sql`SELECT total_cents,tax_cents FROM compute_checkout_sessions`).toEqual([{total_cents:1080,tax_cents:80}])
    expect(yield* sql`SELECT * FROM compute_payment_review`).toEqual([])
    expect(yield* sql`SELECT session_id FROM compute_paid_inventory`).toEqual([{session_id:"cs_checkout"}])
    yield* Recovery.receive({ ...event,eventId:"evt_2" })
    yield* Recovery.reconcile("evt_2")
    expect(yield* Store.balanceOf(person)).toBe(10_000_000)
    expect(yield* Recovery.receiptStatus(order,crypto.randomUUID())).toBeUndefined()
    expect(yield* Recovery.receiptStatus(order,person)).toMatchObject({status:"credited"})
    const inFlight = yield* Recovery.claim("cs_checkout")
    yield* Recovery.receive({ ...event,eventId:"evt_during_read" })
    yield* Recovery.apply(inFlight!,settlement("cs_checkout",paid(),null))
    expect(yield* sql`SELECT handled_at FROM compute_receipts WHERE event_id='evt_during_read'`).toEqual([{handled_at:null}])
    yield* Recovery.apply(inFlight!,settlement("cs_checkout",paid(1080),null))
    expect(yield* Store.balanceOf(person)).toBe(10_000_000)
    yield* Recovery.reconcile("")
    expect(yield* sql`SELECT 1 FROM compute_receipts WHERE handled_at IS NULL`).toEqual([])
    const stale = yield* Recovery.claim("cs_checkout")
    const change = (refund: number) => Effect.gen(function* () {
      const ticket = yield* Recovery.claim("cs_checkout")
      yield* Recovery.apply(ticket!, settlement("cs_checkout",paid(refund),null))
    })
    yield* change(540)
    yield* Recovery.apply(stale!,settlement("cs_checkout",paid(),null))
    yield* change(540)
    expect(yield* Store.balanceOf(person)).toBe(5_000_000)
    const lease = crypto.randomUUID()
    expect(yield* Store.cloudLease(person,lease,900,null)).toBe(200)
    yield* change(1080)
    expect(yield* Store.balanceOf(person)).toBe(0)
    expect(yield* Recovery.eligible(person,"77221")).toBe(false)
    expect(yield* Store.cloudLease(person,lease,900,0)).toBe(200)
    expect(yield* Store.cloudLease(person,crypto.randomUUID(),900,null)).toBe(402)
    yield* change(1080)
    expect(yield* Store.balanceOf(person)).toBe(0)
    yield* change(0)
    expect(yield* Store.balanceOf(person)).toBe(10_000_000)
    const usage = crypto.randomUUID()
    expect(yield* Store.cloudLease(person,usage,900,null)).toBe(200)
    expect(yield* Store.balanceOf(person)).toBe(9_910_000)
    expect(yield* Store.cloudLease(person,usage,900,600)).toBe(200)
    expect(yield* Store.cloudLease(person,usage,900,600)).toBe(200)
    expect(yield* Store.balanceOf(person)).toBe(9_940_000)
    yield* sql`DELETE FROM people WHERE id=${person}::uuid`
    expect(yield* sql`SELECT * FROM compute_payment_review`).toEqual([])
    expect(yield* sql`SELECT person_id, checkout_url FROM compute_orders`).toEqual([{person_id:null,checkout_url:null}])
    expect(yield* sql`SELECT person_id,status FROM compute_checkout_sessions`).toEqual([{person_id:null,status:"completed"}])
    expect(yield* sql`SELECT sum(amount_micro_usd)::int AS sum FROM compute_ledger WHERE person_id IS NULL`).toEqual([{sum:9_940_000}])
  })).pipe(
    Effect.provide(stripe),
    Effect.provideService(ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({ COMPUTE_SALES_ENABLED: "true", COMPUTE_BUYER_GITHUB_IDS: "77221" })),
    Effect.provide(Db.layer("payment-recovery")),
  ))
}, 60000)


test("a failed read cannot starve expiry or restart a stale order", async () => {
  let creations = 0
  const api = Stripe.make({
    sales: { enabled: true, buyers: "77221" }, apiUrl: "https://stripe.test", secretKey: Redacted.make("local"), webhookSecret: Option.some(Redacted.make(secret)),
  }, HttpClient.make(req => {
    if (req.method === "POST") creations++
    return Effect.succeed(HttpClientResponse.fromWeb(req, req.url.includes("cs_expire")
      ? Response.json({ id:"cs_expire",status:"expired" }) : new Response(null,{status:503})))
  }))
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`INSERT INTO people (id,github_id,github_login) VALUES (${person}::uuid,77221,'receipt-buyer')`
    yield* Recovery.order(order,person,"pack_10","https://test.invalid/cloud",true)
    yield* sql`UPDATE compute_orders SET next_check=now(), created_at=now()-interval '25 hours'`
    for (const sessionId of ["cs_down","cs_expire"]) {
      yield* Store.recordCheckoutPending({sessionId,personId:person,packId:"pack_10",amountMicroUsd:10_000_000})
    }
    yield* Recovery.reconcile("")
    expect(creations).toBe(0)
    expect(yield* sql`SELECT last_reconciled FROM compute_audit_progress`).toEqual([{last_reconciled:null}])
    expect(yield* sql`SELECT status FROM compute_checkout_sessions WHERE id='cs_expire'`).toEqual([{status:"expired"}])
    expect(yield* sql`SELECT reason FROM compute_payment_review ORDER BY reason`).toEqual([
      { reason: "provider_unavailable" }, { reason: "verify_original_order" },
    ])
  })).pipe(Effect.provide(api),Effect.provide(Db.layer("payment-outage"))))
}, 60000)

test("independent inventory resumes after failure and flags lost local history without minting credit", async () => {
  const requested: string[] = []
  let fail = true
  const stripe = provider(url => {
    requested.push(url)
    if (!url.includes("starting_after")) return { has_more:true, data:[
      { id:"cs_other_product", payment_status:"paid", metadata:{}, customer_email:"discard" },
      { ...paid(),id:"cs_open",payment_status:"unpaid" },
    ] }
    if (fail) return { has_more:true, data:[] }
    return { has_more:false, data:[paid()] }
  })
  expect(inventory({has_more:true,data:[paid()]}, "cs_checkout")).toBeUndefined()
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* Recovery.audit
    expect(yield* sql`SELECT * FROM compute_paid_inventory`).toEqual([])
    expect((yield* Effect.result(Recovery.audit))._tag).toBe("Failure")
    expect(yield* sql`SELECT after_id FROM compute_audit_progress`).toEqual([{after_id:"cs_open"}])
    fail = false
    yield* Recovery.audit
    yield* Recovery.audit
    expect(requested).toHaveLength(3)
    expect(requested[1]).toContain("starting_after=cs_open")
    expect(requested[1]).toBe(requested[2])
    expect(yield* sql`SELECT after_id,last_complete IS NOT NULL AS done FROM compute_audit_progress`)
      .toEqual([{after_id:null,done:true}])
    expect(yield* sql`SELECT * FROM compute_payment_review`).toEqual([
      {source:"provider",reference:"cs_checkout",reason:"verify_paid_session"},
    ])
    expect(yield* sql`SELECT * FROM compute_ledger`).toEqual([])
  })).pipe(Effect.provide(stripe),Effect.provide(Db.layer("payment-inventory"))))
}, 60000)
