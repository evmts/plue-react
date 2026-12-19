import type { Sql } from "./monitor.ts"

// Private operator evidence only. Never expose receipt IDs, subjects, message
// bodies or provider identifiers. The queue total remains authoritative.
export function parkedBatches(sql: Sql) {
  return sql.exec(
    `SELECT m.status, m.attempts, m.started, min(e.at) AS firstAt, max(e.at) AS lastAt,
      count(e.id) AS events,
      CASE WHEN count(distinct e.kind)=1 AND min(e.kind) IN
        ('incident','recovery','inquiry','bug','npm','daily') THEN min(e.kind) ELSE 'other' END AS kind,
      count(*) FILTER (WHERE e.kind IN ('inquiry','bug')) AS humanEvents,
      count(*) FILTER (WHERE e.mirrored=1) AS mirrored,
      count(*) FILTER (WHERE e.kind IN ('incident','recovery')
        AND e.id GLOB 'state:*:' || e.at AND EXISTS (
          SELECT 1 FROM ci_events newer JOIN ci_alert_receipts receipt ON newer.batch=receipt.batch
          WHERE newer.kind IN ('incident','recovery') AND newer.at>e.at
            AND newer.id=substr(e.id,1,length(e.id)-length(e.at)) || newer.at
            AND receipt.state='delivered'
        )) AS supersededByDelivery
     FROM ci_mail m LEFT JOIN ci_events e ON e.batch=m.id
     WHERE m.status IN ('review','rejected','unauthorized')
     GROUP BY m.id ORDER BY firstAt,m.id LIMIT 50`
  ).toArray()
}

// This is a reporting view only. Preserve the original mail states and
// provider evidence even across a rollback. An uncertain send, mixed batch,
// missing probe or new failure keeps the entire batch in active review.
export function mailBacklog(sql: Sql, now: number) {
  const rows = sql.exec<{ status: string; n: number; oldest: number }>(
    `WITH batches AS (
      SELECT m.id, min(e.at) AS oldest,
        CASE WHEN (m.status='rejected' OR (m.status='review' AND m.started=0))
          AND count(e.id)>0 AND max(e.at) < ?
          AND min(CASE WHEN e.mirrored=1 AND e.kind IN ('incident','recovery') AND EXISTS (
            SELECT 1 FROM ci_checks c WHERE c.at BETWEEN ? AND ?
              AND e.id='state:' || c.name || ':' || e.at
              GROUP BY c.name HAVING count(*)>=3 AND min(c.ok)=1 AND max(c.at)=?
          ) THEN 1 ELSE 0 END)=1
        THEN 'historical-' || m.status ELSE m.status END AS state
      FROM ci_mail m LEFT JOIN ci_events e ON e.batch=m.id GROUP BY m.id
    ) SELECT state AS status,count(*) AS n,min(oldest) AS oldest FROM batches GROUP BY state`,
    now - 86400000, now - 5 * 60000, now, now
  ).toArray()
  const active = rows.filter(row => row.status !== "accepted" && !row.status.startsWith("historical-"))
  const dates = active.flatMap(row => row.oldest == null ? [] : [row.oldest])
  return {
    statuses: rows.map(({ status, n }) => ({ status, n })),
    queued: active.reduce((sum, row) => sum + row.n, 0),
    review: active.find(row => row.status === "review")?.n ?? 0,
    oldest: dates.length ? Math.min(...dates) : null
  }
}
