import { DurableObject } from "cloudflare:workers"
import { outcomes, stages, type Stage, type FunnelSummary } from "./funnel.ts"

// SQLite storage only, no background jobs. The Smithers daily workflow owns scheduling.
export class FunnelStore extends DurableObject {
  private readonly sql = this.ctx.storage.sql
  private initializedDay = ""

  private prepare() {
    const today = new Date().toISOString().slice(0, 10)
    const cutoff = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10)
    if (today !== this.initializedDay) {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS ci_funnel (
        day TEXT NOT NULL, visitor TEXT NOT NULL, stage TEXT NOT NULL, events INTEGER NOT NULL,
        PRIMARY KEY (day, stage, visitor)
      ) WITHOUT ROWID`)
      // Keep today and the previous 30 complete UTC days, regardless of report replays.
      this.sql.exec("DELETE FROM ci_funnel WHERE day < ?", cutoff)
      this.initializedDay = today
    }
    return { today, cutoff }
  }

  async record(day: string, visitor: string, stage: Stage) {
    this.prepare()
    if (outcomes.has(stage)) {
      // One voluntary answer per daily visitor. A retried identical answer is idempotent.
      // Both the read and upsert run synchronously in this single SQLite-backed object.
      const previous = this.sql.exec<{ stage: string }>(
        "SELECT stage FROM ci_funnel WHERE day = ? AND visitor = ? AND stage IN (" +
          [...outcomes].map(() => "?").join(", ") + ") LIMIT 1",
        day, visitor, ...outcomes
      ).toArray()[0]
      if (previous) return previous.stage === stage
    }
    this.sql.exec(
      "INSERT INTO ci_funnel (day, visitor, stage, events) VALUES (?, ?, ?, 1) " +
      "ON CONFLICT(day, stage, visitor) DO UPDATE SET events = events + 1",
      day, visitor, stage
    )
    return true
  }

  async summary(day: string): Promise<FunnelSummary> {
    const { today, cutoff } = this.prepare()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(day).toISOString().slice(0, 10) !== day ||
        day < cutoff || day > today) {
      throw new RangeError("Expected a UTC day within the retention period")
    }
    const rows = this.sql.exec<{ stage: Stage | "all", visitors: number, events: number }>(`
      WITH daily AS (SELECT stage, visitor, events FROM ci_funnel WHERE day = ?)
      SELECT stage, count(*) AS visitors, sum(events) AS events FROM daily
        WHERE stage NOT IN ('docs', 'prompt_copy') GROUP BY stage
      UNION ALL SELECT 'all', count(DISTINCT visitor), coalesce(sum(events), 0) FROM daily
      UNION ALL SELECT 'docs', count(DISTINCT visitor), coalesce(sum(events), 0)
        FROM daily WHERE stage IN ('docs', 'quickstart', 'benchmarks', 'predictive')
      UNION ALL SELECT 'prompt_copy', count(DISTINCT visitor), coalesce(sum(events), 0)
        FROM daily WHERE stage IN ('prompt_copy', 'benchmark_copy', 'setup_copy')
    `, day)
    const counts = Object.fromEntries(stages.map(stage => [stage, { visitors: 0, events: 0 }])) as FunnelSummary["stages"]
    let visitors = 0
    for (const row of rows) {
      if (row.stage === "all") visitors = row.visitors
      else counts[row.stage] = { visitors: row.visitors, events: row.events }
    }
    return { visitors, stages: counts }
  }
}
