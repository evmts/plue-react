/**
 * Alchemy stack for smithers.sh (`apps/sh`).
 *
 * - `ShApi`: Effect-native Cloudflare Worker hosting the SQLite `ShHubObject` Durable Object,
 *   per-sandbox multiplayer `ShBoxObject` Durable Objects (Container-enabled with `sfs`/`sfsd`), and a service binding to
 *   `CHAT_API` (`smithers-mvp-chatapi-prod-64oro5spovmjtjc2`) for live GitHub App sign-in.
 * - `smithers-sh`: Vite + `@effect/ui` site Worker serving the `smithers.sh` landing page at `/`,
 *   the minimal terminal sandbox app at `/app` and `/:org/:repo`, and forwarding `/api/*` + `/auth/*`
 *   to `ShApi`.
 */
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Config, Effect, Layer, Option } from "effect"
import { deploymentSales } from "./infra/CloudSales.ts"
import { shWorkerDomain } from "./infra/Domain.ts"
import ShApi, { ChatApiService, CloudSales, DevelopmentLogin, PublicRepositoryHosting, SessionSecret } from "./worker/ShApi.ts"

const ShSessionSecret = Alchemy.Random("ShSessionSecret")

const state = Layer.unwrap(
  Effect.gen(function* () {
    const dev = yield* Alchemy.ALCHEMY_DEV
    return dev ? Alchemy.localState() : Cloudflare.state()
  }),
).pipe(Layer.orDie)

export default Alchemy.Stack(
  "smithers-sh",
  { providers: Cloudflare.providers(), state },
  Effect.gen(function* () {
    const dev = yield* Alchemy.ALCHEMY_DEV
    const appDomain = yield* Config.option(Config.String("APP_DOMAIN")).pipe(Effect.orDie)
    const appRedirects = yield* Config.option(Config.String("APP_DOMAIN_REDIRECTS")).pipe(
      Effect.orDie,
    )
    const chatApiName = yield* Config.option(Config.String("CHAT_API_SERVICE")).pipe(Effect.orDie)

    const sessionSecret = SessionSecret.of({ value: (yield* ShSessionSecret).text })
    const resolvedChatApi = Option.getOrElse(
      chatApiName,
      () => (dev ? "" : "smithers-mvp-chatapi-prod-64oro5spovmjtjc2"),
    )

    const siteOnly = !dev && process.env.SH_SITE_ONLY === "1"
    const configuredSales = yield* Config.String("SH_CLOUD_SALES").pipe(Config.withDefault("waitlist"), Effect.orDie)
    const sales = deploymentSales(configuredSales, process.env.SH_CLOUD_SALES, siteOnly)
    const publicApprovedSlugs = yield* Config.String("SH_PUBLIC_APPROVED_REPOSITORIES").pipe(Config.withDefault(""), Effect.orDie)
    const provisioners = yield* Config.String("SH_REPOSITORY_PROVISIONERS").pipe(Config.withDefault(""), Effect.orDie)
    const shApiBase = ShApi.pipe(
      Effect.provideService(SessionSecret, sessionSecret),
      Effect.provideService(CloudSales, { policy: sales }),
      Effect.provideService(DevelopmentLogin, { enabled: dev }),
      Effect.provideService(PublicRepositoryHosting, { slugs: publicApprovedSlugs, provisioners }),
    )
    // A site-only deploy must bind the last deployed API, never publish a new
    // sandbox image or treat omitted resources as deletions on a full apply.
    if (siteOnly && !process.argv.some((arg, i) => arg === "--include" && process.argv[i + 1] === "smithers-sh")) {
      return yield* Effect.die(new Error("SH_SITE_ONLY=1 requires --include smithers-sh"))
    }
    const shApi = siteOnly
      ? yield* Cloudflare.Worker.ref("ShApi")
      : yield* (resolvedChatApi
          ? shApiBase.pipe(Effect.provideService(ChatApiService, { service: resolvedChatApi }))
          : shApiBase)

    const domainName = Option.match(appDomain, {
      onNone: () => undefined,
      onSome: (v) => (v === "workers.dev" || v.trim() === "" ? undefined : v.trim()),
    })
    const redirects = Option.match(appRedirects, {
      onNone: () => [] as Array<string>,
      onSome: (v) =>
        v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
    })

    const domainProp =
      !dev && domainName
        ? { domain: shWorkerDomain(domainName, redirects) }
        : !dev
          ? { domain: null }
          : {}

    const site = yield* Cloudflare.Website.Vite("smithers-sh", {
      main: "worker/index.ts",
      compatibility: { date: "2026-10-01", flags: ["enable_request_signal"] },
      assets: {
        notFoundHandling: "none",
        runWorkerFirst: ["/", "/index.html", "/sw.js", "/api/*", "/auth/*"],
      },
      env: {
        SH_API: shApi,
        SH_CLOUD_SALES: sales,
      },
      ...(siteOnly ? {} : domainProp),
      observability: {
        enabled: true,
        logs: { enabled: true, invocationLogs: true, persist: true },
        traces: { enabled: true, persist: true },
      },
    })

    return { url: site.url }
  }),
)
