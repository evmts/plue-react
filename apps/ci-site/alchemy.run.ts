import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import { Cloudflare, Stack } from "../site/infra/Alchemy.ts"
import { optionalHost, physicalName } from "../site/infra/Deployment.ts"

export const statusNamespace = (name: string) => physicalName("CI_SITE_STATUS_NAMESPACE", name + "-status")

export const deployment = Effect.gen(function*() {
  const name = yield* physicalName("CI_SITE_WORKER_NAME", "smithers-ci-site")
  const receipts = yield* Config.Boolean("CI_SITE_RESEND_WEBHOOK").pipe(Config.withDefault(false), Effect.orDie)
  return {
    name,
    main: "worker.ts",
    env: {
      ...(receipts ? { RESEND_WEBHOOK_SECRET: Config.Redacted("RESEND_WEBHOOK_SECRET") } : {}),
      CI_STATUS: Cloudflare.KV.Namespace("ci-status", { title: yield* statusNamespace(name) }),
      FUNNEL_DB: Cloudflare.DurableObject("FunnelStore"),
      FUNNEL_LIMIT: Cloudflare.RateLimit("FUNNEL_LIMIT", { namespaceId: 71008, simple: { limit: 120, period: 60 } }),
      INQUIRIES: Cloudflare.KV.Namespace("ci-inquiries", { title: name + "-inquiries" }),
      INQUIRY_LIMIT: Cloudflare.RateLimit("INQUIRY_LIMIT", { namespaceId: 71007, simple: { limit: 5, period: 60 } })
    },
    domain: yield* optionalHost("CI_SITE_DOMAIN"),
    assets: { directory: "dist" },
    compatibility: { date: "2026-11-01" },
    workersDev: true,
    observability: { enabled: true }
  }
})

export default Stack(
  "smithers-ci-site",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function*() {
    return yield* Cloudflare.Worker("smithers-ci-site", yield* deployment.pipe(Effect.orDie))
  })
)
