import * as Effect from "effect/Effect"
import { Cloudflare, Stack } from "../site/infra/Alchemy.ts"
import { optionalHost, physicalName } from "../site/infra/Deployment.ts"

export const deployment = Effect.gen(function*() {
  const destination = yield* optionalHost("FLOWS_SITE_DOMAIN")
  return {
    name: yield* physicalName("PATTERNS_SITE_WORKER_NAME", "patterns-site"),
    main: "worker.ts",
    env: {
      ...(destination ? { FLOWS_SITE_DOMAIN: destination } : {}),
      PATTERNS_SESSIONS: Cloudflare.DurableObject("PatternsSession"),
      MCP_LIMIT: Cloudflare.RateLimit("MCP_LIMIT", { namespaceId: 71021, simple: { limit: 240, period: 60 } }),
      SESSION_LIMIT: Cloudflare.RateLimit("SESSION_LIMIT", { namespaceId: 71022, simple: { limit: 30, period: 60 } })
    },
    domain: yield* optionalHost("PATTERNS_SITE_DOMAIN"),
    assets: { directory: "site", runWorkerFirst: true },
    compatibility: { date: "2026-07-02" },
    workersDev: true,
    observability: { enabled: true }
  }
})

export default Stack(
  "patterns-site",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function*() {
    yield* Effect.promise(async () => (await import("./build.mjs")).bundle())
    return yield* Cloudflare.Worker("patterns-site", yield* deployment.pipe(Effect.orDie))
  })
)
