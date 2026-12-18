import { configuredChannels, drainAlerts } from "../src/canary/alerts.ts"
import { runCanarySuite } from "../src/canary/runner.ts"
import { SqliteCanaryStore, type CanarySql } from "../src/canary/state.ts"
import type {
  AlertDeliveryOutcome,
  AlertPolicyConfig,
  AlertSinkConfig,
  CanaryFetch,
  CanaryReport,
  CanaryRunSummary,
} from "../src/canary/types.ts"

export interface CanaryKvBinding {
  get(key: string, type: "json"): Promise<unknown>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
}

export interface CanaryMonitorEnv {
  readonly CANARY_HISTORY?: CanaryKvBinding | undefined
  readonly CANARY_WEBHOOK_URL?: string | undefined
  readonly CANARY_WEBHOOK_SECRET?: string | undefined
  readonly CANARY_SLACK_WEBHOOK_URL?: string | undefined
  readonly CANARY_TELEGRAM_BOT_TOKEN?: string | undefined
  readonly CANARY_TELEGRAM_CHAT_ID?: string | undefined
  readonly CANARY_EMAIL_RECIPIENT_SHA256?: string | undefined
  readonly CI_OBSERVER?: {
    getByName(name: string): {
      canaryMail(notice: { at: number; recipientHash: string; failed: Array<string>; recovered: Array<string> }): Promise<boolean>
    }
  }
  readonly CANARY_ADMIN_TOKEN?: string | undefined
  readonly CANARY_READ_TOKEN?: string | undefined
  readonly CANARY_FAIL_THRESHOLD?: string | undefined
  readonly CANARY_RECOVER_THRESHOLD?: string | undefined
  readonly CANARY_REPEAT_ALERT_AFTER_MS?: string | undefined
  readonly CANARY_MAX_HISTORY_RUNS?: string | undefined
  readonly CANARY_TIMEOUT_MS?: string | undefined
  readonly CANARY_SLA_MS?: string | undefined
  readonly GITHUB_TOKEN?: string | undefined
}

export interface CanaryMonitorStub {
  tick(at: number): Promise<CanaryTickOutcome>
  latestStatus(): Promise<CanaryReport | null>
  history(limit?: number): Promise<{
    readonly pendingAlertCount: number
    readonly configuredChannelCount: number
    readonly runs: ReadonlyArray<CanaryRunSummary>
    readonly alerts: ReadonlyArray<{
      readonly alertId: string
      readonly at: number
      readonly kind: string
      readonly summary: string
      readonly deliveryStatus: string
    }>
  }>
}

export interface CanaryWorkerEnv extends CanaryMonitorEnv {
  readonly CANARY_MONITOR: {
    getByName(name: string): CanaryMonitorStub
  }
}

export interface CanaryTickOutcome {
  readonly duplicate: boolean
  readonly report: CanaryReport | null
  readonly pendingAlertCount?: number
  readonly transitionCount: number
  readonly alertId: string | null
  readonly deliveries: ReadonlyArray<AlertDeliveryOutcome>
}

const parsePositiveInt = (raw: string | undefined): number | undefined => {
  if (!raw) return undefined
  const n = Number(raw)
  return Number.isSafeInteger(n) && n > 0 ? n : undefined
}

const policyFromEnv = (env: CanaryMonitorEnv): Partial<AlertPolicyConfig> => {
  const failThreshold = parsePositiveInt(env.CANARY_FAIL_THRESHOLD)
  const recoverThreshold = parsePositiveInt(env.CANARY_RECOVER_THRESHOLD)
  const repeatAlertAfterMs = parsePositiveInt(env.CANARY_REPEAT_ALERT_AFTER_MS)
  const maxHistoryRuns = parsePositiveInt(env.CANARY_MAX_HISTORY_RUNS)
  return {
    ...(failThreshold !== undefined ? { failThreshold } : {}),
    ...(recoverThreshold !== undefined ? { recoverThreshold } : {}),
    ...(repeatAlertAfterMs !== undefined ? { repeatAlertAfterMs } : {}),
    ...(maxHistoryRuns !== undefined ? { maxHistoryRuns } : {}),
  }
}

const constantTimeTokenEquals = async (presented: string, expected: string): Promise<boolean> => {
  const enc = new TextEncoder()
  const [aBuf, bBuf] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(presented)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ])
  const a = new Uint8Array(aBuf)
  const b = new Uint8Array(bBuf)
  let diff = 0
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  }
  return diff === 0
}

const extractBearer = (request: Request): string | null => {
  const auth = request.headers.get("authorization")
  if (!auth) return null
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
  return match?.[1]?.trim() ?? null
}

const json = (body: unknown, status = 200): Response =>
  Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  })

/** Durable Object core logic (runtime-agnostic for direct Vitest + Miniflare coverage). */
export class CanaryMonitorCore {
  private readonly store: SqliteCanaryStore
  private readonly env: CanaryMonitorEnv
  private readonly fetchImpl: CanaryFetch | undefined
  private readonly perfNow: (() => number) | undefined
  private tail: Promise<void> = Promise.resolve()

  constructor(
    sql: CanarySql,
    env: CanaryMonitorEnv,
    deps?: {
      readonly fetch?: CanaryFetch | undefined
      readonly performanceNow?: (() => number) | undefined
    },
  ) {
    this.store = new SqliteCanaryStore(sql, policyFromEnv(env))
    this.env = env
    this.fetchImpl = deps?.fetch
    this.perfNow = deps?.performanceNow
  }

  tick(at: number): Promise<CanaryTickOutcome> {
    const run = this.tail.then(() => this.runTick(at))
    this.tail = run.then(
      () => {},
      () => {},
    )
    return run
  }

  private async runTick(at: number): Promise<CanaryTickOutcome> {
    if (this.store.isDuplicateTick(at)) {
      return {
        duplicate: true,
        report: this.store.getLatestRun(),
        transitionCount: 0,
        alertId: null,
        deliveries: await this.drainOutbox(at),
        pendingAlertCount: this.store.pendingCount(),
      }
    }

    const timeoutOverrideMs = parsePositiveInt(this.env.CANARY_TIMEOUT_MS)
    const slaOverrideMs = parsePositiveInt(this.env.CANARY_SLA_MS)

    const report = await runCanarySuite({
      vantage: "cloudflare-worker",
      includeTlsProbes: false,
      now: () => at,
      ...(this.perfNow !== undefined ? { performanceNow: this.perfNow } : {}),
      ...(this.fetchImpl !== undefined ? { fetch: this.fetchImpl } : {}),
      ...(timeoutOverrideMs !== undefined ? { timeoutOverrideMs } : {}),
      ...(slaOverrideMs !== undefined ? { slaOverrideMs } : {}),
      ...(this.env.GITHUB_TOKEN !== undefined ? { githubToken: this.env.GITHUB_TOKEN } : {}),
    })

    const recorded = this.store.recordRun(report)
    if (recorded.duplicate) {
      return {
        duplicate: true,
        report: this.store.getLatestRun(),
        transitionCount: 0,
        alertId: null,
        deliveries: await this.drainOutbox(at),
        pendingAlertCount: this.store.pendingCount(),
      }
    }

    const deliveries = await this.drainOutbox(at)

    if (this.env.CANARY_HISTORY) {
      const ttl = 7 * 86_400
      const historyRuns = this.store.listRuns(48)
      await Promise.allSettled([
        this.env.CANARY_HISTORY.put("latest", JSON.stringify(report), { expirationTtl: ttl }),
        this.env.CANARY_HISTORY.put("history", JSON.stringify(historyRuns), { expirationTtl: ttl }),
      ])
    }

    return {
      duplicate: false,
      report,
      pendingAlertCount: this.store.pendingCount(),
      transitionCount: recorded.transitions.length,
      alertId: recorded.alertBatch?.alertId ?? null,
      deliveries,
    }
  }

  private async drainOutbox(at: number): Promise<ReadonlyArray<AlertDeliveryOutcome>> {
    return drainAlerts(this.store, at, this.sinks(), this.fetchImpl)
  }

  private sinks(): AlertSinkConfig {
    const observer = this.env.CI_OBSERVER
    const recipientHash = this.env.CANARY_EMAIL_RECIPIENT_SHA256
    return {
      email: observer && recipientHash && /^[a-f0-9]{64}$/.test(recipientHash)
        ? batch => observer.getByName("ci-observe").canaryMail({
          at: batch.at,
          recipientHash,
          failed: batch.transitions.filter(t => t.kind !== "red_to_green").map(t => t.probeId),
          recovered: batch.transitions.filter(t => t.kind === "red_to_green").map(t => t.probeId),
        })
        : undefined,
      webhookUrl: this.env.CANARY_WEBHOOK_URL,
      webhookSecret: this.env.CANARY_WEBHOOK_SECRET,
      slackWebhookUrl: this.env.CANARY_SLACK_WEBHOOK_URL,
      telegramBotToken: this.env.CANARY_TELEGRAM_BOT_TOKEN,
      telegramChatId: this.env.CANARY_TELEGRAM_CHAT_ID,
    }
  }

  async latestStatus(): Promise<CanaryReport | null> {
    return this.store.getLatestRun()
  }

  async history(limit = 50): Promise<{
    readonly pendingAlertCount: number
    readonly configuredChannelCount: number
    readonly runs: ReadonlyArray<CanaryRunSummary>
    readonly alerts: ReadonlyArray<{
      readonly alertId: string
      readonly at: number
      readonly kind: string
      readonly summary: string
      readonly deliveryStatus: string
    }>
  }> {
    return {
      pendingAlertCount: this.store.pendingCount(),
      configuredChannelCount: configuredChannels(this.sinks()).length,
      runs: this.store.listRuns(limit),
      alerts: this.store.listAlerts(limit),
    }
  }
}

/** Handles HTTP requests for `/healthz`, `/status`, `/history`, and admin-gated `/run`. */
export const handleCanaryFetch = async (request: Request, env: CanaryWorkerEnv): Promise<Response> => {
  const url = new URL(request.url)
  const path = url.pathname
  const method = request.method.toUpperCase()

  if (path === "/healthz" && (method === "GET" || method === "HEAD")) {
    const latest = await env.CANARY_MONITOR.getByName("smithers-canary").latestStatus()
    const age = latest ? Date.now() - latest.timestampMs : NaN
    const status = Number.isSafeInteger(latest?.timestampMs) && age >= 0 && age < 7 * 60_000 ? 200 : 503
    const body = { ok: status === 200, service: "smithers-canary", schedule: "*/5 * * * *" }
    return method === "HEAD"
      ? new Response(null, { status, headers: { "cache-control": "no-store" } })
      : json(body, status)
  }

  if ((path === "/status" || path === "/api/canary/status") && method === "GET") {
    if (env.CANARY_READ_TOKEN) {
      const token = extractBearer(request)
      if (!token || !(await constantTimeTokenEquals(token, env.CANARY_READ_TOKEN))) {
        return json({ error: "unauthorized" }, 401)
      }
    }
    const stub = env.CANARY_MONITOR.getByName("smithers-canary")
    const latest = (await stub.latestStatus()) ?? ((await env.CANARY_HISTORY?.get("latest", "json")) as CanaryReport | null) ?? null
    if (!latest) {
      return json({ overall: "unknown", report: null }, 200)
    }
    const age = Date.now() - latest.timestampMs
    const fresh = Number.isSafeInteger(latest?.timestampMs) && age >= 0 && age < 7 * 60_000
    return json({ overall: fresh ? latest.overall : "unknown", evidence: fresh ? "current" : "expired", report: latest }, 200)
  }

  if ((path === "/history" || path === "/api/canary/history") && method === "GET") {
    if (env.CANARY_READ_TOKEN) {
      const token = extractBearer(request)
      if (!token || !(await constantTimeTokenEquals(token, env.CANARY_READ_TOKEN))) {
        return json({ error: "unauthorized" }, 401)
      }
    }
    const limitParam = Number(url.searchParams.get("limit") ?? 50)
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(200, Math.floor(limitParam)) : 50
    const data = await env.CANARY_MONITOR.getByName("smithers-canary").history(limit)
    return json(data, 200)
  }

  if ((path === "/run" || path === "/api/canary/run") && method === "POST") {
    if (!env.CANARY_ADMIN_TOKEN || env.CANARY_ADMIN_TOKEN.trim() === "") {
      return json({ error: "admin_token_unconfigured" }, 503)
    }
    const token = extractBearer(request)
    if (!token || !(await constantTimeTokenEquals(token, env.CANARY_ADMIN_TOKEN))) {
      return json({ error: "unauthorized" }, 401)
    }
    const outcome = await env.CANARY_MONITOR.getByName("smithers-canary").tick(Date.now())
    return json(outcome, 200)
  }

  return json({ error: "not_found" }, 404)
}

/** Handles Cloudflare `scheduled()` cron invocations on the every-5-minute schedule. */
export const handleCanaryScheduled = async (
  controller: { readonly scheduledTime: number },
  env: CanaryWorkerEnv,
): Promise<CanaryTickOutcome> => {
  const outcome = await env.CANARY_MONITOR.getByName("smithers-canary").tick(controller.scheduledTime)
  console.info(
    JSON.stringify({
      event: "canary.scheduled.tick",
      at: controller.scheduledTime,
      duplicate: outcome.duplicate,
      overall: outcome.report?.overall ?? null,
      passed: outcome.report?.counts.passed ?? null,
      total: outcome.report?.counts.total ?? null,
      transitions: outcome.transitionCount,
      pending: outcome.pendingAlertCount ?? null,
      deliveries: outcome.deliveries.map(({ channel, ok, status }) => ({ channel, ok, status })),
      alertId: outcome.alertId,
    }),
  )
  return outcome
}
