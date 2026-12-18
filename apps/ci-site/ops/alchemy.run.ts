// The observer has no public fetch handler. It sees the site's counters via
// private Durable Object RPC. The two input namespaces belong to their writers.
import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import { Cloudflare, Stack } from "../../site/infra/Alchemy.ts"
import { physicalName } from "../../site/infra/Deployment.ts"

export default Stack(
  "smithers-ci-observe",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function* () {
    const site = yield* physicalName("CI_SITE_WORKER_NAME", "smithers-ci-site").pipe(Effect.orDie)
    const name = yield* physicalName("CI_OBSERVER_NAME", "smithers-ci-observe").pipe(Effect.orDie)
    const stream = yield* physicalName("CI_OBSERVER_EVENTS_NAME", name + "-events").pipe(Effect.orDie)
    const mail = yield* Config.Boolean("CI_OBSERVER_MAIL").pipe(Config.withDefault(false), Effect.orDie)
    const receipts = yield* Config.Boolean("CI_OBSERVER_RESEND_WEBHOOK").pipe(Config.withDefault(false), Effect.orDie)
    const extra = yield* Config.String("CI_OBSERVER_PACKAGES").pipe(Config.withDefault(""), Effect.orDie)
    const more = yield* Config.String("CI_OBSERVER_PACKAGES_2").pipe(Config.withDefault(""), Effect.orDie)
    return yield* Cloudflare.Worker("ci-observe", {
      name,
      main: "dist/worker.mjs",
      workersDev: false,
      crons: ["* * * * *"],
      compatibility: { date: "2026-11-01", flags: ["nodejs_compat"] },
      observability: { enabled: true },
      env: {
        OBSERVER: Cloudflare.DurableObject("Observer"),
        FUNNEL_DB: Cloudflare.DurableObject("FunnelStore", { scriptName: site }),
        CI_STATUS: yield* Cloudflare.KV.Namespace.ref("ci-status", { stack: "smithers-ci-site" }),
        INQUIRIES: yield* Cloudflare.KV.Namespace.ref("ci-inquiries", { stack: "smithers-ci-site" }),
        BUGS: yield* Cloudflare.KV.Namespace.ref("bug-reports", { stack: "smithers-bug-worker" }),
        STREAM: Cloudflare.KV.Namespace("observations", { title: stream }),
        ...(receipts ? { ALERT_RECEIPT_SOURCE: "webhook" } : {}),
        EXTRA_PACKAGES: extra,
        EXTRA_PACKAGES_2: more,
        ...(mail
          ? {
              ALERT_EMAIL_MODE: Config.Redacted("ALERT_EMAIL_MODE"),
              ALERT_EMAIL_TO: Config.Redacted("ALERT_EMAIL_TO"),
              ALERT_EMAIL_FROM: Config.Redacted("ALERT_EMAIL_FROM"),
              ALERT_EMAIL_API_KEY: Config.Redacted("ALERT_EMAIL_API_KEY")
            }
          : {})
      }
    })
  })
)
