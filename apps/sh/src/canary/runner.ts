import { DEFAULT_CANARY_PROBES } from "./probes.ts"
import type {
  CanaryCounts,
  CanaryFailureKind,
  CanaryFetch,
  CanaryReport,
  CanaryResponseLike,
  CanaryRunOptions,
  ProbeContext,
  ProbeDefinition,
  ProbeResult,
} from "./types.ts"

const DEFAULT_CONCURRENCY = 6
const PINNED_CLI_PATTERN = /smithers-ci@(\d+\.\d+\.\d+(?:-[\w-]+(?:\.[\w-]+)*)?)\s+--commits 10\b/

const PROXY_ERROR_TITLES = [
  "<title>502 bad gateway</title>",
  "<title>502 server error</title>",
  "<title>503 service unavailable</title>",
  "<title>504 gateway timeout</title>",
  "<title>attention required! | cloudflare</title>",
  "<title>just a moment...</title>",
]

const CLOUDFLARE_MARKERS = [
  "cf-error-details",
  "cf-error-code",
  "cloudflare ray id:",
]

const CLOUDFLARE_CODE_RE = /\bError\s+(?:10\d{2}|52\d)\b/

/** Detects Cloudflare interstitials, 5xx origin pages, and challenge responses. */
export const detectProxyErrorPage = (
  status: number,
  headers: CanaryResponseLike["headers"],
  body: string,
): string | null => {
  const mitigated = headers.get("cf-mitigated")
  if (mitigated && mitigated.toLowerCase() === "challenge") {
    return "Blocked by Cloudflare challenge (cf-mitigated: challenge)"
  }
  const lower = body.toLowerCase()
  for (const title of PROXY_ERROR_TITLES) {
    if (lower.includes(title)) {
      return `Origin/proxy error page detected (${title.replace(/<\/?title>/g, "")})`
    }
  }
  for (const marker of CLOUDFLARE_MARKERS) {
    if (lower.includes(marker)) {
      return `Cloudflare error marker detected (${marker})`
    }
  }
  const codeMatch = CLOUDFLARE_CODE_RE.exec(body)
  if (codeMatch && status >= 400) {
    return `Cloudflare error page detected (${codeMatch[0]})`
  }
  return null
}

const isTimeoutError = (error: unknown): boolean => {
  if (!(error instanceof Error)) return false
  if (error.name === "TimeoutError" || error.name === "AbortError") return true
  return /\b(?:timed?\s*out|timeout|aborted)\b/i.test(error.message)
}

const expectedStatusMatches = (status: number, expected: number | ReadonlyArray<number>): boolean =>
  Array.isArray(expected) ? expected.includes(status) : status === expected

const formatExpectedStatus = (expected: number | ReadonlyArray<number>): string =>
  Array.isArray(expected) ? expected.join(" | ") : String(expected)

const buildDiagnostic = (message: string, hint?: string): string =>
  hint ? `${message} — ${hint}` : message

const defaultFetch: CanaryFetch = (url, init) => {
  const requestInit: RequestInit = {}
  if (init?.method !== undefined) requestInit.method = init.method
  if (init?.headers !== undefined) requestInit.headers = init.headers
  if (init?.body !== undefined) requestInit.body = init.body
  if (init?.redirect !== undefined) requestInit.redirect = init.redirect
  if (init?.signal !== undefined) requestInit.signal = init.signal
  return fetch(url, requestInit)
}

const cancelBodyQuietly = async (res: CanaryResponseLike): Promise<void> => {
  try {
    await res.body?.cancel()
  } catch {
    // Ignore stream cancellation errors after headers are inspected.
  }
}

const mapWithConcurrency = async <A, B>(
  items: ReadonlyArray<A>,
  limit: number,
  fn: (item: A) => Promise<B>,
): Promise<Array<B>> => {
  const results = new Array<B>(items.length)
  let nextIndex = 0
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex++
      const item = items[idx]
      if (item !== undefined) {
        results[idx] = await fn(item)
      }
    }
  }
  const workerCount = Math.max(1, Math.min(limit, items.length))
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  return results
}

const checkRedirectLocation = (
  baseUrl: string,
  rawLocation: string | null,
  expected: string | RegExp | undefined,
  allowInsecure: boolean,
): { readonly ok: true; readonly resolved: string } | { readonly ok: false; readonly error: string } => {
  if (!rawLocation || rawLocation.trim() === "") {
    return { ok: false, error: "Redirect response missing Location header" }
  }
  let resolved: URL
  try {
    resolved = new URL(rawLocation, baseUrl)
  } catch {
    return { ok: false, error: `Invalid redirect Location header: ${rawLocation}` }
  }
  if (!allowInsecure && resolved.protocol !== "https:") {
    return { ok: false, error: `Redirect downgraded protocol to ${resolved.protocol} (${resolved.toString()})` }
  }
  if (expected !== undefined) {
    const target = resolved.toString()
    const matches = typeof expected === "string"
      ? target === expected || resolved.pathname === expected
      : expected.test(target)
    if (!matches) {
      return { ok: false, error: `Redirect Location ${target} did not match expected ${String(expected)}` }
    }
  }
  return { ok: true, resolved: resolved.toString() }
}

const followRedirectTarget = async (
  startUrl: string,
  probe: ProbeDefinition,
  ctx: ProbeContext,
  timeoutMs: number,
  allowInsecure: boolean,
): Promise<string | null> => {
  const visited = new Set<string>([probe.url])
  let current = startUrl
  for (let hop = 0; hop < 4; hop++) {
    if (visited.has(current)) {
      return `Redirect loop detected at ${current}`
    }
    visited.add(current)
    const res = await ctx.fetch(current, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location")
      await cancelBodyQuietly(res)
      const check = checkRedirectLocation(current, loc, undefined, allowInsecure)
      if (!check.ok) return check.error
      current = check.resolved
      continue
    }
    const body = await res.text()
    if (res.status !== 200) {
      return `Redirect destination ${current} returned HTTP ${res.status}`
    }
    const proxyErr = detectProxyErrorPage(res.status, res.headers, body)
    if (proxyErr) return `Redirect destination ${current}: ${proxyErr}`
    if (body.trim().length === 0) {
      return `Redirect destination ${current} returned empty body`
    }
    return null
  }
  return `Redirect chain exceeded 4 hops starting from ${probe.url}`
}

const verifyTarballHead = async (
  tarballUrl: string,
  ctx: ProbeContext,
  timeoutMs: number,
  allowInsecure: boolean,
): Promise<string | null> => {
  let parsed: URL
  try {
    parsed = new URL(tarballUrl)
  } catch {
    return `Invalid npm dist.tarball URL: ${tarballUrl}`
  }
  if (!allowInsecure && parsed.protocol !== "https:") {
    return `Non-HTTPS npm tarball URL: ${tarballUrl}`
  }
  const headRes = await ctx.fetch(tarballUrl, {
    method: "HEAD",
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  })
  await cancelBodyQuietly(headRes)
  if (headRes.status !== 200) {
    return `Tarball ${tarballUrl} returned HTTP ${headRes.status}`
  }
  return null
}

const validateNpmMetadata = async (
  probe: ProbeDefinition,
  data: unknown,
  ctx: ProbeContext,
  timeoutMs: number,
  allowInsecure: boolean,
): Promise<{ readonly error: string | null; readonly version?: string | undefined }> => {
  const spec = probe.npmSpec
  if (!spec) return { error: null }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return { error: `Invalid npm JSON metadata for ${spec.packageName}@${spec.distTag}` }
  }
  const doc = data as Record<string, unknown>
  if (doc["name"] !== spec.packageName) {
    return { error: `Unexpected package name ${String(doc["name"])} (expected ${spec.packageName})` }
  }
  const version = typeof doc["version"] === "string" ? doc["version"] : ""
  if (!version) {
    return { error: `Missing version field on ${spec.packageName}@${spec.distTag}` }
  }
  if (spec.disallowZeroVersion && (version === "0.0.0" || version.startsWith("0.0.0-"))) {
    return { error: `${spec.packageName}@${spec.distTag} is stuck on placeholder version ${version}`, version }
  }
  if (spec.expectedBin) {
    const bin = doc["bin"]
    const binMap = typeof bin === "object" && bin !== null && !Array.isArray(bin)
      ? (bin as Record<string, unknown>)
      : null
    const binEntry = binMap ? binMap[spec.expectedBin] : undefined
    if (typeof binEntry !== "string" || binEntry.trim() === "") {
      return {
        error: `Missing bin["${spec.expectedBin}"] on ${spec.packageName}@${spec.distTag} (${version})`,
        version,
      }
    }
  }
  if (spec.matchCliVersionFromProbeId) {
    const cliResult = ctx.resultsById.get(spec.matchCliVersionFromProbeId)
    const cliVersion = cliResult?.meta?.["version"]
    if (typeof cliVersion === "string" && cliVersion.length > 0) {
      if (version !== cliVersion) {
        return {
          error: `${spec.packageName}@${spec.distTag} (${version}) does not match @smthrs/cli@${spec.distTag} (${cliVersion})`,
          version,
        }
      }
      const deps = doc["dependencies"]
      const depMap = typeof deps === "object" && deps !== null && !Array.isArray(deps)
        ? (deps as Record<string, unknown>)
        : null
      const pinnedCli = depMap?.["@smthrs/cli"]
      if (pinnedCli !== cliVersion) {
        return {
          error: `${spec.packageName}@${spec.distTag} pins @smthrs/cli=${String(pinnedCli)} instead of ${cliVersion}`,
          version,
        }
      }
    }
  }
  if (spec.checkTarball) {
    const dist = doc["dist"]
    const distMap = typeof dist === "object" && dist !== null && !Array.isArray(dist)
      ? (dist as Record<string, unknown>)
      : null
    const tarball = typeof distMap?.["tarball"] === "string" ? distMap["tarball"] : ""
    if (!tarball) {
      return { error: `Missing dist.tarball on ${spec.packageName}@${spec.distTag} (${version})`, version }
    }
    const tarballErr = await verifyTarballHead(tarball, ctx, timeoutMs, allowInsecure)
    if (tarballErr) {
      return { error: tarballErr, version }
    }
  }
  return { error: null, version }
}

const makeFailure = (
  probe: ProbeDefinition,
  durationMs: number,
  slaMs: number,
  failureKind: CanaryFailureKind,
  error: string,
  extra?: Partial<ProbeResult>,
): ProbeResult => ({
  id: probe.id,
  name: probe.name,
  group: probe.group,
  url: probe.url,
  critical: probe.critical ?? true,
  ok: false,
  status: extra?.status ?? null,
  durationMs,
  slaMs,
  slaBreached: durationMs > slaMs,
  timedOut: failureKind === "timeout",
  failureKind,
  error: buildDiagnostic(error, probe.diagnosticHint),
  ...(extra?.redirectLocation !== undefined ? { redirectLocation: extra.redirectLocation } : {}),
  ...(extra?.contentLength !== undefined ? { contentLength: extra.contentLength } : {}),
  ...(extra?.meta !== undefined ? { meta: extra.meta } : {}),
})

/** Executes a single canary probe with strict status, proxy-error, content, redirect, and SLA validation. */
export const executeProbe = async (
  probe: ProbeDefinition,
  ctx: ProbeContext,
  options: {
    readonly perfNow: () => number
    readonly timeoutOverrideMs?: number | undefined
    readonly slaOverrideMs?: number | undefined
    readonly allowInsecureForTests?: boolean | undefined
    readonly tlsCheck?: CanaryRunOptions["tlsCheck"] | undefined
    readonly mutableBodiesByUrl: Map<string, string>
  },
): Promise<ProbeResult> => {
  const timeoutMs = options.timeoutOverrideMs ?? probe.timeoutMs
  const slaMs = options.slaOverrideMs ?? probe.slaMs
  const allowInsecure = options.allowInsecureForTests ?? false
  const started = options.perfNow()

  if (probe.kind === "tls") {
    const host = probe.tlsHost ?? new URL(probe.url).hostname
    if (!options.tlsCheck) {
      return {
        id: probe.id,
        name: probe.name,
        group: probe.group,
        url: probe.url,
        critical: probe.critical ?? true,
        ok: true,
        status: null,
        durationMs: Math.max(0, Math.round(options.perfNow() - started)),
        slaMs,
        slaBreached: false,
        timedOut: false,
        meta: { skipped: true, reason: "tls_socket_check_unavailable_in_worker" },
      }
    }
    try {
      const tls = await options.tlsCheck(host, timeoutMs)
      const durationMs = Math.max(0, Math.round(options.perfNow() - started))
      const minDays = probe.minTlsDaysRemaining ?? 14
      if (!tls.ok) {
        return makeFailure(probe, durationMs, slaMs, "tls_error", tls.error ?? `TLS check failed for ${host}`)
      }
      if (tls.daysRemaining !== null && tls.daysRemaining < minDays) {
        return makeFailure(
          probe,
          durationMs,
          slaMs,
          "tls_error",
          `TLS certificate for ${host} expires in ${tls.daysRemaining} days (min ${minDays} days)`,
          { meta: { daysRemaining: tls.daysRemaining } },
        )
      }
      if (durationMs > slaMs) {
        return makeFailure(
          probe,
          durationMs,
          slaMs,
          "latency_sla",
          `TLS handshake ${durationMs}ms exceeded SLA ${slaMs}ms`,
          { meta: { daysRemaining: tls.daysRemaining } },
        )
      }
      return {
        id: probe.id,
        name: probe.name,
        group: probe.group,
        url: probe.url,
        critical: probe.critical ?? true,
        ok: true,
        status: null,
        durationMs,
        slaMs,
        slaBreached: false,
        timedOut: false,
        meta: {
          daysRemaining: tls.daysRemaining,
          ...(tls.protocol !== undefined ? { protocol: tls.protocol } : {}),
          ...(tls.validTo !== undefined ? { validTo: tls.validTo } : {}),
        },
      }
    } catch (err) {
      const durationMs = Math.max(0, Math.round(options.perfNow() - started))
      const kind: CanaryFailureKind = isTimeoutError(err) ? "timeout" : "tls_error"
      const message = err instanceof Error ? err.message : String(err)
      return makeFailure(probe, durationMs, slaMs, kind, message)
    }
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(probe.url)
  } catch {
    return makeFailure(probe, 0, slaMs, "network", `Invalid probe URL: ${probe.url}`)
  }
  if (!allowInsecure && parsedUrl.protocol !== "https:") {
    return makeFailure(probe, 0, slaMs, "tls_error", `Non-HTTPS URL refused: ${probe.url}`)
  }

  if (probe.kind === "pinned-cli") {
    try {
      let html = options.mutableBodiesByUrl.get(probe.url)
      let status: number | null = html !== undefined ? 200 : null
      if (html === undefined) {
        const pageRes = await ctx.fetch(probe.url, {
          method: "GET",
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        })
        status = pageRes.status
        html = await pageRes.text()
        if (pageRes.status !== 200) {
          const durationMs = Math.max(0, Math.round(options.perfNow() - started))
          return makeFailure(probe, durationMs, slaMs, "http_status", `Homepage returned HTTP ${pageRes.status}`, { status })
        }
        options.mutableBodiesByUrl.set(probe.url, html)
      }
      const match = PINNED_CLI_PATTERN.exec(html)
      if (!match?.[1]) {
        const durationMs = Math.max(0, Math.round(options.perfNow() - started))
        return makeFailure(probe, durationMs, slaMs, "content_mismatch", "Homepage missing pinned `smithers-ci@<version> --commits 10` command", { status })
      }
      const pinnedVersion = match[1]
      const pkgUrl = `https://registry.npmjs.org/smithers-ci/${pinnedVersion}`
      const pkgRes = await ctx.fetch(pkgUrl, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (pkgRes.status !== 200) {
        const durationMs = Math.max(0, Math.round(options.perfNow() - started))
        await cancelBodyQuietly(pkgRes)
        return makeFailure(
          probe,
          durationMs,
          slaMs,
          "npm_contract",
          `Pinned smithers-ci@${pinnedVersion} returned HTTP ${pkgRes.status} from npm`,
          { status: pkgRes.status },
        )
      }
      const doc = (await pkgRes.json()) as Record<string, unknown>
      const bin = typeof doc["bin"] === "object" && doc["bin"] !== null
        ? (doc["bin"] as Record<string, unknown>)["smithers-ci"]
        : undefined
      if (typeof bin !== "string" || bin.trim() === "") {
        const durationMs = Math.max(0, Math.round(options.perfNow() - started))
        return makeFailure(
          probe,
          durationMs,
          slaMs,
          "npm_contract",
          `Pinned smithers-ci@${pinnedVersion} is missing bin["smithers-ci"]`,
          { status: 200, meta: { version: pinnedVersion } },
        )
      }
      const dist = typeof doc["dist"] === "object" && doc["dist"] !== null
        ? (doc["dist"] as Record<string, unknown>)
        : null
      const tarball = typeof dist?.["tarball"] === "string" ? dist["tarball"] : ""
      if (!tarball) {
        const durationMs = Math.max(0, Math.round(options.perfNow() - started))
        return makeFailure(probe, durationMs, slaMs, "npm_contract", `Pinned smithers-ci@${pinnedVersion} missing dist.tarball`, {
          status: 200,
          meta: { version: pinnedVersion },
        })
      }
      const tarballErr = await verifyTarballHead(tarball, ctx, timeoutMs, allowInsecure)
      const durationMs = Math.max(0, Math.round(options.perfNow() - started))
      if (tarballErr) {
        return makeFailure(probe, durationMs, slaMs, "npm_contract", tarballErr, {
          status: 200,
          meta: { version: pinnedVersion },
        })
      }
      if (durationMs > slaMs) {
        return makeFailure(probe, durationMs, slaMs, "latency_sla", `Latency ${durationMs}ms exceeded SLA ${slaMs}ms`, {
          status: 200,
          meta: { version: pinnedVersion },
        })
      }
      return {
        id: probe.id,
        name: probe.name,
        group: probe.group,
        url: pkgUrl,
        critical: probe.critical ?? true,
        ok: true,
        status: 200,
        durationMs,
        slaMs,
        slaBreached: false,
        timedOut: false,
        meta: { version: pinnedVersion },
      }
    } catch (err) {
      const durationMs = Math.max(0, Math.round(options.perfNow() - started))
      const kind: CanaryFailureKind = isTimeoutError(err) ? "timeout" : "network"
      return makeFailure(probe, durationMs, slaMs, kind, err instanceof Error ? err.message : String(err))
    }
  }

  try {
    const headers: Record<string, string> = {
      "user-agent": "smithers-canary/1.0",
      ...(probe.headers ?? {}),
    }
    if ((probe.kind === "github-repo" || probe.kind === "github-release") && ctx.githubToken) {
      headers["authorization"] = `Bearer ${ctx.githubToken}`
      headers["accept"] = "application/vnd.github+json"
    }
    const response = await ctx.fetch(probe.url, {
      method: probe.method ?? "GET",
      headers,
      ...(probe.body !== undefined ? { body: probe.body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (probe.kind === "redirect") {
      const location = response.headers.get("location")
      await cancelBodyQuietly(response)
      if (!expectedStatusMatches(response.status, probe.expectedStatus)) {
        const durationMs = Math.max(0, Math.round(options.perfNow() - started))
        return makeFailure(
          probe,
          durationMs,
          slaMs,
          "http_status",
          `Expected redirect HTTP ${formatExpectedStatus(probe.expectedStatus)}, got ${response.status}`,
          { status: response.status, redirectLocation: location },
        )
      }
      const locCheck = checkRedirectLocation(probe.url, location, probe.expectedRedirectLocation, allowInsecure)
      if (!locCheck.ok) {
        const durationMs = Math.max(0, Math.round(options.perfNow() - started))
        return makeFailure(probe, durationMs, slaMs, "redirect_invalid", locCheck.error, {
          status: response.status,
          redirectLocation: location,
        })
      }
      if (probe.verifyRedirectTarget) {
        const targetErr = await followRedirectTarget(locCheck.resolved, probe, ctx, timeoutMs, allowInsecure)
        if (targetErr) {
          const durationMs = Math.max(0, Math.round(options.perfNow() - started))
          return makeFailure(probe, durationMs, slaMs, "redirect_invalid", targetErr, {
            status: response.status,
            redirectLocation: location,
          })
        }
      }
      const durationMs = Math.max(0, Math.round(options.perfNow() - started))
      if (durationMs > slaMs) {
        return makeFailure(probe, durationMs, slaMs, "latency_sla", `Latency ${durationMs}ms exceeded SLA ${slaMs}ms`, {
          status: response.status,
          redirectLocation: location,
        })
      }
      return {
        id: probe.id,
        name: probe.name,
        group: probe.group,
        url: probe.url,
        critical: probe.critical ?? true,
        ok: true,
        status: response.status,
        durationMs,
        slaMs,
        slaBreached: false,
        timedOut: false,
        redirectLocation: location,
      }
    }

    if (response.status >= 300 && response.status < 400 && !expectedStatusMatches(response.status, probe.expectedStatus)) {
      const location = response.headers.get("location")
      await cancelBodyQuietly(response)
      const durationMs = Math.max(0, Math.round(options.perfNow() - started))
      return makeFailure(
        probe,
        durationMs,
        slaMs,
        "redirect_invalid",
        `Unexpected redirect HTTP ${response.status} -> ${location ?? "(missing Location)"}`,
        { status: response.status, redirectLocation: location },
      )
    }

    const bodyText = probe.method === "HEAD" ? "" : await response.text()
    const contentLength = bodyText.length
    if (probe.method === "GET" && response.status === 200) {
      options.mutableBodiesByUrl.set(probe.url, bodyText)
    }

    const proxyError = detectProxyErrorPage(response.status, response.headers, bodyText)
    if (proxyError && !expectedStatusMatches(response.status, probe.expectedStatus)) {
      const durationMs = Math.max(0, Math.round(options.perfNow() - started))
      return makeFailure(
        probe,
        durationMs,
        slaMs,
        "cloudflare_error",
        `HTTP ${response.status}: ${proxyError}`,
        { status: response.status, contentLength },
      )
    }

    if (!expectedStatusMatches(response.status, probe.expectedStatus)) {
      const durationMs = Math.max(0, Math.round(options.perfNow() - started))
      return makeFailure(
        probe,
        durationMs,
        slaMs,
        "http_status",
        `Expected HTTP ${formatExpectedStatus(probe.expectedStatus)}, got ${response.status}`,
        { status: response.status, contentLength },
      )
    }

    if (proxyError) {
      const durationMs = Math.max(0, Math.round(options.perfNow() - started))
      return makeFailure(probe, durationMs, slaMs, "cloudflare_error", proxyError, {
        status: response.status,
        contentLength,
      })
    }

    if (probe.requireNonEmpty !== false && probe.method !== "HEAD" && bodyText.trim().length === 0) {
      const durationMs = Math.max(0, Math.round(options.perfNow() - started))
      return makeFailure(probe, durationMs, slaMs, "empty_body", "Response body is empty", {
        status: response.status,
        contentLength,
      })
    }

    if (probe.verifyHeaders) {
      for (const [headerName, matcher] of Object.entries(probe.verifyHeaders)) {
        const value = response.headers.get(headerName)
        const ok = value !== null && (typeof matcher === "string" ? value === matcher : matcher.test(value))
        if (!ok) {
          const durationMs = Math.max(0, Math.round(options.perfNow() - started))
          return makeFailure(
            probe,
            durationMs,
            slaMs,
            "content_mismatch",
            `Header ${headerName} (${String(value)}) did not match ${String(matcher)}`,
            { status: response.status, contentLength },
          )
        }
      }
    }

    if (probe.mustContain) {
      for (const needle of probe.mustContain) {
        if (!bodyText.includes(needle)) {
          const durationMs = Math.max(0, Math.round(options.perfNow() - started))
          return makeFailure(
            probe,
            durationMs,
            slaMs,
            "content_mismatch",
            `Response body missing required marker: ${JSON.stringify(needle)}`,
            { status: response.status, contentLength },
          )
        }
      }
    }

    if (probe.mustMatch) {
      for (const pattern of probe.mustMatch) {
        if (!pattern.test(bodyText)) {
          const durationMs = Math.max(0, Math.round(options.perfNow() - started))
          return makeFailure(
            probe,
            durationMs,
            slaMs,
            "content_mismatch",
            `Response body failed pattern ${String(pattern)}`,
            { status: response.status, contentLength },
          )
        }
      }
    }

    if (probe.mustNotContain) {
      for (const forbidden of probe.mustNotContain) {
        if (bodyText.includes(forbidden)) {
          const durationMs = Math.max(0, Math.round(options.perfNow() - started))
          return makeFailure(
            probe,
            durationMs,
            slaMs,
            "content_mismatch",
            `Response body contained forbidden marker: ${JSON.stringify(forbidden)}`,
            { status: response.status, contentLength },
          )
        }
      }
    }

    let meta: Record<string, string | number | boolean | null> | undefined
    if (
      probe.kind === "json" ||
      probe.kind === "npm-package" ||
      probe.kind === "github-repo" ||
      probe.kind === "github-release" ||
      probe.kind === "form-validation"
    ) {
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(bodyText)
      } catch {
        const durationMs = Math.max(0, Math.round(options.perfNow() - started))
        return makeFailure(probe, durationMs, slaMs, "json_invalid", "Response is not valid JSON", {
          status: response.status,
          contentLength,
        })
      }

      if (probe.kind === "npm-package") {
        const npmVerdict = await validateNpmMetadata(probe, parsedJson, ctx, timeoutMs, allowInsecure)
        if (npmVerdict.version !== undefined) {
          meta = { version: npmVerdict.version }
        }
        if (npmVerdict.error) {
          const durationMs = Math.max(0, Math.round(options.perfNow() - started))
          return makeFailure(probe, durationMs, slaMs, "npm_contract", npmVerdict.error, {
            status: response.status,
            contentLength,
            ...(meta !== undefined ? { meta } : {}),
          })
        }
      }

      if (probe.jsonAssert) {
        const assertionError = probe.jsonAssert(parsedJson, response.headers, ctx)
        if (assertionError) {
          const durationMs = Math.max(0, Math.round(options.perfNow() - started))
          return makeFailure(probe, durationMs, slaMs, "json_invalid", assertionError, {
            status: response.status,
            contentLength,
            ...(meta !== undefined ? { meta } : {}),
          })
        }
        if (probe.id === "status:ci-json" && typeof parsedJson === "object" && parsedJson !== null) {
          const overall = (parsedJson as Record<string, unknown>)["overall"]
          if (typeof overall === "string") meta = { statusOverall: overall }
        }
        if (probe.kind === "github-release" && typeof parsedJson === "object" && parsedJson !== null) {
          const tag = (parsedJson as Record<string, unknown>)["tag_name"]
          if (typeof tag === "string") meta = { tag }
        }
      }
    }

    const durationMs = Math.max(0, Math.round(options.perfNow() - started))
    if (durationMs > slaMs) {
      return makeFailure(
        probe,
        durationMs,
        slaMs,
        "latency_sla",
        `Latency ${durationMs}ms exceeded SLA ${slaMs}ms`,
        {
          status: response.status,
          contentLength,
          ...(meta !== undefined ? { meta } : {}),
        },
      )
    }

    return {
      id: probe.id,
      name: probe.name,
      group: probe.group,
      url: probe.url,
      critical: probe.critical ?? true,
      ok: true,
      status: response.status,
      durationMs,
      slaMs,
      slaBreached: false,
      timedOut: false,
      contentLength,
      ...(meta !== undefined ? { meta } : {}),
    }
  } catch (err) {
    const durationMs = Math.max(0, Math.round(options.perfNow() - started))
    const kind: CanaryFailureKind = isTimeoutError(err) ? "timeout" : "network"
    const message = err instanceof Error ? err.message : String(err)
    return makeFailure(probe, durationMs, slaMs, kind, message)
  }
}

/** Runs the full (or filtered) canary suite with bounded concurrency and ordered cross-probe checks. */
export const runCanarySuite = async (options: CanaryRunOptions = {}): Promise<CanaryReport> => {
  const now = options.now ?? (() => Date.now())
  const perfNow = options.performanceNow ?? (() => (typeof performance !== "undefined" ? performance.now() : now()))
  const fetchImpl = options.fetch ?? defaultFetch
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY
  const includeTlsProbes = options.includeTlsProbes ?? true

  let selected = [...(options.probes ?? DEFAULT_CANARY_PROBES)]
  if (!includeTlsProbes) {
    selected = selected.filter((p) => p.group !== "tls")
  }
  if (options.groups && options.groups.length > 0) {
    const groupSet = new Set(options.groups)
    selected = selected.filter((p) => groupSet.has(p.group))
  }
  if (options.probeIds && options.probeIds.length > 0) {
    const idSet = new Set(options.probeIds)
    selected = selected.filter((p) => idSet.has(p.id))
  }

  const startMs = now()
  const startPerf = perfNow()
  const resultsById = new Map<string, ProbeResult>()
  const mutableBodiesByUrl = new Map<string, string>()

  const ctx: ProbeContext = {
    fetch: fetchImpl,
    now,
    resultsById,
    bodiesByUrl: mutableBodiesByUrl,
    ...(options.githubToken !== undefined ? { githubToken: options.githubToken } : {}),
  }

  const hasDependency = (probe: ProbeDefinition): boolean =>
    Boolean(probe.npmSpec?.matchCliVersionFromProbeId || probe.pinnedCliSourceProbeId)

  const primary = selected.filter((p) => !hasDependency(p))
  const secondary = selected.filter((p) => hasDependency(p))

  const execOptions = {
    perfNow,
    timeoutOverrideMs: options.timeoutOverrideMs,
    slaOverrideMs: options.slaOverrideMs,
    allowInsecureForTests: options.allowInsecureForTests,
    tlsCheck: options.tlsCheck,
    mutableBodiesByUrl,
  }

  const primaryResults = await mapWithConcurrency(primary, concurrency, async (probe) => {
    const result = await executeProbe(probe, ctx, execOptions)
    resultsById.set(probe.id, result)
    return result
  })

  const secondaryResults = await mapWithConcurrency(secondary, concurrency, async (probe) => {
    const result = await executeProbe(probe, ctx, execOptions)
    resultsById.set(probe.id, result)
    return result
  })

  const byId = new Map<string, ProbeResult>()
  for (const r of [...primaryResults, ...secondaryResults]) byId.set(r.id, r)
  const orderedResults = selected.map((p) => byId.get(p.id)!).filter((r): r is ProbeResult => r !== undefined)

  const finishMs = now()
  const totalDurationMs = Math.max(0, Math.round(perfNow() - startPerf))

  const passed = orderedResults.filter((r) => r.ok).length
  const failed = orderedResults.length - passed
  const criticalFailed = orderedResults.filter((r) => !r.ok && r.critical).length
  const slaBreached = orderedResults.filter((r) => r.slaBreached).length
  const timedOut = orderedResults.filter((r) => r.timedOut).length

  const counts: CanaryCounts = {
    total: orderedResults.length,
    passed,
    failed,
    criticalFailed,
    slaBreached,
    timedOut,
  }

  return {
    schemaVersion: 1,
    runId: `canary-${startMs}`,
    startedAt: new Date(startMs).toISOString(),
    finishedAt: new Date(finishMs).toISOString(),
    timestampMs: startMs,
    durationMs: totalDurationMs,
    vantage: options.vantage ?? "local-cli",
    overall: criticalFailed > 0 ? "red" : "green",
    counts,
    probes: orderedResults,
  }
}

/** Formats a human-readable terminal table and failure diagnostic section. */
export const formatCanaryText = (report: CanaryReport): string => {
  const lines: Array<string> = [
    `Smithers Canary  |  ${report.overall.toUpperCase()}  |  ${report.counts.passed}/${report.counts.total} passed  |  ${report.durationMs}ms  |  vantage=${report.vantage}  |  ${report.startedAt}`,
    "",
    "STATUS  GROUP       PROBE                         HTTP   MS     SLA    DIAGNOSTIC",
  ]
  for (const p of report.probes) {
    const tag = p.ok ? "PASS  " : "FAIL  "
    const group = p.group.padEnd(10)
    const id = p.id.padEnd(29)
    const status = (p.status === null ? "-" : String(p.status)).padEnd(5)
    const ms = `${p.durationMs}ms`.padEnd(6)
    const sla = `${p.slaMs}ms`.padEnd(6)
    const detail = p.ok
      ? (p.redirectLocation ? `-> ${p.redirectLocation}` : p.meta?.["version"] ? `v${String(p.meta["version"])}` : p.meta?.["tag"] ? String(p.meta["tag"]) : "")
      : (p.error ?? p.failureKind ?? "failed")
    lines.push(`${tag}  ${group}  ${id}  ${status}  ${ms}  ${sla}  ${detail}`)
  }
  const failures = report.probes.filter((p) => !p.ok)
  if (failures.length > 0) {
    lines.push("", "Failures:")
    for (const f of failures) {
      lines.push(`- [${f.id}] (${f.url}): ${f.error ?? f.failureKind ?? "failed"}`)
    }
  }
  return lines.join("\n")
}

/** Formats a Markdown summary table suitable for GitHub Actions step summaries. */
export const formatCanaryMarkdown = (report: CanaryReport): string => {
  const badge = report.overall === "green" ? "PASSING" : "FAILING"
  const lines: Array<string> = [
    `## Smithers Canary — ${badge} (${report.counts.passed}/${report.counts.total} passed in ${report.durationMs}ms)`,
    "",
    `- **Started:** \`${report.startedAt}\``,
    `- **Vantage:** \`${report.vantage}\``,
    `- **SLA Breaches:** ${report.counts.slaBreached} · **Timeouts:** ${report.counts.timedOut}`,
    "",
    "| Status | Group | Probe | URL | HTTP | Latency | SLA | Detail |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ]
  for (const p of report.probes) {
    const statusIcon = p.ok ? "PASS" : "FAIL"
    const http = p.status === null ? "—" : String(p.status)
    const detail = (p.ok ? (p.redirectLocation ?? (p.meta?.["version"] ? `v${String(p.meta["version"])}` : "ok")) : (p.error ?? "failed"))
      .replaceAll("|", "\\|")
    lines.push(`| ${statusIcon} | \`${p.group}\` | \`${p.id}\` | ${p.url} | ${http} | ${p.durationMs}ms | ${p.slaMs}ms | ${detail} |`)
  }
  return lines.join("\n")
}
