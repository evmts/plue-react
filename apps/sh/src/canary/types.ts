/**
 * Shared types for the Always-On Smithers 5-minute canary pipeline.
 * Pure Web-standard definitions compatible with Cloudflare Workers, Node 26, and Vitest.
 */

export type CanaryGroup =
  | "homepage"
  | "pricing-ci"
  | "docs"
  | "github"
  | "npm"
  | "cloud-api"
  | "tls"

export type CanaryCheckKind =
  | "html"
  | "json"
  | "redirect"
  | "npm-package"
  | "github-repo"
  | "github-release"
  | "pinned-cli"
  | "form-validation"
  | "tls"

export type CanaryFailureKind =
  | "http_status"
  | "cloudflare_error"
  | "timeout"
  | "network"
  | "empty_body"
  | "content_mismatch"
  | "redirect_invalid"
  | "tls_error"
  | "latency_sla"
  | "npm_contract"
  | "json_invalid"

export interface CanaryResponseLike {
  readonly status: number
  readonly headers: {
    get(name: string): string | null
  }
  text(): Promise<string>
  json(): Promise<unknown>
  readonly body?: { cancel(): Promise<unknown> } | null | undefined
}

export interface CanaryRequestInit {
  readonly method?: string | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly body?: string | undefined
  readonly redirect?: "manual" | "follow" | "error" | undefined
  readonly signal?: AbortSignal | undefined
}

export type CanaryFetch = (url: string, init?: CanaryRequestInit) => Promise<CanaryResponseLike>

export interface NpmProbeSpec {
  readonly packageName: string
  readonly distTag: string
  readonly expectedBin?: string | undefined
  readonly disallowZeroVersion?: boolean | undefined
  readonly checkTarball?: boolean | undefined
  readonly matchCliVersionFromProbeId?: string | undefined
}

export interface ProbeContext {
  readonly fetch: CanaryFetch
  readonly now: () => number
  readonly resultsById: ReadonlyMap<string, ProbeResult>
  readonly bodiesByUrl: ReadonlyMap<string, string>
  readonly githubToken?: string | undefined
}

export interface ProbeDefinition {
  readonly id: string
  readonly name: string
  readonly group: CanaryGroup
  readonly url: string
  readonly method?: "GET" | "HEAD" | "POST" | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly body?: string | undefined
  readonly kind: CanaryCheckKind
  readonly expectedStatus: number | ReadonlyArray<number>
  readonly slaMs: number
  readonly timeoutMs: number
  readonly critical?: boolean | undefined
  readonly mustContain?: ReadonlyArray<string> | undefined
  readonly mustMatch?: ReadonlyArray<RegExp> | undefined
  readonly mustNotContain?: ReadonlyArray<string> | undefined
  readonly requireNonEmpty?: boolean | undefined
  readonly expectedRedirectLocation?: string | RegExp | undefined
  readonly verifyRedirectTarget?: boolean | undefined
  readonly verifyHeaders?: Readonly<Record<string, string | RegExp>> | undefined
  readonly jsonAssert?: ((data: unknown, headers: CanaryResponseLike["headers"], ctx: ProbeContext) => string | null) | undefined
  readonly npmSpec?: NpmProbeSpec | undefined
  readonly pinnedCliSourceProbeId?: string | undefined
  readonly tlsHost?: string | undefined
  readonly minTlsDaysRemaining?: number | undefined
  readonly diagnosticHint?: string | undefined
}

export interface ProbeResult {
  readonly id: string
  readonly name: string
  readonly group: CanaryGroup
  readonly url: string
  readonly critical: boolean
  readonly ok: boolean
  readonly status: number | null
  readonly durationMs: number
  readonly slaMs: number
  readonly slaBreached: boolean
  readonly timedOut: boolean
  readonly redirectLocation?: string | null | undefined
  readonly contentLength?: number | undefined
  readonly failureKind?: CanaryFailureKind | undefined
  readonly error?: string | undefined
  readonly meta?: Readonly<Record<string, string | number | boolean | null>> | undefined
}

export interface CanaryCounts {
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly criticalFailed: number
  readonly slaBreached: number
  readonly timedOut: number
}

export interface CanaryReport {
  readonly schemaVersion: 1
  readonly runId: string
  readonly startedAt: string
  readonly finishedAt: string
  readonly timestampMs: number
  readonly durationMs: number
  readonly vantage: string
  readonly overall: "green" | "red"
  readonly counts: CanaryCounts
  readonly probes: ReadonlyArray<ProbeResult>
}

export interface TlsProbeResult {
  readonly ok: boolean
  readonly daysRemaining: number | null
  readonly validTo?: string | undefined
  readonly protocol?: string | null | undefined
  readonly subject?: string | undefined
  readonly error?: string | undefined
}

export type CanaryTlsChecker = (host: string, timeoutMs: number) => Promise<TlsProbeResult>

export interface CanaryRunOptions {
  readonly probes?: ReadonlyArray<ProbeDefinition> | undefined
  readonly groups?: ReadonlyArray<CanaryGroup> | undefined
  readonly probeIds?: ReadonlyArray<string> | undefined
  readonly fetch?: CanaryFetch | undefined
  readonly tlsCheck?: CanaryTlsChecker | undefined
  readonly now?: (() => number) | undefined
  readonly performanceNow?: (() => number) | undefined
  readonly concurrency?: number | undefined
  readonly timeoutOverrideMs?: number | undefined
  readonly slaOverrideMs?: number | undefined
  readonly vantage?: string | undefined
  readonly githubToken?: string | undefined
  readonly allowInsecureForTests?: boolean | undefined
  readonly includeTlsProbes?: boolean | undefined
}

export type ProbeAlertStatus = "healthy" | "suspect" | "failing"

export interface ProbeAlertState {
  readonly probeId: string
  readonly status: ProbeAlertStatus
  readonly consecutiveFailures: number
  readonly consecutiveSuccesses: number
  readonly lastAlertedState: "healthy" | "failing"
  readonly lastAlertedAt: number
  readonly lastChangedAt: number
  readonly lastError: string | null
}

export interface AlertPolicyConfig {
  readonly failThreshold: number
  readonly recoverThreshold: number
  readonly repeatAlertAfterMs: number
  readonly maxHistoryRuns: number
}

export type TransitionKind = "green_to_red" | "red_to_green" | "repeat_red"

export interface ProbeStateTransition {
  readonly probeId: string
  readonly probeName: string
  readonly group: CanaryGroup
  readonly url: string
  readonly kind: TransitionKind
  readonly previousStatus: ProbeAlertStatus
  readonly nextStatus: ProbeAlertStatus
  readonly consecutiveFailures: number
  readonly durationMs: number
  readonly status: number | null
  readonly error: string | null
}

export interface CanaryAlertBatch {
  readonly alertId: string
  readonly at: number
  readonly vantage: string
  readonly overall: "green" | "red"
  readonly kind: "degraded" | "recovery" | "mixed"
  readonly transitions: ReadonlyArray<ProbeStateTransition>
  readonly summary: string
  readonly counts: CanaryCounts
}

export interface AlertSinkConfig {
  readonly email?: ((batch: CanaryAlertBatch) => Promise<boolean>) | undefined
  readonly webhookUrl?: string | undefined
  readonly webhookSecret?: string | undefined
  readonly slackWebhookUrl?: string | undefined
  readonly telegramBotToken?: string | undefined
  readonly telegramChatId?: string | undefined
}

export interface AlertDeliveryOutcome {
  readonly channel: "webhook" | "slack" | "telegram" | "email"
  readonly ok: boolean
  readonly status: number | null
  readonly error?: string | undefined
}

export interface CanaryRunSummary {
  readonly runId: string
  readonly at: number
  readonly vantage: string
  readonly overall: "green" | "red"
  readonly total: number
  readonly passed: number
  readonly failed: number
  readonly durationMs: number
}
