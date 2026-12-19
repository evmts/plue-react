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
