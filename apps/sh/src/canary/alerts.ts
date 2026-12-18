import type { SqliteCanaryStore } from "./state.ts"
import type {
  AlertDeliveryOutcome,
  AlertSinkConfig,
  CanaryAlertBatch,
  CanaryFetch,
  CanaryReport,
} from "./types.ts"

const ALERT_TIMEOUT_MS = 8_000

const defaultAlertFetch: CanaryFetch = (url, init) => {
  const requestInit: RequestInit = {}
  if (init?.method !== undefined) requestInit.method = init.method
  if (init?.headers !== undefined) requestInit.headers = init.headers
  if (init?.body !== undefined) requestInit.body = init.body
  if (init?.redirect !== undefined) requestInit.redirect = init.redirect
  if (init?.signal !== undefined) requestInit.signal = init.signal
  return fetch(url, requestInit)
}

const cancelQuietly = async (res: { readonly body?: { cancel(): Promise<unknown> } | null | undefined }): Promise<void> => {
  try {
    await res.body?.cancel()
  } catch {
    // Ignore body cancellation failure.
  }
}

/** Formats a concise Slack Incoming Webhook payload for canary transitions. */
export const buildSlackPayload = (batch: CanaryAlertBatch, report: CanaryReport) => {
  const icon = batch.kind === "recovery" ? ":white_check_mark:" : ":rotating_light:"
  const title =
    batch.kind === "recovery"
      ? `Smithers Canary RECOVERED (${report.vantage})`
      : `Smithers Canary ALERT (${report.vantage})`
  const details = batch.transitions
    .slice(0, 12)
    .map((t) => {
      const marker = t.kind === "red_to_green" ? "RECOVERED" : "FAILED"
      const code = t.status === null ? "ERR" : `HTTP ${t.status}`
      return `• *${marker}* \`${t.probeId}\` (${code}, ${t.durationMs}ms): ${t.error ?? "ok"}`
    })
    .join("\n")
  const overflow = batch.transitions.length > 12 ? `\n…and ${batch.transitions.length - 12} more.` : ""
  return {
    text: `${icon} *${title}* — ${report.counts.passed}/${report.counts.total} passing (${report.durationMs}ms)\n${details}${overflow}`,
  }
}

/** Formats a plain-text Telegram message (no web preview, truncated safely under 4096 chars). */
export const buildTelegramText = (batch: CanaryAlertBatch, report: CanaryReport): string => {
  const lines = [
    `${batch.kind === "recovery" ? "RECOVERY" : "ALERT"}: ${report.overall.toUpperCase()} (${report.counts.passed}/${report.counts.total} passing, ${report.durationMs}ms, vantage=${report.vantage})`,
    `At: ${report.startedAt}`,
    "",
    ...batch.transitions.slice(0, 15).map((t) => {
      const tag = t.kind === "red_to_green" ? "[OK]" : "[FAIL]"
      const code = t.status === null ? "ERR" : `HTTP ${t.status}`
      return `${tag} ${t.probeId} (${code}, ${t.durationMs}ms): ${t.error ?? "recovered"}`
    }),
  ]
  if (batch.transitions.length > 15) {
    lines.push(`...and ${batch.transitions.length - 15} more transition(s).`)
  }
  return lines.join("\n").slice(0, 4000)
}

/** Dispatches canary state-transition notifications to configured Webhook, Slack, and Telegram sinks. */
export const dispatchAlerts = async (
  batch: CanaryAlertBatch,
  report: CanaryReport,
  config: AlertSinkConfig,
  fetchImpl: CanaryFetch = defaultAlertFetch,
  acceptedChannels: ReadonlySet<string> = new Set(),
): Promise<ReadonlyArray<AlertDeliveryOutcome>> => {
  const tasks: Array<Promise<AlertDeliveryOutcome>> = []

  if (!acceptedChannels.has("webhook") && config.webhookUrl && config.webhookUrl.trim() !== "") {
    const webhookUrl = config.webhookUrl.trim()
    tasks.push(
      (async (): Promise<AlertDeliveryOutcome> => {
        try {
          const headers: Record<string, string> = {
            "content-type": "application/json; charset=utf-8",
            "x-smithers-canary-event": batch.kind,
            "idempotency-key": batch.alertId,
          }
          if (config.webhookSecret && config.webhookSecret.trim() !== "") {
            headers["authorization"] = `Bearer ${config.webhookSecret.trim()}`
          }
          const res = await fetchImpl(webhookUrl, {
            method: "POST",
            headers,
            body: JSON.stringify({
              alertId: batch.alertId,
              event: batch.kind,
              overall: batch.overall,
              at: report.startedAt,
              vantage: report.vantage,
              counts: batch.counts,
              transitions: batch.transitions,
              summary: batch.summary,
            }),
            redirect: "manual",
            signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
          })
          await cancelQuietly(res)
          const ok = res.status >= 200 && res.status < 300
          return {
            channel: "webhook",
            ok,
            status: res.status,
            ...(ok ? {} : { error: `Webhook returned HTTP ${res.status}` }),
          }
        } catch {
          return {
            channel: "webhook",
            ok: false,
            status: null,
            error: "Notification transport failed [REDACTED]",
          }
        }
      })(),
    )
  }

  if (!acceptedChannels.has("slack") && config.slackWebhookUrl && config.slackWebhookUrl.trim() !== "") {
    const slackUrl = config.slackWebhookUrl.trim()
    tasks.push(
      (async (): Promise<AlertDeliveryOutcome> => {
        try {
          const res = await fetchImpl(slackUrl, {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify(buildSlackPayload(batch, report)),
            redirect: "manual",
            signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
          })
          await cancelQuietly(res)
          const ok = res.status >= 200 && res.status < 300
          return {
            channel: "slack",
            ok,
            status: res.status,
            ...(ok ? {} : { error: `Slack webhook returned HTTP ${res.status}` }),
          }
        } catch {
          return {
            channel: "slack",
            ok: false,
            status: null,
            error: "Notification transport failed [REDACTED]",
          }
        }
      })(),
    )
  }

  if (!acceptedChannels.has("telegram") && config.telegramBotToken && config.telegramBotToken.trim() !== "" && config.telegramChatId && config.telegramChatId.trim() !== "") {
    const token = config.telegramBotToken.trim()
    const chatId = config.telegramChatId.trim()
    const telegramUrl = `https://api.telegram.org/bot${token}/sendMessage`
    tasks.push(
      (async (): Promise<AlertDeliveryOutcome> => {
        try {
          const res = await fetchImpl(telegramUrl, {
            method: "POST",
            headers: { "content-type": "application/json; charset=utf-8" },
            body: JSON.stringify({
              chat_id: chatId,
              text: buildTelegramText(batch, report),
              disable_web_page_preview: true,
            }),
            redirect: "manual",
            signal: AbortSignal.timeout(ALERT_TIMEOUT_MS),
          })
          await cancelQuietly(res)
          const ok = res.status >= 200 && res.status < 300
          return {
            channel: "telegram",
            ok,
            status: res.status,
            ...(ok ? {} : { error: `Telegram Bot API returned HTTP ${res.status}` }),
          }
        } catch {
          return {
            channel: "telegram",
            ok: false,
            status: null,
            error: "Notification transport failed [REDACTED]",
          }
        }
      })(),
    )
  }

  const email = config.email
  if (email && !acceptedChannels.has("email")) {
    tasks.push((async (): Promise<AlertDeliveryOutcome> => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const ok = await Promise.race([
          email(batch),
          new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ALERT_TIMEOUT_MS) }),
        ])
        return { channel: "email", ok: ok === true, status: null }
      } catch {
        return { channel: "email", ok: false, status: null }
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    })())
  }
  return Promise.all(tasks)
}

export function configuredChannels(config: AlertSinkConfig): Array<string> {
  const required: Array<string> = []
  if (config.email) required.push("email")
  if (config.webhookUrl?.trim()) required.push("webhook")
  if (config.slackWebhookUrl?.trim()) required.push("slack")
  if (config.telegramBotToken?.trim() && config.telegramChatId?.trim()) required.push("telegram")
  return required
}

// Preserve incident → recovery order independently on each channel. An outage
// at one destination must not prevent the others from receiving transitions.
export async function drainAlerts(
  store: SqliteCanaryStore,
  at: number,
  config: AlertSinkConfig,
  fetchImpl?: CanaryFetch,
): Promise<ReadonlyArray<AlertDeliveryOutcome>> {
  const deliveries: Array<AlertDeliveryOutcome> = []
  const required = configuredChannels(config)
  const blocked = new Set<string>()
  for (const { batch, report } of store.pendingAlerts()) {
    store.requireChannels(batch.alertId, required)
    const skip = store.acceptedChannels(batch.alertId)
    for (const channel of blocked) skip.add(channel)
    const outcomes = await dispatchAlerts(batch, report, config, fetchImpl, skip)
    for (const outcome of outcomes) if (!outcome.ok) blocked.add(outcome.channel)
    if (blocked.size === 0 || outcomes.length) store.recordDeliveries(batch.alertId, outcomes, at)
    deliveries.push(...outcomes)
  }
  return deliveries
}
