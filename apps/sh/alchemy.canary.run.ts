/**
 * Alchemy stack for the Always-On 5-Minute Smithers Canary Worker (`smithers-canary`).
 *
 * Schedules `worker/CanaryWorker.ts` on `every 5 minutes via Cloudflare Cron Triggers,
 * backed by the SQLite `CanaryMonitor` Durable Object and `CANARY_HISTORY` KV namespace.
 * Never uses Wrangler; plan/deploy exclusively through Alchemy.
 *
 * Plan:   pnpm -C apps/sh run canary:plan
 * Deploy: pnpm -C apps/sh run canary:deploy
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Config, Effect, Layer, Option } from "effect"

export const CANARY_CRON_SCHEDULE = "*/5 * * * *"

export interface CanaryDeploymentOptions {
  readonly emailRecipientHash?: Option.Option<unknown>
  readonly workerName: string
  readonly historyNamespaceTitle: string
  readonly failThreshold: string
  readonly recoverThreshold: string
  readonly repeatAlertAfterMs: string
  readonly webhookUrl: Option.Option<unknown>
  readonly webhookSecret: Option.Option<unknown>
  readonly slackWebhookUrl: Option.Option<unknown>
  readonly telegramBotToken: Option.Option<unknown>
  readonly telegramChatId: Option.Option<unknown>
  readonly adminToken: Option.Option<unknown>
  readonly readToken: Option.Option<unknown>
  readonly githubToken: Option.Option<unknown>
}

export const canaryWorkerProps = (opts: CanaryDeploymentOptions) => ({
  name: opts.workerName,
  main: "worker/CanaryWorker.ts",
  crons: [CANARY_CRON_SCHEDULE],
  workersDev: true,
  compatibility: {
    date: "2026-11-01",
    flags: ["nodejs_compat", "enable_request_signal"],
  },
  observability: {
    enabled: true,
    logs: { enabled: true, invocationLogs: true, persist: true },
    traces: { enabled: true, persist: true },
  },
  env: {
    CANARY_MONITOR: Cloudflare.DurableObject("CanaryMonitor"),
    ...(opts.emailRecipientHash && Option.isSome(opts.emailRecipientHash) ? {
      CI_OBSERVER: Cloudflare.DurableObject("Observer", { scriptName: "smithers-ci-observe" }),
      CANARY_EMAIL_RECIPIENT_SHA256: opts.emailRecipientHash.value,
    } : {}),
    CANARY_HISTORY: Cloudflare.KV.Namespace("canary-history", {
      title: opts.historyNamespaceTitle,
    }),
    CANARY_FAIL_THRESHOLD: opts.failThreshold,
    CANARY_RECOVER_THRESHOLD: opts.recoverThreshold,
    CANARY_REPEAT_ALERT_AFTER_MS: opts.repeatAlertAfterMs,
    ...(Option.isSome(opts.webhookUrl) ? { CANARY_WEBHOOK_URL: opts.webhookUrl.value } : {}),
    ...(Option.isSome(opts.webhookSecret) ? { CANARY_WEBHOOK_SECRET: opts.webhookSecret.value } : {}),
    ...(Option.isSome(opts.slackWebhookUrl) ? { CANARY_SLACK_WEBHOOK_URL: opts.slackWebhookUrl.value } : {}),
    ...(Option.isSome(opts.telegramBotToken) ? { CANARY_TELEGRAM_BOT_TOKEN: opts.telegramBotToken.value } : {}),
    ...(Option.isSome(opts.telegramChatId) ? { CANARY_TELEGRAM_CHAT_ID: opts.telegramChatId.value } : {}),
    ...(Option.isSome(opts.adminToken) ? { CANARY_ADMIN_TOKEN: opts.adminToken.value } : {}),
    ...(Option.isSome(opts.readToken) ? { CANARY_READ_TOKEN: opts.readToken.value } : {}),
    ...(Option.isSome(opts.githubToken) ? { GITHUB_TOKEN: opts.githubToken.value } : {}),
  },
})

const state = Layer.unwrap(
  Effect.gen(function* () {
    const dev = yield* Alchemy.ALCHEMY_DEV
    return dev ? Alchemy.localState() : Cloudflare.state()
  }),
).pipe(Layer.orDie)

export default Alchemy.Stack(
  "smithers-canary",
  { providers: Cloudflare.providers(), state },
  Effect.gen(function* () {
    const workerName = yield* Config.String("CANARY_WORKER_NAME").pipe(
      Config.withDefault("smithers-canary"),
      Effect.orDie,
    )
    const historyNamespaceTitle = yield* Config.String("CANARY_HISTORY_NAMESPACE").pipe(
      Config.withDefault(`${workerName}-history`),
      Effect.orDie,
    )
    const failThreshold = yield* Config.String("CANARY_FAIL_THRESHOLD").pipe(
      Config.withDefault("2"),
      Effect.orDie,
    )
    const recoverThreshold = yield* Config.String("CANARY_RECOVER_THRESHOLD").pipe(
      Config.withDefault("1"),
      Effect.orDie,
    )
    const repeatAlertAfterMs = yield* Config.String("CANARY_REPEAT_ALERT_AFTER_MS").pipe(
      Config.withDefault("21600000"),
      Effect.orDie,
    )

    const emailRecipientHash = yield* Config.option(Config.Redacted("CANARY_EMAIL_RECIPIENT_SHA256")).pipe(Effect.orDie)
    const webhookUrl = yield* Config.option(Config.Redacted("CANARY_WEBHOOK_URL")).pipe(Effect.orDie)
    const webhookSecret = yield* Config.option(Config.Redacted("CANARY_WEBHOOK_SECRET")).pipe(Effect.orDie)
    const slackWebhookUrl = yield* Config.option(Config.Redacted("CANARY_SLACK_WEBHOOK_URL")).pipe(Effect.orDie)
    const telegramBotToken = yield* Config.option(Config.Redacted("CANARY_TELEGRAM_BOT_TOKEN")).pipe(Effect.orDie)
    const telegramChatId = yield* Config.option(Config.Redacted("CANARY_TELEGRAM_CHAT_ID")).pipe(Effect.orDie)
    const adminToken = yield* Config.option(Config.Redacted("CANARY_ADMIN_TOKEN")).pipe(Effect.orDie)
    const readToken = yield* Config.option(Config.Redacted("CANARY_READ_TOKEN")).pipe(Effect.orDie)
    const githubToken = yield* Config.option(Config.Redacted("GITHUB_TOKEN")).pipe(Effect.orDie)

    const worker = yield* Cloudflare.Worker(
      "smithers-canary",
      canaryWorkerProps({
        workerName,
        emailRecipientHash,
        historyNamespaceTitle,
        failThreshold,
        recoverThreshold,
        repeatAlertAfterMs,
        webhookUrl,
        webhookSecret,
        slackWebhookUrl,
        telegramBotToken,
        telegramChatId,
        adminToken,
        readToken,
        githubToken,
      }) as Parameters<typeof Cloudflare.Worker>[1],
    )

    return { url: worker.url }
  }),
)
