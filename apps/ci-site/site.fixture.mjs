import { createRequire } from "node:module"
import { join } from "node:path"
import { Effect } from "effect"
import { build } from "esbuild"
import { deployment } from "./alchemy.run.ts"

// Use the same workerd runtime as the main site tests.
const { Miniflare } = createRequire(new URL("../sh/package.json", import.meta.url))("miniflare")
export const site = Effect.runSync(deployment)
export const limit = site.env.INQUIRY_LIMIT
const bundle = await build({
  entryPoints: [join(import.meta.dirname, site.main)], bundle: true, write: false, format: "esm", external: ["cloudflare:*"]
})

export async function start(t, storage = true, webhookSecret) {
  const worker = new Miniflare({ workers: [{ config: {
    name: site.name, compatibilityDate: "2026-10-01", // Pinned workerd predates the hosted compatibility date.
    manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: bundle.outputFiles[0].text } } },
    assets: { directory: join(import.meta.dirname, site.assets.directory), hasUserWorker: true },
    env: {
      ...(webhookSecret ? { RESEND_WEBHOOK_SECRET: { type: "text", value: webhookSecret } } : {}),
      ...(storage ? { CI_STATUS: { type: "kv", id: "test-status" }, INQUIRIES: { type: "kv", id: "test-inquiries" } } : {}),
      FUNNEL_DB: { type: "durable-object", worker: site.name, exportName: "FunnelStore" },
      FUNNEL_LIMIT: { type: "rate-limit", namespace: site.env.FUNNEL_LIMIT.namespaceId, simple: site.env.FUNNEL_LIMIT.simple },
      INQUIRY_LIMIT: { type: "rate-limit", namespace: limit.namespaceId, simple: limit.simple }
    },
    exports: { FunnelStore: { type: "durable-object", storage: "sqlite" } }
  } }] })
  t.after(() => worker.dispose())
  const { origin } = await worker.ready
  return { worker, origin, endpoint: origin + "/api/inquiries" }
}
