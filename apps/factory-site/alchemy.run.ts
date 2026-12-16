import * as Effect from "effect/Effect"
import { Cloudflare, Stack } from "../site/infra/Alchemy.ts"
import { optionalHost, physicalName } from "../site/infra/Deployment.ts"

// This hostname is also an app alias. Never claim the domain or a wildcard.
export const deployment = Effect.gen(function*() {
  const zone = yield* optionalHost("FACTORY_SITE_ZONE")
  return {
    name: yield* physicalName("FACTORY_SITE_WORKER_NAME", "smithers-factory-site"),
    routes: zone ? [{ pattern: `factory.${zone}/`, zoneName: zone }] : [],
    assets: { directory: "dist" },
    compatibility: { date: "2026-11-01" },
    workersDev: false,
    observability: { enabled: true }
  }
})

export default Stack(
  "smithers-factory-site",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function*() {
    return yield* Cloudflare.Worker("smithers-factory-site", yield* deployment.pipe(Effect.orDie))
  })
)
