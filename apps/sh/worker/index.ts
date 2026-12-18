import { blocksCloudPurchase, waitlistResponse } from "../src/protocol/CloudAccess.ts"
import { canonicalSlug, isRepositoryOwnerRoute } from "../src/protocol/Repository.ts"
import { requestIdOf } from "./RequestId.ts"
import { logRequestOutcome, observedSiteBody } from "./RequestTelemetry.ts"

/**
 * smithers.sh Cloudflare site Worker (`Cloudflare.Website.Vite`):
 * - Serves `/sw.js` as a no-store kill-switch that clears legacy apps/mvp Workbox caches and unregisters itself.
 * - Forwards `/api/*` and `/auth/*` (including WebSocket upgrades) to `SH_API`.
 * - Serves static assets (`/assets/*`, icons, social card) from `ASSETS`.
 * - Serves the SPA `index.html` for `/`, `/app`, `/:org/:repo`, and `/:org/:repo/:sandboxId`
 *   so `/` renders the Smithers landing page and `/app` / `/:org/:repo` start the minimal terminal app.
 */
export interface SiteFetcher {
  readonly fetch: (request: Request) => Promise<Response>
}

export interface SiteEnv {
  readonly SH_CLOUD_SALES?: string
  readonly ASSETS: SiteFetcher
  readonly SH_API: SiteFetcher
}

export const SW_KILL_SWITCH_JS = `self.addEventListener("install", () => { self.skipWaiting(); });
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    } catch {}
    await self.registration.unregister();
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of clients) { try { await c.navigate(c.url); } catch {} }
  })());
});
`

const STATIC_EXTENSIONS = new Set([
  "js",
  "mjs",
  "cjs",
  "css",
  "wasm",
  "map",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "ico",
  "webp",
  "woff2",
  "json",
  "txt",
])

// An exact owner/repo page may have an asset suffix, for example /mrdoob/three.js.
const missingPathKind = (pathname: string): "asset" | "repository" | "page" => {
  let segments: string[]
  try {
    segments = pathname.replace(/\/$/, "").slice(1).split("/").map(decodeURIComponent)
  } catch {
    return "asset"
  }
  const owner = segments[0]!
  if (owner.toLowerCase() === "assets") return "asset"
  const name = segments[segments.length - 1]!
  const dot = name.lastIndexOf(".")
  if (dot <= 0 || !STATIC_EXTENSIONS.has(name.slice(dot + 1).toLowerCase())) return "page"
  if (segments.length === 4 && owner === "app" && segments[1] === "repos" && !isRepositoryOwnerRoute(segments[2]!)) {
    return canonicalSlug(segments[2], name) ? "repository" : "asset"
  }
  return segments.length === 2 && isRepositoryOwnerRoute(owner) && canonicalSlug(owner, name) !== undefined
    ? "repository" : "asset"
}

const documentRequest = (request: Request): boolean => {
  if (request.method !== "GET" && request.method !== "HEAD") return false
  const destination = request.headers.get("sec-fetch-dest")
  if (destination !== null) return destination === "document" || destination === "iframe"
  const accept = request.headers.get("accept")
  if (!accept || accept.trim() === "*/*") return true
  return accept.toLowerCase().split(",").some(range => {
    const [type, ...parameters] = range.split(";").map(value => value.trim())
    const quality = parameters.find(parameter => parameter.startsWith("q="))
    return type === "text/html" && (quality === undefined || Number(quality.slice(2)) > 0)
  })
}

export const handleSiteRequest = async (request: Request, env: SiteEnv): Promise<Response> => {
  const url = new URL(request.url)
  const requestId = requestIdOf(request)

  // Always serve a fresh kill-switch for /sw.js so browsers stuck on the old apps/mvp Workbox PWA
  // immediately clear their old precache, unregister the legacy service worker, and reload cleanly.
  if (url.pathname === "/sw.js") {
    return new Response(SW_KILL_SWITCH_JS, {
      status: 200,
      headers: {
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-store, no-cache, must-revalidate",
        "service-worker-allowed": "/",
        "x-smithers-request-id": requestId,
      },
    })
  }

  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/")) {
    const started = Date.now()
    const isUpgrade = request.headers.get("upgrade")?.toLowerCase() === "websocket"
    try {
      if (blocksCloudPurchase(request, env.SH_CLOUD_SALES)) {
        const response = waitlistResponse()
        response.headers.set("x-smithers-request-id", requestId)
        logRequestOutcome("site", request, response.status, started, false, requestId)
        return response
      }
      const forwarded = isUpgrade
        ? request
        : (() => {
            const headers = new Headers(request.headers)
            headers.set("x-smithers-request-id", requestId)
            return new Request(request, { headers })
          })()
      const res = await env.SH_API.fetch(forwarded)
      if (res.status === 101) {
        logRequestOutcome("site", forwarded, res.status, started, false, requestId)
        return res
      }
      logRequestOutcome("site", forwarded, res.status, started, false, requestId)
      const outHeaders = new Headers(res.headers)
      if (!outHeaders.has("x-smithers-request-id")) {
        outHeaders.set("x-smithers-request-id", requestId)
      }
      return new Response(observedSiteBody(res, request, requestId, started), {
        status: res.status,
        statusText: res.statusText,
        headers: outHeaders,
      })
    } catch {
      logRequestOutcome("site", request, 502, started, true, requestId)
      return new Response(
        JSON.stringify({
          error: "upstream_error",
          stage: "site.sh_api",
          requestId,
          message: "Upstream API request failed.",
        }),
        {
          status: 502,
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "x-smithers-request-id": requestId,
          },
        },
      )
    }
  }

  let variesByDestination = false
  // Serve exact static files directly if they exist (except `/` and `/index.html`)
  if (url.pathname !== "/" && url.pathname !== "/index.html") {
    const assetRes = await env.ASSETS.fetch(request)
    if (assetRes.status !== 404) return assetRes
    const kind = missingPathKind(url.pathname)
    variesByDestination = kind === "repository"
    const assetMiss = kind === "asset" || (variesByDestination && !documentRequest(request))
    if (variesByDestination) {
      console.info(JSON.stringify({ event: "site.repository_route", requestId, outcome: assetMiss ? "asset_miss" : "page" }))
    }
    if (assetMiss) {
      return new Response(request.method === "HEAD" ? null : "Not found", {
        status: 404,
        headers: variesByDestination ? { vary: "Accept, Sec-Fetch-Dest", "cache-control": "no-store", "x-smithers-request-id": requestId } : {},
      })
    }
  }

  // Serve SPA shell for `/`, `/app`, `/:org/:repo`, `/:org/:repo/:sandboxId`
  const indexUrl = new URL("/index.html", url.origin)
  const htmlRes = await env.ASSETS.fetch(new Request(indexUrl, { method: "GET" }))
  const headers = new Headers(htmlRes.headers)
  if (variesByDestination) headers.append("vary", "Accept, Sec-Fetch-Dest")
  headers.set("cache-control", variesByDestination ? "no-store" : "public, max-age=0, must-revalidate")
  headers.set("x-smithers-request-id", requestId)
  headers.set("content-security-policy", "frame-ancestors 'none'")
  headers.set("x-frame-options", "DENY")
  return new Response(request.method === "HEAD" ? null : htmlRes.body, { status: htmlRes.status, headers })
}

export default {
  fetch: handleSiteRequest,
}
