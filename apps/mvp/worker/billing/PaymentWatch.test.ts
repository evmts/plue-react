import { Channels } from "@smthrs/notifications"
import { Effect, Exit, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { expect, test } from "vitest"
import * as Db from "../../db/TestDatabase.ts"
import { runFlow } from "../test/flowHost.ts"
import * as Watch from "./PaymentWatch.vibe"
import * as Recovery from "./Recovery.vibe"

test("stale, partial, future and overdue evidence pause sales until recovery catches up", async () => {
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const person = crypto.randomUUID()
    yield* sql`INSERT INTO people (id,github_id,github_login) VALUES (${person}::uuid,77321,'pilot')`
    const allowed = () => Recovery.eligible(person, "77321")
    const refresh = () => sql`UPDATE compute_audit_progress SET last_page=now(),last_complete=now(),last_reconciled=now()`
    expect(yield* allowed()).toBe(false)
    yield* sql`UPDATE compute_audit_progress SET last_page=now(),last_reconciled=now()`
    expect(yield* allowed()).toBe(false)
    yield* refresh()
    expect(yield* allowed()).toBe(true)
    yield* sql`UPDATE compute_audit_progress SET last_complete=now()-interval '24 hours'`
    expect(yield* allowed()).toBe(false)
    yield* sql`UPDATE compute_audit_progress SET last_complete=now()-interval '2 hours',last_page=now()-interval '90 minutes'`
    expect(yield* allowed()).toBe(false)
    yield* refresh()
    yield* sql`UPDATE compute_audit_progress SET last_reconciled=now()+interval '1 hour'`
    expect(yield* allowed()).toBe(false)
    yield* refresh()
    yield* Recovery.order(crypto.randomUUID(), person, "pack_10", "https://test.invalid/cloud", false)
    yield* sql`UPDATE compute_orders SET next_check=now()-interval '16 minutes'`
    expect(yield* allowed()).toBe(false)
    yield* sql`UPDATE compute_orders SET next_check=now()`
    expect(yield* allowed()).toBe(true)
  })).pipe(Effect.provide(Db.layer("payment-readiness"))))
}, 60000)

test("payment incidents survive replay, keep private fields out of alerts, and rearm after recovery", async () => {
  const messages: Channels.Message[] = []
  const channels = Layer.succeed(Channels.Channels, Channels.Channels.of({
    available: ["email"],
    send: (_, message) => Effect.sync(() => {
      messages.push(message)
      return { channel: "email" as const, providerId: "fixture" }
    }),
  }))
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const registration = Watch.registration(Layer.succeed(SqlClient.SqlClient, sql), channels)
    const tick = (kind: "review" | "recovery") => Effect.promise(() => runFlow(Watch.Watch, { kind }, registration))
    yield* sql`INSERT INTO alert_channels(channel,destinations,app_url,updated_by)
      VALUES ('email','["operator@example.com"]','https://test.invalid','admin')`
    const idle = Exit.succeed({ email: { outcome: "none" }, telegram: { outcome: "none" } })
    expect((yield* tick("recovery")).exit).toEqual(idle)
    yield* sql`UPDATE compute_audit_progress SET monitoring_since=now()-interval '16 minutes'`
    expect((yield* tick("recovery")).exit).toEqual(Exit.succeed({ email: { outcome: "sent" }, telegram: { outcome: "off" } }))
    expect((yield* tick("recovery")).exit).toEqual(idle)
    yield* sql`UPDATE compute_payment_incidents SET notify_after=now()`
    expect((yield* tick("recovery")).exit).toEqual(Exit.succeed({ email: { outcome: "existing" }, telegram: { outcome: "off" } }))
    expect(messages).toHaveLength(1)
    yield* sql`UPDATE compute_audit_progress SET last_page=now(),last_complete=now(),last_reconciled=now()`
    expect((yield* tick("recovery")).exit).toEqual(idle)
    yield* sql`INSERT INTO compute_receipts(event_id,event_type,object_id,problem)
      VALUES ('evt_private','refund.failed','re_private','refund_failed')`
    const claims = yield* Effect.all([Watch.sample("review"),Watch.sample("review")], { concurrency: 2 })
    expect(claims.filter(r => r.alertId)).toHaveLength(1)
    // The first claimant crashed before delivery.
    yield* sql`UPDATE compute_payment_incidents SET notify_after=now()`
    yield* tick("review")
    expect(messages[1]?.id).toBe(claims.find(r => r.alertId)!.alertId)
    expect(messages[1]?.subject).toBe("Compute payment review required")
    expect(JSON.stringify(messages)).not.toMatch(/private|refund_failed|operator@/)
    yield* sql`UPDATE compute_receipts SET handled_at=now(),problem=NULL`
    expect((yield* tick("review")).exit).toEqual(idle)
    yield* sql`UPDATE compute_audit_progress SET last_reconciled=now()-interval '20 minutes'`
    yield* tick("recovery")
    expect(messages).toHaveLength(3)
    expect(new Set(messages.map(m => m.id)).size).toBe(3)
    expect(yield* sql`SELECT count(*)::int AS n FROM alert_deliveries WHERE status='sent'`).toEqual([{ n: 3 }])
  })).pipe(Effect.provide(Db.layer("payment-watch"))))
}, 60000)
