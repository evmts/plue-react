import * as Config from "effect/Config"
import * as Effect from "effect/Effect"
import { Cloudflare, Stack } from "../infra/Alchemy.ts"
import { deployment } from "./src/deploymentConfig.ts"

export { deployment }
export default Stack(
  "smithers-docs-redirect",
  { providers: Cloudflare.providers(), state: Cloudflare.state() },
  Effect.gen(function*() {
    const config = yield* deployment.pipe(Effect.orDie)
    const studio = yield* Config.Boolean("FLOWS_STUDIO_ENABLED").pipe(Config.withDefault(false), Effect.orDie)
    const env = studio
      ? { ...config.env, FLOWS_STUDIO: yield* Cloudflare.Worker.ref("patterns-site", { stack: "patterns-site" }) }
      : config.env
    return yield* Cloudflare.Worker("smithers-docs-redirect", { ...config, env })
  })
)
