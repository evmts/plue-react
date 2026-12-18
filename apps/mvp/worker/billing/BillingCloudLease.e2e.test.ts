/**
 * Cross-app Postgres Billing -> Stripe Checkout -> Durable Flow -> `apps/sh` Cloud Fork Lease E2E:
 * 1. Real Docker Postgres (`TestDatabase.layer`), real `BillingApi`, real `StripeProvider` hitting a
 *    loopback `node:http` Stripe server over `FetchHttpClient`, real `BillingFlows.Payment`
 *    hosted by Postgres `FlowHost`, and real `apps/sh` `cloudSessions` + `HubCore`.
 * 2. Exercises unfunded `402` refusal -> Stripe Checkout session creation -> HMAC-signed webhook ->
 *    durable top-up -> duplicate webhook idempotency (`200 duplicate`) -> stale rate `409` ->
 *    $0.09 hold (`90,000` micro-USD) + cloud fork boot -> early stop after 120s ->
 *    accurate $0.012 settlement + $0.078 refund and double-entry ledger conservation.
 */
import { ConfigProvider, Context, Effect, Exit, Layer, Option, Redacted, Scope } from "effect"
import { FetchHttpClient, HttpEffect } from "effect/http"
import { SqlClient } from "effect/sql"
import { createServer } from "node:http"
import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { describe, expect, test } from "vitest"
import { type Flow, FlowRuntime, RunStore as RunStorePackage } from "@smthrs/flows"
import { HubCore, makeMemoryHubStore } from "../../../sh/worker/HubCore.ts"
import { cloudSessions } from "../../../sh/worker/cloud/Cloud.ts"
import type { User } from "../../../sh/src/protocol/Schemas.ts"
import * as TestDatabase from "../../db/TestDatabase.ts"
import { CLOUD_FORK_RATE_HEADER, MICRO_USD_PER_USD } from "../../src/features/billing/contract.ts"
import { type Actor, Sessions } from "../Actor.vibe"
import * as Flows from "../Flows.vibe"
import * as FlowHost from "../test/flowHost.ts"
import * as BillingApi from "./BillingApi.vibe"
import * as BillingFlows from "./BillingFlows.vibe"
import * as BillingStore from "./BillingStore.vibe"
import { computeStripeHmacHex } from "./StripeCrypto.ts"
import * as StripeProvider from "./StripeProvider.vibe"

const { RunStore } = RunStorePackage

describe("Compute billing -> Stripe -> Durable flow -> Cloud fork lease E2E", () => {
  test("admits paid forks after webhook top-up, reserves max hold, settles used seconds, and refunds remainder", async () => {
    const dbLayer = TestDatabase.layer("billing-cloud-lease-e2e")
    const stripeRequests: Array<{ readonly path: string; readonly auth: string | undefined; readonly body: string }> = []

    const orderId = crypto.randomUUID()
    const personId = crypto.randomUUID()
    const paidSession = {
      id: "cs_e2e_pack10", status: "complete", mode: "payment", currency: "usd",
      amount_total: 1000, amount_subtotal: 1000, payment_status: "paid", customer: "cus_e2e_buyer",
      metadata: { person_id: personId, order_id: orderId, pack_id: "pack_10" },
      payment_intent: "pi_e2e"
    }
    let providerKey: string | undefined
    const stripeServer = createServer(async (req, res) => {
      const chunks: Array<Buffer> = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const body = Buffer.concat(chunks).toString("utf8")
      stripeRequests.push({ path: req.url ?? "", auth: req.headers.authorization, body })
      if (req.url === "/v1/checkout/sessions" && req.method === "POST") {
        providerKey = String(req.headers["idempotency-key"])
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ id: "cs_e2e_pack10", url: "https://checkout.stripe.com/c/pay/cs_e2e_pack10" }))
        return
      }
      const lookup = new URL(req.url ?? "/", "http://127.0.0.1")
      if (lookup.pathname === "/v1/checkout/sessions" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({ has_more: false, data: [] }))
        return
      }
      if (lookup.pathname === "/v1/checkout/sessions/cs_e2e_pack10" && req.method === "GET" &&
          lookup.searchParams.get("expand[]") === "payment_intent.latest_charge") {
        res.writeHead(200, { "content-type": "application/json" })
        res.end(JSON.stringify({
          ...paidSession,
          payment_intent: {
            id: paidSession.payment_intent, status: "succeeded",
            latest_charge: {
              id: "ch_e2e", paid: true, amount: 1000, currency: "usd", disputed: false, amount_refunded: 0
            }
          }
        }))
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => stripeServer.listen(0, "127.0.0.1", resolve))

    try {
      const stripeAddr = stripeServer.address()
      if (!stripeAddr || typeof stripeAddr === "string") throw new Error("missing stripe port")
      const stripeUrl = `http://127.0.0.1:${stripeAddr.port}`

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            const sharedDb = Layer.succeed(SqlClient.SqlClient, sql)
            yield* sql`
              INSERT INTO people (id, github_id, github_login)
              VALUES (${personId}::uuid, ${91001}, ${"cloud-buyer"})`

            const actor: Actor = { subject: { kind: "person", id: personId }, role: null, login: "cloud-buyer" }
            const shUser: User = { id: `gh:${personId}`, personId, role: "user", login: "cloud-buyer", avatarUrl: "" }
            const webhookSecret = "whsec_e2e_billing_cloud_secret"
            const leaseSecret = "b".repeat(64)

            const providerLayer = StripeProvider.make({
              sales: { enabled: true, buyers: "91001" },
              secretKey: Redacted.make("sk_test_e2e_billing"),
              webhookSecret: Option.some(Redacted.make(webhookSecret)),
              apiUrl: stripeUrl
            }).pipe(Layer.provide(FetchHttpClient.layer))

            // Real Durable FlowHost backed by the shared Postgres database.
            const flowScope = yield* Scope.make()
            const builtHost = yield* Scope.provide(FlowHost.build(BillingFlows.registration(sharedDb, providerLayer)), flowScope)
            yield* Effect.addFinalizer(() => Scope.close(flowScope, Exit.void))
            const flowRuntime = Context.get(builtHost.context, FlowRuntime.FlowRuntime)
            const flowRuns = Context.get(builtHost.context, RunStore.RunStore)

            const starterLayer = Layer.succeed(
              Flows.FlowStarter,
              Flows.FlowStarter.of({
                start: (flow: Flow.Any, { executionId, payload }) =>
                  Effect.gen(function* () {
                    const existing = yield* flowRuns.get(executionId).pipe(Effect.option)
                    if (Option.isSome(existing)) return yield* Effect.fail(new Flows.StartConflict())
                    yield* (
                      flowRuntime.execute(flow as never, { executionId, payload: payload as never }) as Effect.Effect<
                        unknown,
                        unknown
                      >
                    ).pipe(
                      Effect.provide(builtHost.context),
                      Effect.mapError((cause) => new Flows.StartUnavailable({ errorCode: String(cause) }))
                    )
                  })
              })
            )

            const buildApi = (enabled: boolean) => BillingApi.make(sharedDb).pipe(
              Effect.provideService(
                ConfigProvider.ConfigProvider,
                ConfigProvider.fromUnknown({
                  COMPUTE_SALES_ENABLED: String(enabled), CLOUD_LEASE_KEY: leaseSecret, COMPUTE_TAX_MODE: "manual", COMPUTE_BUYER_GITHUB_IDS: "91001"
                })
              )
            )

            let billingApi = yield* buildApi(true)
            const callBilling = (req: Request, withSession: boolean) =>
              HttpEffect.toWebHandler(
                billingApi.fetch.pipe(
                  Effect.provide(
                    Layer.succeed(
                      Sessions,
                      Sessions.of({ resolve: Effect.succeed(withSession ? Option.some(actor) : Option.none()) })
                    )
                  ),
                  Effect.provide(providerLayer),
                  Effect.provide(starterLayer)
                )
              )(req)

            // Wire real apps/sh HubCore + cloudSessions backed by SQLite + BillingApi.
            const shDb = new DatabaseSync(":memory:")
            yield* Effect.addFinalizer(() => Effect.sync(() => shDb.close()))
            const shSql = {
              exec(query: string, ...args: Array<unknown>) {
                const rows = shDb.prepare(query).all(...(args as Array<SQLInputValue>))
                return { toArray: () => rows }
              }
            }
            let nowMs = Date.UTC(2026, 11, 17, 21, 0, 0)
            const admission = { isApproved: () => true, canProvision: () => true }
            const hub = new HubCore({ store: makeMemoryHubStore(), admission, now: () => nowMs })
            const sourceBox = yield* hub.openSandbox(shUser, { kind: "repo", org: "example", repo: "app" })

            const cloud = cloudSessions({
              // Exercise the inner policy even if a front-end deployment still allows sales.
              sales: "enabled",
              sql: shSql,
              hub,
              secret: leaseSecret,
              now: () => nowMs,
              schedule: async () => {},
              auth: {
                allowDevLogin: false,
                sessionSecret: leaseSecret,
                maintainerLogins: new Set(),
                chatApi: {
                  async fetch(input) {
                    const req = input instanceof Request ? input : new Request(String(input))
                    const url = new URL(req.url)
                    if (url.pathname === "/api/auth/session") {
                      const signed = req.headers.get("cookie")?.includes("person=buyer")
                      return Response.json(
                        signed ? { signedIn: true, personId, login: "cloud-buyer", role: "user" } : { signedIn: false }
                      )
                    }
                    return callBilling(req, req.headers.get("cookie")?.includes("person=buyer") ?? false)
                  }
                }
              },
              prepare: () => Effect.void,
              stop: (sandboxId, operationId) =>
                Effect.succeed({
                  sandboxId,
                  operationId,
                  computeStopped: true as const,
                  checkpointKind: "pristine" as const,
                  checkpointId: operationId
                })
            })

            const cloudReq = (path: string, init: RequestInit = {}) =>
              cloud.route(
                new Request("https://smithers.sh" + path, {
                  ...init,
                  headers: {
                    origin: "https://smithers.sh",
                    cookie: "person=buyer",
                    ...(init.headers ?? {})
                  }
                })
              )

            // 1. Unfunded account is rejected with 402 and forks zero sandboxes.
            const deniedStart = yield* cloudReq("/api/cloud", {
              method: "POST",
              headers: {
                "idempotency-key": crypto.randomUUID(),
                "x-smithers-source": sourceBox.id,
                "x-smithers-seconds": "900",
                [CLOUD_FORK_RATE_HEADER]: "360000"
              }
            })
            expect(deniedStart.status).toBe(402)
            expect((yield* hub.listSandboxes(shUser)).length).toBe(1)

            // 2. Start Checkout via /api/billing/checkout -> hits real loopback Stripe HTTP server.
            const checkout = () => cloudReq("/api/billing/checkout", {
              method: "POST",
              headers: { "content-type": "application/json", "idempotency-key": orderId },
              body: JSON.stringify({ packId: "pack_10" })
            })
            expect((yield* checkout()).status).toBe(403)
            expect(stripeRequests).toHaveLength(0)
            yield* flowRuntime.execute(BillingFlows.Payment, {
              executionId: "billing-reconcile:" + Date.now(),
              payload: { operation: "reconcile", id: "" }
            }).pipe(Effect.provide(builtHost.context))
            expect(stripeRequests[0]!.path).toBe("/v1/checkout/sessions?limit=50")
            const checkoutRes = yield* checkout()
            expect(checkoutRes.status).toBe(200)
            expect((yield* checkout()).status).toBe(200)
            expect(providerKey).toBe("compute:" + orderId)
            const checkoutJson = (yield* Effect.promise(() => checkoutRes.json())) as {
              readonly sessionId: string
              readonly url: string
            }
            expect(checkoutJson.sessionId).toBe("cs_e2e_pack10")
            expect(stripeRequests).toHaveLength(2)
            expect(stripeRequests[1]!.auth).toBe("Bearer sk_test_e2e_billing")
            expect(stripeRequests[1]!.body).toContain("unit_amount%5D=1000")

            billingApi = yield* buildApi(false)
            expect((yield* checkout()).status).toBe(403)
            billingApi = yield* buildApi(true)
            // A stalled scheduler blocks checkout while allowing prior links to settle.
            yield* sql`UPDATE compute_audit_progress SET last_reconciled=now()-interval '16 minutes'`
            expect((yield* checkout()).status).toBe(403)

            billingApi = yield* buildApi(false)
            // 3. Deliver signed Stripe checkout.session.completed webhook -> durable Flow tops up Postgres.
            const webhookBody = JSON.stringify({
              id: "evt_e2e_topup_1",
              type: "checkout.session.completed",
              data: { object: paidSession }
            })
            const ts = Math.floor(Date.now() / 1000)
            const sigHex = yield* Effect.promise(() => computeStripeHmacHex(webhookSecret, ts, webhookBody))
            const webhookHeaders = {
              "content-type": "application/json",
              "stripe-signature": `t=${ts},v1=${sigHex}`
            }

            const whRes = yield* cloudReq("/api/billing/webhook", {
              method: "POST",
              headers: webhookHeaders,
              body: webhookBody
            })
            expect(whRes.status).toBe(200)
            expect(yield* Effect.promise(() => whRes.json())).toEqual({ received: true })

            // Duplicate webhook delivery returns 200 duplicate without double-crediting.
            const whDup = yield* cloudReq("/api/billing/webhook", {
              method: "POST",
              headers: webhookHeaders,
              body: webhookBody
            })
            expect(whDup.status).toBe(200)
            expect(yield* Effect.promise(() => whDup.json())).toEqual({ received: true, duplicate: true })

            expect(stripeRequests).toHaveLength(3)
            expect(stripeRequests[2]!.path).toContain("/v1/checkout/sessions/cs_e2e_pack10?")
            const receipt = yield* cloudReq("/api/billing/account", { headers: { "x-smithers-order": orderId } })
            expect(yield* Effect.promise(() => receipt.json())).toMatchObject({
              receipt: { order: orderId, status: "credited" }
            })
            const acctAfterTopup = (yield* Effect.promise(async () =>
              (await Effect.runPromise(cloudReq("/api/billing/account"))).json()
            )) as { readonly balanceMicroUsd: number; readonly computeAccess: string }
            expect(acctAfterTopup.balanceMicroUsd).toBe(10 * MICRO_USD_PER_USD)
            expect(acctAfterTopup).toMatchObject({ computeAccess: "none", stripeConfigured: false, rates: [], packs: [] })
            const pausedLease = yield* Effect.promise(() => callBilling(new Request(
              "https://smithers.sh/api/billing/cloud-lease", {
                method: "POST",
                headers: { "x-smithers-lease": leaseSecret, [CLOUD_FORK_RATE_HEADER]: "360000" },
                body: JSON.stringify({ personId, lease: crypto.randomUUID(), seconds: 900, used: null }),
              },
            ), false))
            expect(pausedLease.status).toBe(403)
            expect(yield* BillingStore.balanceOf(personId)).toBe(10_000_000)
            billingApi = yield* buildApi(true)
            const reopened = yield* cloudReq("/api/billing/account")
            expect(yield* Effect.promise(() => reopened.json())).toMatchObject({ computeAccess: "paid" })

            // 4. Stale hourly quote is refused with 409 without touching balance.
            const staleRateRes = yield* cloudReq("/api/cloud", {
              method: "POST",
              headers: {
                "idempotency-key": crypto.randomUUID(),
                "x-smithers-source": sourceBox.id,
                "x-smithers-seconds": "900",
                [CLOUD_FORK_RATE_HEADER]: "300000"
              }
            })
            expect(staleRateRes.status).toBe(409)
            expect(yield* BillingStore.balanceOf(personId)).toBe(10_000_000)

            // 5. Launch 15-minute fork -> holds 90,000 micro-USD upfront, creates running fork.
            const startRes = yield* cloudReq("/api/cloud", {
              method: "POST",
              headers: {
                "idempotency-key": crypto.randomUUID(),
                "x-smithers-source": sourceBox.id,
                "x-smithers-seconds": "900",
                [CLOUD_FORK_RATE_HEADER]: "360000"
              }
            })
            expect(startRes.status).toBe(201)
            const startedFork = (yield* Effect.promise(() => startRes.json())) as {
              readonly id: string
              readonly phase: string
            }
            expect(startedFork.phase).toBe("running")
            expect(yield* BillingStore.balanceOf(personId)).toBe(10_000_000 - 90_000)

            billingApi = yield* buildApi(false)
            // 6. Stop after 120s -> stopped sets due = now + 15s, keeping ended pinned at 120s; sweep settles 12,000 and refunds 78,000.
            nowMs += 120_000
            yield* cloud.stopped(startedFork.id)
            nowMs += 15_000
            yield* cloud.sweep()

            const acctAfterSettle = (yield* Effect.promise(async () =>
              (await Effect.runPromise(cloudReq("/api/billing/account"))).json()
            )) as {
              readonly balanceMicroUsd: number
              readonly lifetimePurchasedMicroUsd: number
              readonly lifetimeSpentMicroUsd: number
              readonly ledger: ReadonlyArray<{ readonly kind: string; readonly amountMicroUsd: number }>
            }
            expect(acctAfterSettle.balanceMicroUsd).toBe(9_988_000)
            expect(acctAfterSettle.lifetimePurchasedMicroUsd).toBe(10_000_000)
            expect(acctAfterSettle.lifetimeSpentMicroUsd).toBe(12_000)
            expect(acctAfterSettle.lifetimePurchasedMicroUsd - acctAfterSettle.lifetimeSpentMicroUsd).toBe(
              acctAfterSettle.balanceMicroUsd
            )
            expect(acctAfterSettle.ledger.map((entry) => [entry.kind, entry.amountMicroUsd])).toEqual([
              ["refund", 78_000],
              ["sandbox_usage", -90_000],
              ["topup", 10_000_000]
            ])
          })
        ).pipe(Effect.provide(dbLayer))
      )
    } finally {
      stripeServer.closeAllConnections()
      await new Promise<void>((resolve) => stripeServer.close(() => resolve()))
    }
  }, 90_000)
})
