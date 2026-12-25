import assert from "node:assert/strict"
import type { DatabaseSync } from "node:sqlite"

// Read the owner from the immutable decision, not from the run after settlement.
// Retain orphan entries: a missing state row cannot prove observer cleanup.
export const releases = (db: DatabaseSync) =>
  db.prepare(`
    SELECT e.event_id, e.run_id, json_extract(r.state_json, '$.flowName') AS flow,
           json_extract(e.payload_json, '$.owner.pid') AS pid,
           json_extract(e.payload_json, '$.cause.kind') AS cause
    FROM flows_journal_events e LEFT JOIN flows_runs r ON r.run_id = e.run_id
    WHERE e.event_type = 'flows.engine.run-decision'
      AND json_extract(e.payload_json, '$.decision') = 'interrupt-released'
    ORDER BY e.run_id, e.seq
  `).all()

// The observer closes before the owner stalls. It may release its own
// discovery work, but cannot excuse a lost lease, defect or scenario release.
export const observerCleanup = (db: DatabaseSync, observerPid: number, runId: string, workerId: string) => {
  const before = releases(db)
  for (const row of before) {
    assert.ok(
      row.run_id !== runId && row.run_id !== workerId && row.pid === observerPid &&
        row.cause === "interrupted" && typeof row.flow === "string" &&
        (row.flow === "smithers/health/Discovery" || row.flow.startsWith("smithers/health/Discovery/")),
      `Unexpected release before owner stall: ${JSON.stringify(row)}`
    )
  }
  return before
}
