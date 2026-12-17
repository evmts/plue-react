import site from "../worker.ts"
import worker from "./worker.ts"
export { Observer } from "./worker.ts"
export { FunnelStore } from "../funnel-store.ts"

// Only bundled by local workerd tests. Production has no HTTP entry point.
export default {
  async fetch(request: Request, env: Parameters<typeof worker.scheduled>[1], ctx: Parameters<typeof site.fetch>[2]) {
    if (request.method === "POST") {
      const missing = {
        FUNNEL_DB: env.FUNNEL_DB,
        INQUIRY_LIMIT: { limit: async () => ({ success: true }) },
        INQUIRIES: {
          put: async () => {
            throw Error("missing storage")
          }
        }
      }
      return site.fetch(request, missing as unknown as Parameters<typeof site.fetch>[1], ctx)
    }
    const scheduledTime = Number(new URL(request.url).pathname.slice(1))
    await worker.scheduled({ scheduledTime }, env)
    return new Response("complete")
  }
}
