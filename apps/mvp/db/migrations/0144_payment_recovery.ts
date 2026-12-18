import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// Keep the financial journal independent of the profile. Retain no checkout URL after closure.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`ALTER TABLE compute_ledger
    DROP CONSTRAINT compute_ledger_person_id_fkey,
    DROP CONSTRAINT compute_ledger_kind_check,
    ALTER COLUMN person_id DROP NOT NULL,
    ADD FOREIGN KEY (person_id) REFERENCES people(id) ON DELETE SET NULL,
    ADD CHECK (kind IN ('topup','admin_grant','sandbox_usage','refund','adjustment'))`
  yield* sql`ALTER TABLE compute_checkout_sessions
    DROP CONSTRAINT compute_checkout_sessions_person_id_fkey,
    ALTER COLUMN person_id DROP NOT NULL,
    ADD FOREIGN KEY (person_id) REFERENCES people(id) ON DELETE SET NULL,
    ADD COLUMN payment_intent text UNIQUE,
    ADD COLUMN charge text UNIQUE,
    ADD COLUMN total_cents integer,
    ADD COLUMN tax_cents integer,
    ADD COLUMN reversed_micro_usd bigint NOT NULL DEFAULT 0,
    ADD COLUMN shortfall_micro_usd bigint NOT NULL DEFAULT 0,
    ADD COLUMN revision bigint NOT NULL DEFAULT 0,
    ADD COLUMN next_check timestamptz DEFAULT now(),
    ADD COLUMN problem text`
  yield* sql`CREATE INDEX compute_checkout_due ON compute_checkout_sessions(next_check) WHERE next_check IS NOT NULL`
  yield* sql`CREATE TABLE compute_orders (
    id uuid PRIMARY KEY, person_id uuid REFERENCES people(id) ON DELETE SET NULL,
    pack_id text NOT NULL, amount_micro_usd bigint NOT NULL, return_url text NOT NULL,
    automatic_tax boolean NOT NULL, terms_version text NOT NULL,
    session_id text UNIQUE REFERENCES compute_checkout_sessions(id), checkout_url text,
    created_at timestamptz NOT NULL DEFAULT now(), problem text,
    next_check timestamptz DEFAULT now() + interval '5 minutes')`
  yield* sql`CREATE TABLE compute_receipts (
    event_id text PRIMARY KEY, event_type text NOT NULL, object_id text NOT NULL,
    session_id text, payment_intent text, charge text, received_at timestamptz NOT NULL DEFAULT now(),
    handled_at timestamptz, problem text)`
  yield* sql`CREATE INDEX compute_receipt_pending ON compute_receipts(received_at) WHERE handled_at IS NULL`
  yield* sql`CREATE FUNCTION redact_closed_wallet() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF TG_TABLE_NAME = 'compute_orders' THEN
        NEW.checkout_url := NULL;
        NEW.next_check := NULL;
      ELSE
        NEW.description := NEW.kind;
        NEW.metadata := NEW.metadata - 'grantedBy';
      END IF;
      RETURN NEW;
    END $$`
  yield* sql`CREATE TRIGGER redact_closed_order BEFORE UPDATE OF person_id ON compute_orders
    FOR EACH ROW WHEN (NEW.person_id IS NULL) EXECUTE FUNCTION redact_closed_wallet()`
  yield* sql`CREATE TRIGGER redact_closed_ledger BEFORE UPDATE OF person_id ON compute_ledger
    FOR EACH ROW WHEN (NEW.person_id IS NULL) EXECUTE FUNCTION redact_closed_wallet()`
  yield* sql`CREATE VIEW compute_payment_review AS
    SELECT 'order' AS source, id::text AS reference, coalesce(problem,'creation_overdue') AS reason
      FROM compute_orders WHERE person_id IS NOT NULL AND (problem IS NOT NULL OR
        (session_id IS NULL AND created_at < now() - interval '10 minutes'))
    UNION ALL SELECT 'session',id,problem FROM compute_checkout_sessions WHERE problem IS NOT NULL
    UNION ALL SELECT 'event',event_id,coalesce(problem,'unmatched') FROM compute_receipts
      WHERE problem IS NOT NULL OR (handled_at IS NULL AND received_at < now() - interval '10 minutes')
    UNION ALL SELECT 'reservation',l.id::text,'settlement_overdue' FROM compute_ledger l
      WHERE l.idempotency_key LIKE 'cloud:%' AND l.idempotency_key NOT LIKE '%:closed'
        AND l.created_at < now() - interval '75 minutes' AND NOT EXISTS
          (SELECT 1 FROM compute_ledger c WHERE c.idempotency_key = l.idempotency_key || ':closed')`
})
