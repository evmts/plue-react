import { components, probes } from "./checks.ts"
import { renderStatus } from "../../packages/ci/scripts/site/status.ts"

export type StatusBinding = { get(key: string, type: "json"): Promise<unknown> }

const freshness = 5 * 60_000

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

// This is a public projection. Never forward KV data or failures directly.
export function snapshot(value: unknown, now: number) {
  const raw = object(value) ? value : {}
  const at = typeof raw.at === "number" && Number.isSafeInteger(raw.at) &&
    raw.at > 0 && raw.at <= now ? raw.at : null
  const rows: unknown[] = at !== null && now - at < freshness && Array.isArray(raw.checks) ? raw.checks : []
  const checks = probes.map(name => {
    const matches = rows.filter(object).filter(row => row.name === name)
    const row = matches[0]
    if (matches.length === 1 && row && (row.ok === 0 || row.ok === 1) &&
        typeof row.ms === "number" && Number.isFinite(row.ms) && row.ms >= 0 && row.ms < freshness) {
      return { name, ok: row.ok, ms: Math.round(row.ms) }
    }
    return { name, ok: null, ms: null }
  })
  function verdict(names: readonly string[]) {
    const results = names.map(name => checks.find(check => check.name === name)?.ok)
    return results.includes(0) ? "degraded" as const
      : results.length && results.every(ok => ok === 1) ? "passing" as const : "unknown" as const
  }
  return {
    overall: verdict(probes), at, checks,
    components: {
      preview: verdict(components.preview),
      defaultInstall: verdict(components.defaultInstall),
      site: verdict(components.site),
      cloud: verdict(components.cloud)
    }
  }
}

export async function statusResponse(request: Request, store?: StatusBinding) {
  const headers = new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" })
  if (request.method !== "GET" && request.method !== "HEAD") {
    headers.set("Allow", "GET, HEAD")
    return new Response(null, { status: 405, headers })
  }
  let value: unknown
  try {
    value = await store?.get("health", "json")
  } catch {
    console.warn("ci.status.unavailable")
  }
  const report = snapshot(value, Date.now())
  const json = new URL(request.url).pathname === "/api/status"
  headers.set("Content-Type", (json ? "application/json" : "text/html") + "; charset=utf-8")
  headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
  if (request.method === "HEAD") return new Response(null, { headers })
  return new Response(json ? JSON.stringify(report) : await renderStatus(report), { headers })
}
