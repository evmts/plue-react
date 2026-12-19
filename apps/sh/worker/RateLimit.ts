/**
 * Lightweight edge rate limiter for `apps/sh`.
 *
 * Uses exact IPv4 `/32` or IPv6 `/64` (never IPv4 `/24`) for unauthenticated callers,
 * and authenticated `userId` / CitC `actor` for signed-in callers. Keeps bounded
 * isolate-local fixed-window counters and optionally delegates to Cloudflare Rate
 * Limiting bindings (failing open on binding failures).
 */

export type ShRateRoute = "sandbox_create" | "sandbox_write" | "blob_io" | "auth"

export interface EdgeRateLimitRule {
  readonly limit: number
  readonly windowSeconds: number
}

export const DEFAULT_RATE_LIMITS: Readonly<Record<ShRateRoute, EdgeRateLimitRule>> = {
  sandbox_create: { limit: 60, windowSeconds: 60 },
  sandbox_write: { limit: 300, windowSeconds: 60 },
  blob_io: { limit: 2_000, windowSeconds: 60 },
  auth: { limit: 120, windowSeconds: 60 },
}

export interface RateLimitBindingLike {
  limit(options: { readonly key: string }): Promise<{ readonly success: boolean }>
}

export interface EdgeRateLimiter {
  readonly check: (route: ShRateRoute, key: string) => Promise<{ readonly allowed: boolean; readonly retryAfterSeconds?: number }>
}

const MAX_LOCAL_BUCKETS = 10_000

const expandIpv6 = (raw: string): string | undefined => {
  const cleaned = raw.split("%")[0]!.toLowerCase()
  const halves = cleaned.split("::")
  if (halves.length > 2) return undefined
  const parsePart = (part: string) => (part === "" ? [] : part.split(":"))
  const head = parsePart(halves[0]!)
  const tail = halves.length === 2 ? parsePart(halves[1]!) : []
  const missing = 8 - (head.length + tail.length)
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return undefined
  const groups = [...head, ...Array.from({ length: missing }, () => "0"), ...tail]
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return undefined
  return `${groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":")}/64`
}

/** Normalizes client IP to IPv4 `/32` or IPv6 `/64` (never IPv4 `/24`). */
export const normalizeClientIpPrefix = (raw: string | null): string | undefined => {
  if (raw === null) return undefined
  const trimmed = raw.trim()
  if (trimmed.length === 0) return undefined
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(trimmed)) {
    const octets = trimmed.split(".").map(Number)
    if (octets.every((n) => n >= 0 && n <= 255)) return `${trimmed}/32`
    return undefined
  }
  if (trimmed.includes(":")) return expandIpv6(trimmed) ?? trimmed
  return trimmed
}

export const clientRateIdentity = (request: Request, userId?: string): string | undefined => {
  if (userId !== undefined && userId.length > 0) return `u:${userId}`
  const ip = normalizeClientIpPrefix(request.headers.get("cf-connecting-ip"))
  return ip !== undefined ? `ip:${ip}` : undefined
}

export const classifyRouterRateRoute = (method: string, pathname: string): ShRateRoute | undefined => {
  const upper = method.toUpperCase()
  if (pathname === "/api/sandboxes/open" && upper === "POST") return "sandbox_create"
  if (/^\/api\/sandboxes\/[^/]+\/fork$/.test(pathname) && upper === "POST") return "sandbox_create"
  if (
    upper === "POST" &&
    (
      /^\/api\/sandboxes\/[^/]+\/(stop|commit|exec)$/.test(pathname) ||
      pathname === "/api/changesets" ||
      /^\/api\/changesets\/[^/]+\/merge$/.test(pathname) ||
      pathname === "/api/me/agent" || pathname === "/api/me/agent/connect" ||
      pathname === "/api/mcp" ||
      pathname === "/api/hub/token" ||
      pathname === "/api/tokens" ||
      /^\/api\/repos\/[^/]+\/[^/]+\/add(?:\/launch)?$/.test(pathname)
    )
  ) {
    return "sandbox_write"
  }
  if (/^\/api\/sandboxes\/[^/]+\/ws$/.test(pathname) && upper === "GET") return "sandbox_write"
  if (pathname.startsWith("/api/hub/v1/blobs/") || pathname.startsWith("/v1/blobs/")) return "blob_io"
  if (pathname.startsWith("/auth/") || pathname.startsWith("/api/auth/") || pathname === "/api/session") return "auth"
  return undefined
}

export function createEdgeRateLimiter(options?: {
  readonly rules?: Partial<Record<ShRateRoute, EdgeRateLimitRule>>
  readonly bindings?: Partial<Record<ShRateRoute, RateLimitBindingLike | undefined>>
  readonly now?: () => number
}): EdgeRateLimiter {
  const rules: Record<ShRateRoute, EdgeRateLimitRule> = {
    ...DEFAULT_RATE_LIMITS,
    ...options?.rules,
  }
  const now = options?.now ?? Date.now
  const buckets = new Map<string, { count: number; resetAtMs: number }>()

  const prune = (currentMs: number) => {
    if (buckets.size < MAX_LOCAL_BUCKETS) return
    for (const [k, v] of buckets) {
      if (v.resetAtMs <= currentMs) buckets.delete(k)
    }
    while (buckets.size >= MAX_LOCAL_BUCKETS) {
      const oldest = buckets.keys().next().value
      if (oldest === undefined) break
      buckets.delete(oldest)
    }
  }

  return {
    async check(route, key) {
      const binding = options?.bindings?.[route]
      if (binding !== undefined) {
        try {
          const outcome = await binding.limit({ key: `${route}:${key}` })
          if (typeof outcome?.success === "boolean") {
            return outcome.success ? { allowed: true } : { allowed: false, retryAfterSeconds: rules[route].windowSeconds }
          }
          console.warn(JSON.stringify({ event: "sh.rate_limit.invalid_outcome", route }))
        } catch (cause) {
          console.warn(JSON.stringify({ event: "sh.rate_limit.binding_failed", route, message: String(cause) }))
        }
        return { allowed: true }
      }

      const rule = rules[route]
      const currentMs = now()
      const bucketKey = `${route}:${key}`
      const existing = buckets.get(bucketKey)
      if (!existing || existing.resetAtMs <= currentMs) {
        prune(currentMs)
        buckets.set(bucketKey, { count: 1, resetAtMs: currentMs + rule.windowSeconds * 1000 })
        return { allowed: true }
      }
      if (existing.count >= rule.limit) {
        const retryAfterSeconds = Math.max(1, Math.ceil((existing.resetAtMs - currentMs) / 1000))
        return { allowed: false, retryAfterSeconds }
      }
      existing.count += 1
      return { allowed: true }
    },
  }
}

export function rateLimitedResponse(retryAfterSeconds = 60): Response {
  return new Response(
    JSON.stringify({
      error: "RateLimitExceeded",
      message: "Too many requests. Try again shortly.",
    }),
    {
      status: 429,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": String(retryAfterSeconds),
      },
    },
  )
}
