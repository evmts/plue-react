// Pure Fetch request handler for patterns.smithers.sh MCP + live studio sessions.
// Kept free of `cloudflare:workers` imports so Node tests and Cloudflare Workers
// execute the exact same router.
import { runCloud } from "./cloud-run.mjs"
import { liveRequest } from "./site/live-request.mjs"
import { handleMcpBody } from "./mcp.mjs"
import { generateSessionId, parseToken } from "./session-core.mjs"

const MAX_BODY_BYTES = 512 * 1024

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer"
}

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, X-Patterns-Session"
}

function jsonResponse(body, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...SECURITY_HEADERS,
      ...extra
    }
  })
}

async function readBodyBounded(request, maxBytes) {
  const length = Number(request.headers.get("Content-Length"))
  if (Number.isFinite(length) && length > maxBytes) return null
  if (!request.body) return ""
  const reader = request.body.getReader()
  const chunks = []
  let total = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    if (!value) continue
    total += value.byteLength
    if (total > maxBytes) {
      try { await reader.cancel() } catch {}
      return null
    }
    chunks.push(value)
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(combined)
}

function sameOrigin(request) {
  const origin = request.headers.get("Origin")
  if (!origin) return true
  return origin === new URL(request.url).origin
}

function clientKey(request) {
  return request.headers.get("CF-Connecting-IP") ?? "unknown"
}

async function checkLimit(limiter, key) {
  if (!limiter) return true
  try {
    const res = await limiter.limit({ key })
    return res.success
  } catch {
    return true
  }
}

function stubFor(env, sessionId) {
  const ns = env?.PATTERNS_SESSIONS
  if (!ns) throw new Error("PATTERNS_SESSIONS binding is unavailable.")
  return ns.get(ns.idFromName(sessionId))
}

function extractMcpToken(request, pathname) {
  const pathMatch = pathname.match(/^\/mcp\/s\/([^/]+)$/)
  if (pathMatch) {
    const raw = decodeURIComponent(pathMatch[1])
    return { token: raw, invalidFormat: parseToken(raw, "pms") === null }
  }
  const auth = request.headers.get("Authorization")
  if (auth) {
    const bearer = auth.match(/^Bearer\s+(.+)$/i)
    if (!bearer) return { token: null, invalidFormat: true }
    const raw = bearer[1].trim()
    return { token: raw, invalidFormat: parseToken(raw, "pms") === null }
  }
  const headerToken = request.headers.get("X-Patterns-Session")
  if (headerToken) {
    const raw = headerToken.trim()
    return { token: raw, invalidFormat: parseToken(raw, "pms") === null }
  }
  return { token: null, invalidFormat: false }
}

function extractBrowserToken(request) {
  const auth = request.headers.get("Authorization")
  const bearer = auth?.match(/^Bearer\s+(.+)$/i)
  return bearer ? bearer[1].trim() : null
}

async function handleMcpRequest(request, env, url) {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...SECURITY_HEADERS, ...CORS_HEADERS } })
  }
  if (request.method === "DELETE") {
    return new Response(null, { status: 204, headers: { ...SECURITY_HEADERS, ...CORS_HEADERS } })
  }
  if (request.method === "GET") {
    return new Response("Use POST with JSON-RPC 2.0 for Streamable HTTP MCP.", {
      status: 405,
      headers: { Allow: "POST, OPTIONS", ...SECURITY_HEADERS, ...CORS_HEADERS }
    })
  }
  if (request.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: { Allow: "POST, OPTIONS", ...SECURITY_HEADERS, ...CORS_HEADERS }
    })
  }

  if (!(await checkLimit(env?.MCP_LIMIT, "mcp:" + clientKey(request)))) {
    return jsonResponse(
      { code: "rate_limited", message: "Too many MCP requests. Try again shortly." },
      429,
      { "Retry-After": "60", ...CORS_HEADERS }
    )
  }

  const rawBody = await readBodyBounded(request, MAX_BODY_BYTES)
  if (rawBody === null) {
    return jsonResponse({ code: "payload_too_large", message: "MCP body exceeds 512 KB limit." }, 413, CORS_HEADERS)
  }

  const { token, invalidFormat } = extractMcpToken(request, url.pathname)
  if (invalidFormat) {
    return jsonResponse(
      { code: "unauthorized", message: "Malformed Flows MCP session token." },
      401,
      CORS_HEADERS
    )
  }

  const parsedToken = token ? parseToken(token, "pms") : null
  const origin = url.origin

  if (parsedToken) {
    if (!env?.PATTERNS_SESSIONS) {
      return jsonResponse(
        { code: "sessions_unavailable", message: "Live studio sessions are unavailable on this host." },
        503,
        CORS_HEADERS
      )
    }
    const stub = stubFor(env, parsedToken.sessionId)
    const verify = await stub.fetch("https://session.internal/verify-mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: parsedToken.secret })
    })
    if (!verify.ok) {
      return jsonResponse(
        { code: "unauthorized", message: "Invalid, revoked, or expired Flows MCP session token." },
        401,
        CORS_HEADERS
      )
    }

    const answer = await handleMcpBody(rawBody, {
      hasSession: true,
      callSession: async (command, args) => {
        const res = await stub.fetch("https://session.internal/invoke", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ secret: parsedToken.secret, command, args })
        })
        const data = await res.json()
        if (!data.ok) {
          const err = new Error(data.message ?? "Session command failed.")
          err.code = data.code ?? "session_error"
          if (data.extra) err.extra = data.extra
          throw err
        }
        return data.result
      }
    })
    if (answer.body === null) {
      return new Response(null, { status: answer.status, headers: { ...SECURITY_HEADERS, ...CORS_HEADERS } })
    }
    return jsonResponse(answer.body, answer.status, CORS_HEADERS)
  }

  // Headless MCP mode at POST /mcp (no session token required).
  const answer = await handleMcpBody(rawBody, {
    hasSession: false,
    createSession: env?.PATTERNS_SESSIONS
      ? async (initialFlow) => {
          if (!(await checkLimit(env?.SESSION_LIMIT, "session:" + clientKey(request)))) {
            const err = new Error("Too many sessions created. Try again in a minute.")
            err.code = "rate_limited"
            throw err
          }
          const sessionId = generateSessionId()
          const stub = stubFor(env, sessionId)
          const res = await stub.fetch("https://session.internal/init", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ sessionId, origin, initialFlow, seededByAgent: true })
          })
          const created = await res.json()
          if (!res.ok) throw new Error(created.message ?? "Could not create session.")
          return {
            sessionId: created.sessionId,
            studioUrl: `${origin}/?session=${created.sessionId}#claim=${created.browserToken}`,
            mcpEndpoint: `${origin}/mcp`,
            mcpSessionUrl: `${origin}/mcp/s/${created.mcpToken}`,
            mcpToken: created.mcpToken,
            expiresAt: created.expiresAt,
            flow: created.flow
          }
        }
      : undefined
  })

  if (answer.body === null) {
    return new Response(null, { status: answer.status, headers: { ...SECURITY_HEADERS, ...CORS_HEADERS } })
  }
  return jsonResponse(answer.body, answer.status, CORS_HEADERS)
}

async function handleSessionApi(request, env, url) {
  if (!sameOrigin(request)) {
    return jsonResponse({ code: "forbidden", message: "Cross-origin session requests are not allowed." }, 403)
  }
  if (!env?.PATTERNS_SESSIONS) {
    return jsonResponse({ code: "sessions_unavailable", message: "Sessions are unavailable." }, 503)
  }

  if (url.pathname === "/api/sessions") {
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "POST", ...SECURITY_HEADERS } })
    }
    if (!(await checkLimit(env?.SESSION_LIMIT, "session:" + clientKey(request)))) {
      return jsonResponse({ code: "rate_limited", message: "Too many sessions created. Try again shortly." }, 429, { "Retry-After": "60" })
    }
    const raw = await readBodyBounded(request, MAX_BODY_BYTES)
    if (raw === null) return jsonResponse({ code: "payload_too_large", message: "Body exceeds 512 KB." }, 413)
    let initialFlow
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw)
        initialFlow = parsed?.flow
      } catch {
        return jsonResponse({ code: "invalid_json", message: "Body must be JSON." }, 400)
      }
    }
    const sessionId = generateSessionId()
    const stub = stubFor(env, sessionId)
    const res = await stub.fetch("https://session.internal/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId, origin: url.origin, initialFlow, seededByAgent: false })
    })
    const created = await res.json()
    if (!res.ok) return jsonResponse({ code: "invalid_flow", message: created.message ?? "Invalid flow." }, 400)
    return jsonResponse({
      sessionId: created.sessionId,
      browserToken: created.browserToken,
      mcpToken: created.mcpToken,
      mcpEndpoint: `${url.origin}/mcp`,
      mcpSessionUrl: `${url.origin}/mcp/s/${created.mcpToken}`,
      expiresAt: created.expiresAt
    }, 201)
  }

  const wsMatch = url.pathname.match(/^\/api\/sessions\/([a-f0-9]{24})\/ws$/)
  if (wsMatch) {
    if (request.method !== "GET") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET", ...SECURITY_HEADERS } })
    }
    const stub = stubFor(env, wsMatch[1])
    return stub.fetch(new Request("https://session.internal/ws", {
      method: "GET",
      headers: request.headers
    }))
  }

  const rotateMatch = url.pathname.match(/^\/api\/sessions\/([a-f0-9]{24})\/rotate$/)
  if (rotateMatch) {
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "POST", ...SECURITY_HEADERS } })
    }
    const parsed = parseToken(extractBrowserToken(request), "pmb")
    if (!parsed || parsed.sessionId !== rotateMatch[1]) {
      return jsonResponse({ code: "unauthorized", message: "Missing or invalid browser session token." }, 401)
    }
    const stub = stubFor(env, rotateMatch[1])
    const res = await stub.fetch("https://session.internal/rotate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: parsed.secret })
    })
    const data = await res.json()
    if (!res.ok) return jsonResponse(data, res.status)
    return jsonResponse({
      ...data,
      mcpEndpoint: `${url.origin}/mcp`,
      mcpSessionUrl: `${url.origin}/mcp/s/${data.mcpToken}`
    })
  }

  const sessionMatch = url.pathname.match(/^\/api\/sessions\/([a-f0-9]{24})$/)
  if (sessionMatch) {
    if (request.method !== "DELETE") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "DELETE", ...SECURITY_HEADERS } })
    }
    const parsed = parseToken(extractBrowserToken(request), "pmb")
    if (!parsed || parsed.sessionId !== sessionMatch[1]) {
      return jsonResponse({ code: "unauthorized", message: "Missing or invalid browser session token." }, 401)
    }
    const stub = stubFor(env, sessionMatch[1])
    const res = await stub.fetch("https://session.internal/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: parsed.secret })
    })
    return jsonResponse(await res.json(), res.status)
  }

  return jsonResponse({ code: "not_found", message: "Not found." }, 404)
}

export async function handleRequest(request, env = {}) {
  const url = new URL(request.url)
  if (url.pathname === "/api/sessions/cloud/run") {
    if (request.method !== "POST" || url.search || request.headers.get("origin") !== url.origin ||
      request.headers.get("content-type") !== "application/json") return jsonResponse({}, 403)
    const authorization = request.headers.get("authorization")
    if (!authorization || !/^Bearer [a-zA-Z0-9._~-]{1,4096}$/.test(authorization)) return jsonResponse({}, 401)
    if (!await checkLimit(env.SESSION_LIMIT, clientKey(request))) return jsonResponse({}, 429)
    const raw = await readBodyBounded(request, 8192)
    if (raw === null) return jsonResponse({}, 413)
    let workspace, payload
    try {
      const body = JSON.parse(raw)
      if (typeof body.workspace !== "string" || !/^cloud-[a-zA-Z0-9_-]{1,120}$/.test(body.workspace) ||
        Object.keys(body).sort().join(",") !== "id,input,workspace") return jsonResponse({}, 400)
      workspace = body.workspace
      payload = liveRequest(body.id, body.input)
    } catch { return jsonResponse({}, 400) }
    try {
      const result = await runCloud(env, authorization, workspace, payload, request.signal)
      return jsonResponse(result.receipt ?? {}, result.status)
    } catch { return jsonResponse({}, 502) }
  }
  if (url.pathname === "/mcp" || url.pathname.startsWith("/mcp/s/")) {
    return handleMcpRequest(request, env, url)
  }
  if (url.pathname === "/api/sessions" || url.pathname.startsWith("/api/sessions/")) {
    return handleSessionApi(request, env, url)
  }
  // Keep session traffic on its original origin, including token-bearing MCP URLs.
  // A cutover is enabled only after verifying the new hostname and assets.
  if (request.method === "GET" || request.method === "HEAD") {
    // Cloudflare Assets canonicalizes .html to the extensionless path. Local
    // drafts must still be readable on the original origin after cutover.
    if (["/recover", "/recover/", "/recover.html"].includes(url.pathname)) {
      if (!env.ASSETS) return new Response("Not found", { status: 404, headers: SECURITY_HEADERS })
      const res = await env.ASSETS.fetch(request)
      const headers = new Headers(res.headers)
      headers.set("Cache-Control", "no-store, no-transform")
      headers.set("Referrer-Policy", "no-referrer")
      headers.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
      return new Response(res.body, { status: res.status, headers })
    }
    if (url.hostname === "patterns.smithers.sh" && env.FLOWS_SITE_DOMAIN === "flows.smithers.sh"
      && !url.searchParams.has("session")
      && !/\.(?:mjs|css|woff2|svg)$/.test(url.pathname)) {
      url.hostname = env.FLOWS_SITE_DOMAIN
      url.protocol = "https:"
      url.port = ""
      return new Response(null, { status: 307, headers: { ...SECURITY_HEADERS, Location: url.href } })
    }
    if (env.ASSETS) return env.ASSETS.fetch(request)
  }
  return new Response("Not found", { status: 404, headers: SECURITY_HEADERS })
}
