import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// The independent inventory contains only provider references and quoted credit, never customer details.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`CREATE TABLE compute_audit_progress (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL DEFAULT 0, after_id text, next_check timestamptz NOT NULL DEFAULT now(),
    started_at timestamptz, last_page timestamptz, last_complete timestamptz)`
  yield* sql`INSERT INTO compute_audit_progress DEFAULT VALUES`
  yield* sql`CREATE TABLE compute_paid_inventory (
    session_id text PRIMARY KEY, payment_intent text, amount_micro_usd bigint,
    observed_at timestamptz NOT NULL DEFAULT now())`
  yield* sql`CREATE INDEX compute_topup_session ON compute_ledger ((metadata->>'sessionId')) WHERE kind='topup'`
  yield* sql`ALTER VIEW compute_payment_review RENAME TO compute_local_review`
  yield* sql`CREATE VIEW compute_payment_review AS
    SELECT * FROM compute_local_review
    UNION ALL
    SELECT 'provider',i.session_id,'verify_paid_session'
    FROM compute_paid_inventory i LEFT JOIN compute_checkout_sessions s ON s.id=i.session_id
    WHERE s.status IS DISTINCT FROM 'completed' OR i.amount_micro_usd IS NULL OR i.payment_intent IS NULL
      OR s.amount_micro_usd<>i.amount_micro_usd OR s.payment_intent IS DISTINCT FROM i.payment_intent
      OR (SELECT count(*) FROM compute_ledger l WHERE l.kind='topup' AND l.metadata->>'sessionId'=i.session_id
        AND l.person_id IS NOT DISTINCT FROM s.person_id AND l.amount_micro_usd=i.amount_micro_usd)<>1
    UNION ALL
    SELECT 'audit','stripe','inventory_overdue' FROM compute_audit_progress
    WHERE started_at < now()-interval '24 hours' OR last_page < now()-interval '90 minutes'`
})
