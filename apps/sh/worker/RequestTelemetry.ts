import type { HttpServerResponse } from "effect/http"
import { requestIdOf } from "./RequestId.ts"

// Only literal route templates cross the diagnostic boundary. Never fall back to
// a pathname: unknown and malformed routes can contain customer content.
const routes = new Set([
  "/api/health", "/api/cloud", "/api/waitlist/join", "/api/billing/account", "/api/billing/checkout", "/api/billing/webhook",
  "/api/cloud/gift", "/api/cloud/gift/activate", "/api/cloud/gift/fork",
])
export const requestRoute = (pathname: string): string => {
  if (routes.has(pathname)) return pathname
  if (pathname.startsWith("/api/auth/") || pathname.startsWith("/auth/")) return "/auth/*"
  if (pathname.startsWith("/api/hub/") || pathname.startsWith("/v1/")) return "/hub/*"
  if (pathname.startsWith("/api/")) return "/api/*"
  if (pathname.startsWith("/internal/")) return "/internal/*"
  return "unknown"
}
export const requestMethod = (method: string): string =>
  ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method) ? method : "OTHER"
export const httpCategory = (status: number): string => status >= 500 ? "infrastructure" :
  status === 429 ? "quota" : status === 401 || status === 403 ? "policy" :
    status >= 400 ? "invalid_request" : status === 101 ? "upgraded" : "success"

// Effect's raw response wrapper reports 200 even for a nested 503 or upgrade.
// Read the status without materializing a second response or consuming the body.
export function responseStatus(response: HttpServerResponse.HttpServerResponse) {
  const body = response.body
  return body._tag === "Raw" && body.body instanceof Response ? body.body.status : response.status
}

/** One denominator per boundary, including handled errors and early returns.
 * This describes headers only; an upgrade is not proof of stream completion. */
export function logRequestOutcome(stage: "sh_api" | "sh_hub" | "site" | "cloud_http", request: Request, status: number, started: number, exception = false, requestId = requestIdOf(request)) {
  const record = {
    event: `${stage}.request_outcome`, stage, requestId,
    route: requestRoute(new URL(request.url).pathname), method: requestMethod(request.method),
    status, category: exception ? "transport_failure" : httpCategory(status),
    durationMs: Math.max(0, Date.now() - started),
    completion: status === 101 ? "upgraded" : "headers",
  }
  const line = JSON.stringify(record)
  if (stage === "site" && status >= 500) {
    // Keep existing alert filters alive. The legacy path is always an
    // allowlisted template. Only the request_outcome event is a denominator.
    console.error(JSON.stringify({
      ...record, event: exception ? "site.api_exception" : "site.api_5xx",
      path: record.route, ts: new Date().toISOString(), level: "error",
      ...(exception ? { outcome: "transport_failed" } : {}),
    }))
    console.info(line)
  } else if (status >= 500) console.error(line)
  else console.info(line)
}

export function logCloudOutcome(stage: "wallet_hold" | "wallet_settlement" | "stop" | "agent_ci" | "ci_view_start" | "ci_view_finish" | "ci_learning" | "gift_check", category: "success" | "policy" | "quota" | "pending" | "interrupted" | "customer_failure" | "infrastructure" | "optional_failure" | "unknown", ageMs = 0) {
  // Deliberately accept no IDs, exceptions, commands, labels or arbitrary fields.
  console.info(JSON.stringify({ event: "cloud.outcome", stage, category, ageMs: Math.max(0, Math.floor(ageMs)) }))
}

export function logRequestFailure(stage: "sh_api" | "sh_hub", requestId: string, method: string, pathname: string, _cause: unknown) {
  console.error(JSON.stringify({ event: `${stage}.unhandled_error`, stage, requestId,
    method: requestMethod(method), route: requestRoute(pathname), category: "infrastructure", status: 500 }))
}

/** Preserve streaming/backpressure and distinguish header acceptance from EOF. */
export function observedSiteBody(response: Response, request: Request, requestId: string, started: number): ReadableStream<Uint8Array> | null {
  if (!response.body) return null
  const reader = response.body.getReader()
  let settled = false
  const record = (category: "success" | "interrupted" | "infrastructure") => {
    if (settled) return
    settled = true
    console.info(JSON.stringify({ event: "site.stream_outcome", stage: "site", requestId,
      route: requestRoute(new URL(request.url).pathname), method: requestMethod(request.method), category,
      durationMs: Math.max(0, Date.now() - started) }))
  }
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read()
        if (chunk.done) { record("success"); controller.close(); reader.releaseLock() }
        else controller.enqueue(chunk.value)
      } catch (cause) {
        record("infrastructure")
        controller.error(cause)
        reader.releaseLock()
      }
    },
    async cancel(reason) {
      record("interrupted")
      try { await reader.cancel(reason) } finally { reader.releaseLock() }
    },
  })
}
