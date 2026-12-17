import { Effect } from "effect"
import { SqlClient } from "effect/sql"

// Private delivery state. The public run already holds the event, ref and SHA.
// Save only the remaining fields needed to reconstruct the original start
// across a lost acknowledgement or a concurrent push and PR for one SHA.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  yield* sql`
    CREATE TABLE hosted_ci_pending (
      execution text PRIMARY KEY CHECK (execution ~ '^hosted:ci:[a-f0-9]{64}$'),
      repository text NOT NULL,
      installation_id bigint NOT NULL CHECK (installation_id > 0),
      digest text NOT NULL CHECK (digest ~ '^[a-f0-9]{64}$'),
      delivered boolean NOT NULL DEFAULT false,
      claimed_by text,
      claimed_until timestamptz,
      CHECK ((claimed_by IS NULL) = (claimed_until IS NULL))
    )`
  yield* sql`CREATE INDEX hosted_ci_installation ON hosted_ci_pending (installation_id)`
})
