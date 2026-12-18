/**
 * Cloudflare Worker entrypoint for serving the Smithers Release Review App and
 * its R2-backed narrated demo artifacts (`mp4`, `gif`, `vtt`, `poster.png`,
 * `catalog.json`, `verification-matrix.json`).
 *
 * Deployed strictly via Alchemy (`demos/review-app/alchemy.run.ts`), never Wrangler.
 *
 * @since 1.0.0
 */

export interface ReviewWorkerR2Object {
  readonly body: ReadableStream<Uint8Array> | null
  readonly size: number
  readonly etag: string
  readonly httpMetadata?: {
    readonly contentType?: string
    readonly cacheControl?: string
  }
}

export interface ReviewWorkerR2Bucket {
  get(key: string): Promise<ReviewWorkerR2Object | null>
}

export interface ReviewWorkerEnv {
  readonly RELEASE_DEMOS: ReviewWorkerR2Bucket
  readonly R2_PREFIX?: string
}

const contentTypeForPath = (path: string): string => {
  if (path.endsWith(".html")) return "text/html; charset=utf-8"
  if (path.endsWith(".json")) return "application/json; charset=utf-8"
  if (path.endsWith(".mp4")) return "video/mp4"
  if (path.endsWith(".gif")) return "image/gif"
  if (path.endsWith(".vtt")) return "text/vtt; charset=utf-8"
  if (path.endsWith(".png")) return "image/png"
  if (path.endsWith(".css")) return "text/css; charset=utf-8"
  if (path.endsWith(".js")) return "application/javascript; charset=utf-8"
  return "application/octet-stream"
}

/**
 * Resolves a public request path into an R2 key inside the configured prefix.
 *
 * @since 1.0.0
 */
export const resolveR2ObjectKey = (pathname: string, prefix = "release-review"): string => {
  const cleanPrefix = prefix.replace(/^\/+|\/+$/g, "")
  const normalized = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "")
  if (normalized.startsWith("media/")) {
    const rest = normalized.slice("media/".length)
    return `${cleanPrefix}/latest/demos/${rest}`
  }
  if (normalized === "catalog.json" || normalized === "verification-matrix.json") {
    return `${cleanPrefix}/latest/${normalized}`
  }
  if (normalized.startsWith("cas/") || normalized.startsWith("latest/") || normalized.startsWith("commits/")) {
    return `${cleanPrefix}/${normalized}`
  }
  return `${cleanPrefix}/latest/review-app/${normalized}`
}

export default {
  async fetch(request: Request, env: ReviewWorkerEnv): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 })
    }
    const url = new URL(request.url)
    const key = resolveR2ObjectKey(url.pathname, env.R2_PREFIX ?? "release-review")
    const obj = await env.RELEASE_DEMOS.get(key)
    if (!obj) {
      return new Response(`Not found: ${key}`, { status: 404 })
    }
    const headers = new Headers()
    headers.set("Content-Type", obj.httpMetadata?.contentType ?? contentTypeForPath(key))
    headers.set("Cache-Control", obj.httpMetadata?.cacheControl ?? "public, max-age=60, must-revalidate")
    headers.set("ETag", obj.etag)
    headers.set("Accept-Ranges", "bytes")
    headers.set("Access-Control-Allow-Origin", "*")
    return new Response(request.method === "HEAD" ? null : obj.body, { status: 200, headers })
  }
}
