import { steps, type Step, type Totals, aggregate } from "./journey.ts"
import { readBodyBounded } from "../bug-worker/src/readBodyBounded.ts"

// The browser can describe interaction and volunteer a replay outcome, never verify
// a CLI run or payment. The inbox is the authority for accepted inquiries and bugs.
const feedbackStages = [
  "blocked", "partial", "mismatch", "comparable", "comparable_faster", "repeat_on_new_commit"
] as const
export const outcomes: ReadonlySet<string> = new Set(feedbackStages)
export const stages = [
  "home", "docs", "quickstart", "benchmarks", "predictive", "launch", "contact",
  "invite", "invite_start", "invite_submit", "invite_receipt",
  "demo", "prompt_preview", "prompt_copy", "benchmark_copy", "setup_copy", "copy_fallback", "github",
  "inquiry_start", "inquiry_submit", "inquiry_receipt", "report_open", "report_receipt",
  "return_opt_in", "return_7d", ...feedbackStages
] as const
export type Stage = typeof stages[number]
type Count = { visitors: number, events: number }
export type FunnelSummary = { visitors: number, stages: Record<Stage, Count> }

export type WriteFailure = { bucket: number, route: "inquiry" | "invitation" | "measurement", count: number, lastFailureAt?: number }
export interface FunnelStorage {
  FUNNEL_DB: {
    getByName(name: string): {
      failure(route: WriteFailure["route"]): Promise<void>
      failures(since: number): Promise<WriteFailure[]>
      participate(day: string, visitor: string, stage: Step): Promise<boolean>
      totals(day: string): Promise<Totals>
      record(day: string, visitor: string, stage: Stage): Promise<boolean>
      summary(day: string): Promise<FunnelSummary>
    }
  }
}
interface Bindings extends FunnelStorage {
  CI_VOLUNTARY_RUNS?: string
  FUNNEL_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> }
}

const maxBytes = 128
const visitorId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

function parse(text: string, day: string, enabled: boolean) {
  try {
    const value = JSON.parse(text)
    if (enabled && value?.consent === true && value.day === day &&
        Object.keys(value).length === 4 && typeof value.visitor === "string" &&
        visitorId.test(value.visitor) && steps.includes(value.stage)) {
      return { journey: true as const, visitor: value.visitor as string, stage: value.stage as Step }
    }
    const feedback = outcomes.has(value?.stage)
    if (value && Object.keys(value).length === (feedback ? 3 : 2) &&
        (!feedback || value.voluntary === true) &&
        typeof value.visitor === "string" && visitorId.test(value.visitor) &&
        stages.includes(value.stage)) {
      return { journey: false as const, visitor: value.visitor as string, stage: value.stage as Stage }
    }
  } catch {
    return
  }
}

async function record(request: Request, env: Bindings) {
  if (request.method !== "POST") return 405
  if (request.headers.get("Origin") !== new URL(request.url).origin) return 403
  if (request.headers.get("Sec-GPC") === "1" || request.headers.get("DNT") === "1") return 403
  if (request.headers.get("Content-Type") !== "application/json") return 415
  if (Number(request.headers.get("Content-Length")) > maxBytes) return 413
  // The platform rate limiter alone needs the client address. It never enters SQLite.
  const key = request.headers.get("CF-Connecting-IP") ?? "unknown"
  if (!(await env.FUNNEL_LIMIT.limit({ key })).success) return 429
  const body = await readBodyBounded(request, maxBytes)
  if (body === null) return 413
  const day = new Date().toISOString().slice(0, 10)
  const event = parse(body, day, env.CI_VOLUNTARY_RUNS === "enabled")
  if (!event) return 400
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(day + ":" + event.visitor))
  const visitor = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("")
  const accepted = event.journey
    ? await env.FUNNEL_DB.getByName("ci-voluntary-v1").participate(day, visitor, event.stage)
    : await env.FUNNEL_DB.getByName("ci-site").record(day, visitor, event.stage)
  return accepted ? 204 : 409
}

export async function funnel(request: Request, env: Bindings) {
  const status = await record(request, env).catch(() => 503)
  const headers = new Headers({ "Cache-Control": "no-store" })
  if (status === 405) headers.set("Allow", "POST")
  if (status === 429) headers.set("Retry-After", "60")
  console.info("ci.funnel", { status })
  return new Response(null, { status, headers })
}

// Only the private daily workflow reads these counts.
export async function funnelSummary(env: FunnelStorage, day: string): Promise<FunnelSummary> {
  return env.FUNNEL_DB.getByName("ci-site").summary(day)
}

// Private RPC only. Missing bindings or read failures must never become zero counts.
export async function journeyReport(env: FunnelStorage & { CI_VOLUNTARY_RUNS?: string }, day: string) {
  const observedAt = new Date().toISOString()
  const window = { day, observedAt, partial: day === observedAt.slice(0, 10), collectionCoverage: "unknown" } as const
  if (env.CI_VOLUNTARY_RUNS !== "enabled") return { status: "disabled", ...window } as const
  const totals = await env.FUNNEL_DB.getByName("ci-voluntary-v1").totals(day)
  // Reader configuration alone says nothing about the producer. An accepted
  // opt-in is the only evidence of collection, and never proves uptime.
  if (totals.interest === 0) return { status: "no-data", ...window } as const
  return { status: "observed", ...window, ...aggregate(totals) } as const
}
