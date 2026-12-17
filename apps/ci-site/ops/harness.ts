import worker from "./worker.ts"
export { Observer } from "./worker.ts"
export { FunnelStore } from "../funnel-store.ts"

// Only bundled by local workerd tests. Production has no HTTP entry point.
export default {
  async fetch(request: Request, env: Parameters<typeof worker.scheduled>[1]) {
    const scheduledTime = Number(new URL(request.url).pathname.slice(1))
    await worker.scheduled({ scheduledTime }, env)
    return new Response("complete")
  }
}
