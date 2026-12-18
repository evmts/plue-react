import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// Use database time throughout. A new installation must prove both recovery
// and inventory before sales. Active orders and callbacks bypass this gate.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`ALTER TABLE compute_audit_progress
    ADD COLUMN last_reconciled timestamptz,
    ADD COLUMN monitoring_since timestamptz NOT NULL DEFAULT now()`
  yield* sql`CREATE TABLE compute_payment_incidents (
    kind text PRIMARY KEY CHECK (kind IN ('recovery','review')),
    incident_id uuid NOT NULL DEFAULT gen_random_uuid(),
    opened_at timestamptz NOT NULL DEFAULT now(), notify_after timestamptz NOT NULL DEFAULT now())`
  yield* sql`CREATE INDEX compute_order_due ON compute_orders(next_check)
    WHERE session_id IS NULL AND person_id IS NOT NULL`
  yield* sql`CREATE VIEW compute_payment_health AS
    SELECT singleton, coalesce(
      last_reconciled > now() - interval '15 minutes' AND last_reconciled <= now()
      AND last_page > now() - interval '90 minutes' AND last_page <= now()
      AND last_complete > now() - interval '24 hours' AND last_complete <= last_page
      AND NOT EXISTS (SELECT 1 FROM compute_checkout_sessions
        WHERE next_check <= now() - interval '15 minutes' AND person_id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM compute_orders
        WHERE next_check <= now() - interval '15 minutes' AND session_id IS NULL AND person_id IS NOT NULL),
      false) AS ready
    FROM compute_audit_progress`
})
