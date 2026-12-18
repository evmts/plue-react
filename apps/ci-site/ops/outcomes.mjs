// Read reviewed private JSONL exports. Store bounded categories and keyed digests only.
// An observed rate describes the records imported, never completeness of log ingestion.
import { createHmac, randomBytes } from "node:crypto"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { DatabaseSync } from "node:sqlite"

const hour = 3600000
const retention = 7 * 24 * hour
const stages = ["site", "sh_api", "sh_hub", "cloud_http"]
const cloud = ["wallet_hold", "wallet_settlement", "stop", "agent_ci", "ci_view_start", "ci_view_finish", "ci_learning", "gift_check"]
const categories = ["success", "policy", "quota", "pending", "interrupted", "customer_failure", "infrastructure", "optional_failure", "unknown"]
const http = ["success", "policy", "quota", "invalid_request", "upgraded", "infrastructure", "transport_failure"]
const validKey = value => typeof value === "string" && value.length > 0 && value.length <= 1024
const bounded = (value, choices) => choices.includes(value) ? value : "unknown"

function dimensions(row) {
  const { stage, event, category, annotations: fields } = row
  if (stages.includes(stage) && event === stage + ".request_outcome") {
    const { status } = row
    if (!Number.isInteger(status) || status < 100 || status > 599) return null
    return [stage, bounded(category, http), null, status]
  }
  if (event === "site.stream_outcome" && stage === "site")
    return ["stream", bounded(category, ["success", "interrupted", "infrastructure"])]
  if (event === "cloud.outcome" && cloud.includes(stage)) {
    if (!Number.isSafeInteger(row.ageMs) || row.ageMs < 0) return null
    return [stage, bounded(category, categories), null, null, row.ageMs]
  }
  const { run, state, outcome, call } = fields ?? {}
  switch (row.message) {
    case "ci.start":
      return ["admission", bounded(outcome, ["started", "not_started", "limited", "existing", "not_allowed"])]
    case "ci.job.call":
      if (call === "checkout") return ["checkout", bounded(outcome, ["exact", "refused"])]
      if (call === "step") return ["step", bounded(outcome, ["passed", "failed"])]
      break
    case "ci.repo_flow.plan":
      if (validKey(run)) return ["plan", bounded(outcome, ["planned", "unreadable", "not_found", "invalid_plan", "machine"]), run]
      break
    case "ci.repo_flow.status":
      if (!validKey(run)) break
      if (state === "pending") return ["pending_status", bounded(outcome, ["sent", "dropped"]), run]
      if (state === "success" || state === "failure")
        return ["publication", bounded(outcome, ["sent", "refused"]), run, null, null, state]
  }
  return null
}

export function outcomes(db, now = Date.now()) {
  db.exec(`
    PRAGMA busy_timeout=5000;
    CREATE TABLE IF NOT EXISTS salt (id INTEGER PRIMARY KEY, value BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS records (
      id BLOB PRIMARY KEY, at INTEGER NOT NULL, stage TEXT NOT NULL, category TEXT NOT NULL,
      execution BLOB, status INTEGER, age INTEGER, verdict TEXT
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS by_time ON records(at);
    CREATE INDEX IF NOT EXISTS by_execution ON records(execution,stage) WHERE execution IS NOT NULL;
  `)
  db.prepare("INSERT OR IGNORE INTO salt VALUES (1,?)").run(randomBytes(32))
  const key = db.prepare("SELECT value FROM salt WHERE id=1").get().value
  const digest = (kind, value) => createHmac("sha256", key).update(kind).update(value).digest()
  db.prepare("DELETE FROM records WHERE at < ?").run(now - retention)
  const insert = db.prepare("INSERT OR IGNORE INTO records VALUES(?,?,?,?,?,?,?,?)")
  function add(row) {
    if (!row || typeof row !== "object") return "skipped"
    const fields = dimensions(row)
    const id = row.$metadata?.id ?? row.id
    const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : row.timestamp
    if (!fields || !validKey(id) || !Number.isSafeInteger(at) || at < now - retention || at > now) return "skipped"
    const [stage, category, run, status = null, age = null, verdict = null] = fields
    return insert.run(digest("event:", id), at, stage, category, run ? digest("run:", run) : null,
      status, age, verdict).changes ? "added" : "duplicate"
  }
  function summary() {
    const start = now - hour
    const byStage = Object.fromEntries([...stages, "stream", ...cloud, "admission", "checkout", "step",
      "plan", "pending_status", "publication"].map(stage => [stage, null]))
    for (const row of db.prepare(`
      SELECT stage, category, count(*) AS n, max(age) AS oldestMs,
        sum(CASE WHEN status >= 500 THEN 1 ELSE 0 END) AS http5xx
      FROM records WHERE at BETWEEN ? AND ? GROUP BY stage,category ORDER BY stage, category
    `).all(start, now)) {
      const stage = byStage[row.stage] ??= { observed: 0, categories: {} }
      stage.observed += row.n
      stage.categories[row.category] = { count: row.n }
      if (row.oldestMs !== null) stage.categories[row.category].maxObservedAgeMs = row.oldestMs
      if (stages.includes(row.stage)) stage.http5xx = (stage.http5xx ?? 0) + row.http5xx
    }
    for (const stage of Object.values(byStage)) if (stage) {
      for (const bucket of Object.values(stage.categories)) bucket.share = bucket.count / stage.observed
      if (stage.http5xx !== undefined) stage.http5xxRate = stage.http5xx / stage.observed
    }
    // Include refusals. A final failure sent to GitHub is a successful publication.
    // A run with no final record may still be executing or have missing logs.
    const cohort = db.prepare(`
      WITH plans AS (
        SELECT execution, min(at) AS firstSeen FROM records WHERE stage='plan' AND at<=?
        GROUP BY execution HAVING min(at)>=?
      ), terminal AS (
        SELECT p.execution,p.firstSeen, count(DISTINCT r.verdict) AS verdicts,
          max(r.verdict) AS verdict, coalesce(max(r.category='sent'),0) AS sent, coalesce(max(r.category='refused'),0) AS refused
        FROM plans p LEFT JOIN records r ON r.execution=p.execution AND r.stage='publication' AND r.at BETWEEN p.firstSeen AND ?
        GROUP BY p.execution
      )
      SELECT count(*) AS executions, sum(sent=1) AS published, sum(sent=0 AND refused=1) AS refused,
        sum(verdicts=0) AS noFinalEvidence, sum(verdicts>1) AS conflicting,
        sum(verdicts=1 AND verdict='success') AS succeeded, sum(verdicts=1 AND verdict='failure') AS failed,
        ? - min(CASE WHEN verdicts=0 THEN firstSeen END) AS oldestUnresolvedMs
      FROM terminal
    `).get(now, start, now, now)
    if (cohort.executions) cohort.publicationRate = cohort.published / cohort.executions
    return { from: start, through: now, byStage, plannedRuns: cohort.executions ? cohort : null }
  }
  return { add, summary }
}

if (import.meta.main) {
  process.umask(0o077)
  const dir = join(homedir(), ".smithers", "ci-health")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(dir, "outcomes.sqlite"))
  try {
    const store = outcomes(db)
    const imported = { added: 0, duplicate: 0, skipped: 0 }
    if (process.argv[2] === "--ingest") {
      db.exec("BEGIN IMMEDIATE")
      for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
        let row
        try { row = JSON.parse(line) } catch { imported.skipped++; continue }
        imported[store.add(row)]++
      }
      db.exec("COMMIT")
    } else if (process.argv.length !== 2) throw Error("Usage: node outcomes.mjs [--ingest]")
    const result = store.summary()
    console.log(JSON.stringify({ imported, ...result }))
    if (imported.skipped || !Object.values(result.byStage).some(Boolean)) process.exitCode = 2
  } finally { db.close() }
}
