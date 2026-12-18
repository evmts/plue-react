import { Effect } from "effect"
import type { User, UserRole } from "../src/protocol/Schemas.ts"

export interface AuthUpstreamFetcher {
  readonly fetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
}

export interface AuthConfig {
  readonly sessionSecret: string
  readonly githubClientId?: string
  readonly githubClientSecret?: string
  readonly chatApi?: AuthUpstreamFetcher
  readonly maintainerLogins: ReadonlySet<string>
  readonly allowDevLogin: boolean
}

export const isAuthFetcher = (v: unknown): v is AuthUpstreamFetcher =>
  typeof v === "object" && v !== null && typeof (v as { fetch?: unknown }).fetch === "function"

export const workerAuthConfig = (env: Readonly<Record<string, unknown>>): AuthConfig => {
  const secret = env["SESSION_SECRET"]
  if (typeof secret !== "string" || secret.length === 0) throw new Error("Worker session signing secret is unavailable")
  const ghClientId =
    typeof env["GITHUB_CLIENT_ID"] === "string" && env["GITHUB_CLIENT_ID"].length > 0
      ? env["GITHUB_CLIENT_ID"]
      : undefined
  const ghClientSecret =
    typeof env["GITHUB_CLIENT_SECRET"] === "string" && env["GITHUB_CLIENT_SECRET"].length > 0
      ? env["GITHUB_CLIENT_SECRET"]
      : undefined
  const chatApi = isAuthFetcher(env["CHAT_API"]) ? env["CHAT_API"] : undefined
  const maintainersRaw =
    typeof env["MAINTAINER_LOGINS"] === "string"
      ? env["MAINTAINER_LOGINS"]
      : "will,williamcory,evmts,fucory,roninjin10"

  return {
    sessionSecret: secret,
    ...(ghClientId ? { githubClientId: ghClientId } : {}),
    ...(ghClientSecret ? { githubClientSecret: ghClientSecret } : {}),
    ...(chatApi ? { chatApi } : {}),
    maintainerLogins: new Set(
      maintainersRaw
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean),
    ),
    allowDevLogin: env["AUTH_DEV_MODE"] === "true" && !ghClientId && !chatApi,
  }
}

const COOKIE_NAME = "smithers_sh_session"
const OAUTH_STATE_COOKIE_NAME_INSECURE = "sh_oauth_state"
const OAUTH_STATE_COOKIE_NAME_SECURE = "__Host-sh_oauth_state"
const encoder = new TextEncoder()

const constantTimeEqual = (a: string, b: string): boolean => {
  const aBytes = encoder.encode(a)
  const bBytes = encoder.encode(b)
  if (aBytes.length !== bBytes.length || aBytes.length === 0) return false
  let diff = 0
  for (let i = 0; i < aBytes.length; i++) diff |= aBytes[i]! ^ bBytes[i]!
  return diff === 0
}

const toBase64Url = (bytes: Uint8Array): string => {
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

const fromBase64Url = (str: string): Uint8Array => {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4)
  const bin = atob(padded)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

const hmacKey = (secret: string) =>
  crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  )

export const signUserToken = (
  user: User,
  secret: string,
  ttlSeconds = 30 * 24 * 3600,
  purpose: "session" | "delegated" = "session",
): Effect.Effect<string> =>
  Effect.promise(async () => {
    const payload = {
      ...user,
      purpose,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    }
    const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)))
    const key = await hmacKey(secret)
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payloadB64)))
    return `${payloadB64}.${toBase64Url(sig)}`
  })

export const verifyUserToken = (
  token: string,
  secret: string,
  requiredPurpose?: "session",
): Effect.Effect<User | null> =>
  Effect.promise(async () => {
    const dot = token.indexOf(".")
    if (dot <= 0) return null
    const payloadB64 = token.slice(0, dot)
    const sigB64 = token.slice(dot + 1)
    try {
      const key = await hmacKey(secret)
      const sigBytes = fromBase64Url(sigB64)
      const sigBuf = new Uint8Array(sigBytes.byteLength)
      sigBuf.set(sigBytes)
      const ok = await crypto.subtle.verify("HMAC", key, sigBuf, encoder.encode(payloadB64))
      if (!ok) return null
      const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64))) as {
        id?: string
        login?: string
        avatarUrl?: string
        role?: UserRole
        exp?: number
        purpose?: string
      }
      if (!parsed.id || !parsed.login || !parsed.role || (requiredPurpose && parsed.purpose !== requiredPurpose)) return null
      if (typeof parsed.exp === "number" && parsed.exp < Math.floor(Date.now() / 1000)) return null
      return {
        id: parsed.id,
        login: parsed.login,
        avatarUrl: parsed.avatarUrl ?? "",
        role: parsed.role === "maintainer" ? "maintainer" : "user",
      }
    } catch {
      return null
    }
  })

const readCookie = (request: Request, name: string): string | null => {
  const header = request.headers.get("cookie")
  if (!header) return null
  for (const part of header.split(";")) {
    const eq = part.indexOf("=")
    if (eq <= 0) continue
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim())
      } catch {
        return null
      }
    }
  }
  return null
}

const authenticateViaChatApi = (
  request: Request,
  config: AuthConfig,
): Effect.Effect<User | null | undefined> =>
  Effect.promise(async () => {
    if (!config.chatApi) return null
    const cookie = request.headers.get("cookie")
    if (!cookie) return null
    try {
      const origin = new URL(request.url).origin
      const res = await config.chatApi.fetch(
        new Request(`${origin}/api/auth/session`, {
          method: "GET",
          headers: { cookie },
        }),
      )
      if (!res.ok) {
        console.warn(
          JSON.stringify({
            ts: new Date().toISOString(),
            level: "warn",
            event: "auth.chat_api_non_ok",
            status: res.status,
          }),
        )
        return undefined
      }
      const data = (await res.json()) as {
        signedIn?: boolean
        personId?: string
        login?: string
        role?: string | null
      }
      if (data.signedIn === false) return null
      if (data.signedIn !== true || typeof data.login !== "string" || !data.login || typeof data.personId !== "string" || !data.personId) {
        console.warn(JSON.stringify({ event: "auth.chat_api_invalid_session" }))
        return undefined
      }
      const isMaint =
        data.role === "admin" ||
        data.role === "maintainer" ||
        config.maintainerLogins.has(data.login.toLowerCase())
      return {
        id: `gh:${data.personId}`,
        personId: data.personId,
        login: data.login,
        avatarUrl: `https://github.com/${encodeURIComponent(data.login)}.png?size=64`,
        role: isMaint ? "maintainer" : "user",
      } satisfies User
    } catch (err) {
      console.error(
        JSON.stringify({
          ts: new Date().toISOString(),
          level: "error",
          event: "auth.chat_api_exception",
          reason: err instanceof SyntaxError ? "invalid_json" : "upstream_failure",
        }),
      )
      return undefined
    }
  })

export const oauthStateCookieName = (secure: boolean): string =>
  secure ? OAUTH_STATE_COOKIE_NAME_SECURE : OAUTH_STATE_COOKIE_NAME_INSECURE

export const readOAuthStateCookie = (request: Request, secure: boolean): string | null =>
  readCookie(request, oauthStateCookieName(secure))

export const oauthStateCookieHeader = (nonce: string, secure: boolean, maxAge = 600): string =>
  `${oauthStateCookieName(secure)}=${encodeURIComponent(nonce)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`

export const clearOAuthStateCookieHeader = (secure: boolean): string =>
  `${oauthStateCookieName(secure)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`

export const signOAuthState = (
  nonce: string,
  returnTo: string,
  secret: string,
  ttlSeconds = 600,
): Effect.Effect<string> =>
  Effect.promise(async () => {
    const payload = {
      nonce,
      returnTo,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    }
    const payloadB64 = toBase64Url(encoder.encode(JSON.stringify(payload)))
    const key = await hmacKey(secret)
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payloadB64)))
    return `${payloadB64}.${toBase64Url(sig)}`
  })

export const verifyOAuthState = (
  state: string,
  expectedNonce: string,
  secret: string,
): Effect.Effect<{ readonly returnTo: string } | null> =>
  Effect.promise(async () => {
    const dot = state.indexOf(".")
    if (dot <= 0) return null
    const payloadB64 = state.slice(0, dot)
    const sigB64 = state.slice(dot + 1)
    try {
      const key = await hmacKey(secret)
      const sigBytes = fromBase64Url(sigB64)
      const sigBuf = new Uint8Array(sigBytes.byteLength)
      sigBuf.set(sigBytes)
      const ok = await crypto.subtle.verify("HMAC", key, sigBuf, encoder.encode(payloadB64))
      if (!ok) return null
      const parsed = JSON.parse(new TextDecoder().decode(fromBase64Url(payloadB64))) as {
        nonce?: unknown
        returnTo?: unknown
        exp?: unknown
      }
      if (typeof parsed.nonce !== "string" || !constantTimeEqual(parsed.nonce, expectedNonce)) return null
      if (typeof parsed.exp !== "number" || parsed.exp < Math.floor(Date.now() / 1000)) return null
      return { returnTo: typeof parsed.returnTo === "string" ? parsed.returnTo : "/app" }
    } catch {
      return null
    }
  })

/** A failed upstream read is undefined. A verified sign-out is null. */
export const lookupSession = (
  request: Request,
  config: AuthConfig,
): Effect.Effect<User | null | undefined> =>
  Effect.gen(function* () {
    const authz = request.headers.get("authorization")
    if (authz && authz.toLowerCase().startsWith("bearer ")) {
      const bearer = authz.slice(7).trim()
      return yield* verifyUserToken(bearer, config.sessionSecret)
    }
    const cookie = readCookie(request, COOKIE_NAME)
    if (cookie) {
      const verified = yield* verifyUserToken(cookie, config.sessionSecret, "session")
      if (verified) return verified
    }
    if (config.chatApi) {
      return yield* authenticateViaChatApi(request, config)
    }
    return null
  })

export const authenticateRequest = (request: Request, config: AuthConfig): Effect.Effect<User | null> =>
  lookupSession(request, config).pipe(Effect.map(user => user ?? null))

/** Interactive session auth required for minting delegated tokens or hub tokens. Rejects delegated tokens and cross-site origins. */
export const authenticateSessionRequest = (request: Request, config: AuthConfig): Effect.Effect<User | null> =>
  Effect.gen(function* () {
    const url = new URL(request.url)
    const secFetchSite = request.headers.get("sec-fetch-site")
    const origin = request.headers.get("origin")
    if (secFetchSite === "cross-site" || (origin !== null && origin !== url.origin)) {
      return null
    }
    const authz = request.headers.get("authorization")
    if (authz && authz.toLowerCase().startsWith("bearer ")) {
      const bearer = authz.slice(7).trim()
      return yield* verifyUserToken(bearer, config.sessionSecret, "session")
    }
    const cookie = readCookie(request, COOKIE_NAME)
    if (cookie) {
      const verified = yield* verifyUserToken(cookie, config.sessionSecret, "session")
      if (verified) return verified
    }
    if (config.chatApi) {
      return (yield* authenticateViaChatApi(request, config)) ?? null
    }
    return null
  })

/** People merge (AGENTS.md trust boundary, rulings M-47/BR-7). Delegated tokens never become person sessions. */
export const authenticatePersonMergeRequest = (request: Request, config: AuthConfig): Effect.Effect<User | null> =>
  Effect.gen(function* () {
    const url = new URL(request.url)
    if (request.headers.has("authorization") || url.searchParams.has("token") ||
        request.headers.get("origin") !== url.origin || request.headers.get("sec-fetch-site") === "cross-site") return null
    const cookie = readCookie(request, COOKIE_NAME)
    if (cookie) return yield* verifyUserToken(cookie, config.sessionSecret, "session")
    return (yield* authenticateViaChatApi(request, config)) ?? null
  })

export const sessionCookieHeader = (token: string, secure: boolean, maxAge = 30 * 24 * 3600): string =>
  `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`

export const clearSessionCookieHeader = (secure: boolean): string =>
  `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? "; Secure" : ""}`

export const resolveRole = (login: string, config: AuthConfig): UserRole =>
  config.maintainerLogins.has(login.toLowerCase()) ? "maintainer" : "user"

export const exchangeGitHubCode = (
  code: string,
  config: AuthConfig,
): Effect.Effect<User, Error> =>
  Effect.tryPromise({
    try: async () => {
      if (!config.githubClientId || !config.githubClientSecret) {
        throw new Error("GitHub OAuth is not configured.")
      }
      const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          client_id: config.githubClientId,
          client_secret: config.githubClientSecret,
          code,
        }),
      })
      const tokenJson = (await tokenRes.json()) as { access_token?: string; error_description?: string }
      if (!tokenJson.access_token) {
        throw new Error(tokenJson.error_description ?? "GitHub OAuth token exchange failed")
      }
      const userRes = await fetch("https://api.github.com/user", {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${tokenJson.access_token}`,
          "user-agent": "smithers-sh/0.1",
        },
      })
      if (!userRes.ok) {
        throw new Error(`GitHub user lookup failed (${userRes.status})`)
      }
      const gh = (await userRes.json()) as {
        id: number
        login: string
        avatar_url?: string
      }
      return {
        id: `gh:${gh.id}`,
        login: gh.login,
        avatarUrl: gh.avatar_url ?? "",
        role: resolveRole(gh.login, config),
      } satisfies User
    },
    catch: (e) => (e instanceof Error ? e : new Error(String(e))),
  })
