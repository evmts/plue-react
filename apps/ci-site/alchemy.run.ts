import * as Effect from "effect/Effect"
import { Cloudflare, Stack } from "../site/infra/Alchemy.ts"
import { optionalHost, physicalName } from "../site/infra/Deployment.ts"

export const deployment = Effect.gen(function*() {
  return {
    name: yield* physicalName("CI_SITE_WORKER_NAME", "smithers-ci-site"),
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
