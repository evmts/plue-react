import type {
  AlertDeliveryOutcome,
  AlertPolicyConfig,
  CanaryAlertBatch,
  CanaryReport,
  CanaryRunSummary,
  ProbeAlertState,
  ProbeAlertStatus,
  ProbeResult,
  ProbeStateTransition,
} from "./types.ts"

export const DEFAULT_ALERT_POLICY: AlertPolicyConfig = {
  failThreshold: 2,
  recoverThreshold: 1,
  repeatAlertAfterMs: 0,
  maxHistoryRuns: 2016,
}

export interface SqlCursor {
  toArray(): Array<Record<string, unknown>>
}

export interface CanarySql {
  exec(query: string, ...args: Array<unknown>): SqlCursor
  transactionSync?<T>(body: () => T): T
}

export interface CanaryStateSnapshot {
  readonly lastTickAt: number
  readonly probes: Readonly<Record<string, ProbeAlertState>>
}

const defaultProbeState = (probeId: string, nowMs: number): ProbeAlertState => ({
  probeId,
  status: "healthy",
  consecutiveFailures: 0,
  consecutiveSuccesses: 0,
  lastAlertedState: "healthy",
  lastAlertedAt: 0,
  lastChangedAt: nowMs,
  lastError: null,
})

const buildBatchSummary = (
  kind: CanaryAlertBatch["kind"],
  transitions: ReadonlyArray<ProbeStateTransition>,
  report: CanaryReport,
): string => {
  const header =
    kind === "degraded"
      ? `Smithers Canary ALERT (${report.vantage}): ${transitions.length} probe(s) transitioned GREEN -> RED`
      : kind === "recovery"
        ? `Smithers Canary RECOVERY (${report.vantage}): ${transitions.length} probe(s) transitioned RED -> GREEN`
        : `Smithers Canary UPDATE (${report.vantage}): ${transitions.length} probe state transition(s)`
  const lines = [
    `${header} [${report.counts.passed}/${report.counts.total} passing, ${report.durationMs}ms]`,
  ]
  for (const t of transitions) {
    const tag = t.kind === "red_to_green" ? "RECOVERED" : t.kind === "repeat_red" ? "STILL RED" : "FAILED"
    const http = t.status === null ? "-" : `HTTP ${t.status}`
    const detail = t.kind === "red_to_green" ? `ok in ${t.durationMs}ms` : (t.error ?? "probe failed")
    lines.push(`- ${tag} [${t.probeId}] (${http}, ${t.durationMs}ms): ${detail}`)
  }
  return lines.join("\n")
}

/** Pure state-transition evaluator with anti-flap thresholds and repeat deduplication. */
export const evaluateTransitions = (
  previousStates: ReadonlyMap<string, ProbeAlertState>,
  report: CanaryReport,
  policy: Partial<AlertPolicyConfig> = {},
): {
  readonly nextStates: ReadonlyMap<string, ProbeAlertState>
  readonly transitions: ReadonlyArray<ProbeStateTransition>
  readonly alertBatch: CanaryAlertBatch | null
} => {
  const cfg: AlertPolicyConfig = { ...DEFAULT_ALERT_POLICY, ...policy }
  const failThreshold = Math.max(1, cfg.failThreshold)
  const recoverThreshold = Math.max(1, cfg.recoverThreshold)
  const nextStates = new Map<string, ProbeAlertState>(previousStates)
  const transitions: Array<ProbeStateTransition> = []
  const nowMs = report.timestampMs

  const stepProbe = (probe: ProbeResult): void => {
    const prev = previousStates.get(probe.id) ?? defaultProbeState(probe.id, nowMs)

    if (!probe.ok) {
      const consecutiveFailures = prev.consecutiveFailures + 1
      const consecutiveSuccesses = 0
      const reachedFailing = consecutiveFailures >= failThreshold
      const nextStatus: ProbeAlertStatus = reachedFailing ? "failing" : "suspect"
      let lastAlertedState = prev.lastAlertedState
      let lastAlertedAt = prev.lastAlertedAt
      const lastChangedAt = nextStatus !== prev.status ? nowMs : prev.lastChangedAt

      if (reachedFailing) {
        if (prev.lastAlertedState !== "failing") {
          lastAlertedState = "failing"
          lastAlertedAt = nowMs
          transitions.push({
            probeId: probe.id,
            probeName: probe.name,
            group: probe.group,
            url: probe.url,
            kind: "green_to_red",
            previousStatus: prev.status,
            nextStatus,
            consecutiveFailures,
            durationMs: probe.durationMs,
            status: probe.status,
            error: probe.error ?? probe.failureKind ?? "probe failed",
          })
        } else if (cfg.repeatAlertAfterMs > 0 && nowMs - prev.lastAlertedAt >= cfg.repeatAlertAfterMs) {
          lastAlertedAt = nowMs
          transitions.push({
            probeId: probe.id,
            probeName: probe.name,
            group: probe.group,
            url: probe.url,
            kind: "repeat_red",
            previousStatus: prev.status,
            nextStatus,
            consecutiveFailures,
            durationMs: probe.durationMs,
            status: probe.status,
            error: probe.error ?? probe.failureKind ?? "probe still failing",
          })
        }
      }

      nextStates.set(probe.id, {
        probeId: probe.id,
        status: nextStatus,
        consecutiveFailures,
        consecutiveSuccesses,
        lastAlertedState,
        lastAlertedAt,
        lastChangedAt,
        lastError: probe.error ?? probe.failureKind ?? "probe failed",
      })
      return
    }

    const consecutiveFailures = 0
    const consecutiveSuccesses = prev.consecutiveSuccesses + 1
    let nextStatus: ProbeAlertStatus = "healthy"
    let lastAlertedState = prev.lastAlertedState
    let lastAlertedAt = prev.lastAlertedAt

    if (prev.lastAlertedState === "failing") {
      if (consecutiveSuccesses >= recoverThreshold) {
        nextStatus = "healthy"
        lastAlertedState = "healthy"
        lastAlertedAt = nowMs
        transitions.push({
          probeId: probe.id,
          probeName: probe.name,
          group: probe.group,
          url: probe.url,
          kind: "red_to_green",
          previousStatus: prev.status,
          nextStatus,
          consecutiveFailures: 0,
          durationMs: probe.durationMs,
          status: probe.status,
          error: null,
        })
      } else {
        nextStatus = "failing"
      }
    }

    const lastChangedAt = nextStatus !== prev.status ? nowMs : prev.lastChangedAt
    nextStates.set(probe.id, {
      probeId: probe.id,
      status: nextStatus,
      consecutiveFailures,
      consecutiveSuccesses,
      lastAlertedState,
      lastAlertedAt,
      lastChangedAt,
      lastError: null,
    })
  }

  for (const probe of report.probes) {
    stepProbe(probe)
  }

  if (transitions.length === 0) {
    return { nextStates, transitions, alertBatch: null }
  }

  const hasRed = transitions.some((t) => t.kind === "green_to_red" || t.kind === "repeat_red")
  const hasGreen = transitions.some((t) => t.kind === "red_to_green")
  const batchKind: CanaryAlertBatch["kind"] = hasRed && hasGreen ? "mixed" : hasRed ? "degraded" : "recovery"

  return {
    nextStates,
    transitions,
    alertBatch: {
      alertId: `canary-alert-${nowMs}-${transitions.map((t) => `${t.probeId}:${t.kind}`).join(",").slice(0, 64)}`,
      at: nowMs,
      vantage: report.vantage,
      overall: report.overall,
      kind: batchKind,
      transitions,
      summary: buildBatchSummary(batchKind, transitions, report),
      counts: report.counts,
    },
  }
}

/** SQLite-backed store compatible with Cloudflare Durable Object `ctx.storage.sql` and Node `DatabaseSync`. */
export class SqliteCanaryStore {
  private readonly sql: CanarySql
  private readonly policy: AlertPolicyConfig

  constructor(sql: CanarySql, policy: Partial<AlertPolicyConfig> = {}) {
    this.sql = sql
    this.policy = { ...DEFAULT_ALERT_POLICY, ...policy }
    this.init()
  }

  private init(): void {
    this.sql.exec(`CREATE TABLE IF NOT EXISTS canary_meta (
      k TEXT PRIMARY KEY,
      v TEXT NOT NULL
    )`)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS canary_runs (
      run_id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      vantage TEXT NOT NULL,
      overall TEXT NOT NULL,
      total INTEGER NOT NULL,
      passed INTEGER NOT NULL,
      failed INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL,
      report_json TEXT NOT NULL
    )`)
    this.sql.exec("CREATE INDEX IF NOT EXISTS canary_runs_at ON canary_runs(at DESC)")
    this.sql.exec(`CREATE TABLE IF NOT EXISTS canary_probe_state (
      probe_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      consecutive_failures INTEGER NOT NULL,
      consecutive_successes INTEGER NOT NULL,
      last_alerted_state TEXT NOT NULL,
      last_alerted_at INTEGER NOT NULL,
      last_changed_at INTEGER NOT NULL,
      last_error TEXT
    )`)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS canary_alerts (
      alert_id TEXT PRIMARY KEY,
      at INTEGER NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      delivery_status TEXT NOT NULL
    )`)
    this.sql.exec(`CREATE TABLE IF NOT EXISTS canary_delivery (
      alert_id TEXT NOT NULL, channel TEXT NOT NULL, accepted INTEGER NOT NULL,
      attempts INTEGER NOT NULL, attempted_at INTEGER NOT NULL, status INTEGER,
      PRIMARY KEY (alert_id, channel)
    )`)
    this.sql.exec("CREATE INDEX IF NOT EXISTS canary_alerts_at ON canary_alerts(at DESC)")
    // Legacy aggregate success already means every configured channel accepted.
    this.sql.exec("UPDATE canary_alerts SET delivery_status = 'accepted' WHERE delivery_status = 'delivered'")
  }

  getLastTickAt(): number {
    const row = this.sql.exec("SELECT v FROM canary_meta WHERE k = ?", "last_tick_at").toArray()[0]
    const raw = row?.["v"]
    const num = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : 0
    return Number.isFinite(num) ? num : 0
  }

  isDuplicateTick(at: number): boolean {
    return at <= this.getLastTickAt()
  }

  readProbeStates(): Map<string, ProbeAlertState> {
    const rows = this.sql.exec("SELECT * FROM canary_probe_state").toArray()
    const map = new Map<string, ProbeAlertState>()
    for (const row of rows) {
      const probeId = String(row["probe_id"])
      const rawStatus = String(row["status"])
      const status: ProbeAlertStatus =
        rawStatus === "failing" || rawStatus === "suspect" ? rawStatus : "healthy"
      const rawAlerted = String(row["last_alerted_state"])
      const lastAlertedState = rawAlerted === "failing" ? "failing" : "healthy"
      map.set(probeId, {
        probeId,
        status,
        consecutiveFailures: Number(row["consecutive_failures"] ?? 0),
        consecutiveSuccesses: Number(row["consecutive_successes"] ?? 0),
        lastAlertedState,
        lastAlertedAt: Number(row["last_alerted_at"] ?? 0),
        lastChangedAt: Number(row["last_changed_at"] ?? 0),
        lastError: typeof row["last_error"] === "string" ? row["last_error"] : null,
      })
    }
    return map
  }

  recordRun(report: CanaryReport): {
    readonly duplicate: boolean
    readonly transitions: ReadonlyArray<ProbeStateTransition>
    readonly alertBatch: CanaryAlertBatch | null
  } {
    if (this.sql.transactionSync) return this.sql.transactionSync(() => this.recordRunInner(report))
    return this.recordRunInner(report)
  }

  private recordRunInner(report: CanaryReport) {
    if (this.isDuplicateTick(report.timestampMs)) {
      return { duplicate: true, transitions: [], alertBatch: null }
    }

    const previousStates = this.readProbeStates()
    const evaluated = evaluateTransitions(previousStates, report, this.policy)

    this.sql.exec("INSERT OR REPLACE INTO canary_meta (k, v) VALUES (?, ?)", "last_tick_at", String(report.timestampMs))
    this.sql.exec(
      `INSERT OR REPLACE INTO canary_runs (run_id, at, vantage, overall, total, passed, failed, duration_ms, report_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      report.runId,
      report.timestampMs,
      report.vantage,
      report.overall,
      report.counts.total,
      report.counts.passed,
      report.counts.failed,
      report.durationMs,
      JSON.stringify(report),
    )

    for (const state of evaluated.nextStates.values()) {
      this.sql.exec(
        `INSERT OR REPLACE INTO canary_probe_state
         (probe_id, status, consecutive_failures, consecutive_successes, last_alerted_state, last_alerted_at, last_changed_at, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        state.probeId,
        state.status,
        state.consecutiveFailures,
        state.consecutiveSuccesses,
        state.lastAlertedState,
        state.lastAlertedAt,
        state.lastChangedAt,
        state.lastError ?? "",
      )
    }

    if (evaluated.alertBatch) {
      this.sql.exec("INSERT OR REPLACE INTO canary_meta (k, v) VALUES (?, ?)", `alert-report:${evaluated.alertBatch.alertId}`, JSON.stringify(report))
      this.sql.exec(
        `INSERT OR IGNORE INTO canary_alerts (alert_id, at, kind, summary, payload_json, delivery_status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        evaluated.alertBatch.alertId,
        evaluated.alertBatch.at,
        evaluated.alertBatch.kind,
        evaluated.alertBatch.summary,
        JSON.stringify(evaluated.alertBatch),
        "pending",
      )
    }

    const maxRuns = Math.max(1, this.policy.maxHistoryRuns)
    this.sql.exec(
      `DELETE FROM canary_runs WHERE run_id NOT IN (
         SELECT run_id FROM canary_runs ORDER BY at DESC LIMIT ?
       )`,
      maxRuns,
    )
    this.sql.exec(
      `DELETE FROM canary_alerts WHERE delivery_status = 'accepted' AND alert_id NOT IN (
         SELECT alert_id FROM canary_alerts ORDER BY at DESC LIMIT ?
       )`,
      maxRuns,
    )

    this.sql.exec("DELETE FROM canary_delivery WHERE alert_id NOT IN (SELECT alert_id FROM canary_alerts)")
    return {
      duplicate: false,
      transitions: evaluated.transitions,
      alertBatch: evaluated.alertBatch,
    }
  }

  pendingCount(): number {
    return Number(this.sql.exec("SELECT count(*) AS n FROM canary_alerts WHERE delivery_status != 'accepted'").toArray()[0]?.["n"] ?? 0)
  }

  pendingAlerts(): Array<{ batch: CanaryAlertBatch; report: CanaryReport }> {
    return this.sql.exec("SELECT payload_json FROM canary_alerts WHERE delivery_status != 'accepted' ORDER BY at ASC LIMIT 8").toArray().flatMap((row) => {
      const batch = JSON.parse(String(row["payload_json"])) as CanaryAlertBatch
      const run = this.sql.exec("SELECT report_json FROM canary_runs WHERE at = ? LIMIT 1", batch.at).toArray()[0]
      // Retain the original report with each outbox row, independent of history pruning.
      const saved = this.sql.exec("SELECT v FROM canary_meta WHERE k = ?", `alert-report:${batch.alertId}`).toArray()[0]
      const raw = saved?.["v"] ?? run?.["report_json"]
      return typeof raw === "string" ? [{ batch, report: JSON.parse(raw) as CanaryReport }] : []
    })
  }

  requireChannels(alertId: string, channels: ReadonlyArray<string>): void {
    for (const channel of channels) {
      this.sql.exec(`INSERT OR IGNORE INTO canary_delivery
        (alert_id, channel, accepted, attempts, attempted_at, status) VALUES (?, ?, 0, 0, 0, NULL)`, alertId, channel)
    }
  }

  acceptedChannels(alertId: string): Set<string> {
    return new Set(this.sql.exec("SELECT channel FROM canary_delivery WHERE alert_id = ? AND accepted = 1", alertId).toArray().map((row) => String(row["channel"])))
  }

  recordDeliveries(alertId: string, outcomes: ReadonlyArray<AlertDeliveryOutcome>, at: number): void {
    for (const outcome of outcomes) {
      this.sql.exec(`INSERT INTO canary_delivery (alert_id, channel, accepted, attempts, attempted_at, status)
        VALUES (?, ?, ?, 1, ?, ?) ON CONFLICT(alert_id, channel) DO UPDATE SET
        accepted = excluded.accepted, attempts = attempts + 1, attempted_at = excluded.attempted_at, status = excluded.status`,
        alertId, outcome.channel, Number(outcome.ok), at, outcome.status)
    }
    // Dropping a failing destination from configuration is not delivery.
    const failed = this.sql.exec("SELECT 1 FROM canary_delivery WHERE alert_id = ? AND accepted = 0 LIMIT 1", alertId).toArray()
    const accepted = outcomes.length > 0 && failed.length === 0
    this.markAlertDelivery(alertId, outcomes.length === 0 ? "unconfigured" : accepted ? "accepted" : "pending")
    if (accepted) this.sql.exec("DELETE FROM canary_meta WHERE k = ?", `alert-report:${alertId}`)
  }

  markAlertDelivery(alertId: string, status: string): void {
    this.sql.exec("UPDATE canary_alerts SET delivery_status = ? WHERE alert_id = ?", status, alertId)
  }

  getLatestRun(): CanaryReport | null {
    const row = this.sql.exec("SELECT report_json FROM canary_runs ORDER BY at DESC LIMIT 1").toArray()[0]
    const raw = row?.["report_json"]
    if (typeof raw !== "string") return null
    try {
      return JSON.parse(raw) as CanaryReport
    } catch {
      return null
    }
  }

  listRuns(limit = 50): Array<CanaryRunSummary> {
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)))
    const rows = this.sql
      .exec(
        "SELECT run_id, at, vantage, overall, total, passed, failed, duration_ms FROM canary_runs ORDER BY at DESC LIMIT ?",
        bounded,
      )
      .toArray()
    return rows.map((row) => ({
      runId: String(row["run_id"]),
      at: Number(row["at"]),
      vantage: String(row["vantage"]),
      overall: String(row["overall"]) === "green" ? "green" : "red",
      total: Number(row["total"]),
      passed: Number(row["passed"]),
      failed: Number(row["failed"]),
      durationMs: Number(row["duration_ms"]),
    }))
  }

  listAlerts(limit = 50): Array<{
    readonly alertId: string
    readonly at: number
    readonly kind: string
    readonly summary: string
    readonly deliveryStatus: string
  }> {
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)))
    const rows = this.sql
      .exec("SELECT alert_id, at, kind, summary, delivery_status FROM canary_alerts ORDER BY at DESC LIMIT ?", bounded)
      .toArray()
    return rows.map((row) => ({
      alertId: String(row["alert_id"]),
      at: Number(row["at"]),
      kind: String(row["kind"]),
      summary: String(row["summary"]),
      deliveryStatus: String(row["delivery_status"]),
    }))
  }
}
